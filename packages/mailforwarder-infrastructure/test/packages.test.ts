import * as assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { PackagesStack } from "../lib/packages-stack";

const baseProps = {
  mailReceiverUrl: "https://receiver.example.invalid/deliver",
  mailReceiverAuthorization: "",
  mailReceiverAuthorizationHeader: "",
  mailReceiverGoogleWorkloadAuthorizationEnabled: "",
  mailReceiverGoogleWorkloadCredentialConfig: "",
};

type ExtraProps = Partial<{
  mailReceiverUrl: string;
  alarmNotifyUrl: string;
  deliveryMode: string;
  deliveryDaemonGoogleSubject: string;
  deliveryDaemonGoogleAudience: string;
}>;

const synth = (extra: ExtraProps = {}) => {
  const app = new cdk.App();
  const stack = new PackagesStack(app, "TestStack", { ...baseProps, ...extra });
  return Template.fromStack(stack);
};

describe("ForwardingQueue", () => {
  test("DLQ が maxReceiveCount 5 で設定される", () => {
    const template = synth();
    const queues = template.findResources("AWS::SQS::Queue");
    const dlqLogicalId = Object.keys(queues).find((id) => id.startsWith("ForwardingDeadLetterQueue"));
    if (!dlqLogicalId) {
      assert.fail("ForwardingDeadLetterQueue がない");
    }
    assert.equal(queues[dlqLogicalId].Properties.MessageRetentionPeriod, 14 * 24 * 60 * 60);

    template.hasResourceProperties("AWS::SQS::Queue", {
      VisibilityTimeout: 300,
      RedrivePolicy: {
        deadLetterTargetArn: { "Fn::GetAtt": [dlqLogicalId, "Arn"] },
        maxReceiveCount: 5,
      },
    });
  });

  test("イベントソースで ReportBatchItemFailures が有効", () => {
    synth().hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      FunctionResponseTypes: ["ReportBatchItemFailures"],
    });
  });
});

describe("DLQ アラーム", () => {
  test("DLQ の滞留でアラームと復旧時の通知が SNS に飛ぶ", () => {
    synth().hasResourceProperties("AWS::CloudWatch::Alarm", {
      MetricName: "ApproximateNumberOfMessagesVisible",
      Namespace: "AWS/SQS",
      Threshold: 1,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      TreatMissingData: "notBreaching",
      AlarmActions: [{ Ref: Match.stringLikeRegexp("^AlarmTopic") }],
      OKActions: [{ Ref: Match.stringLikeRegexp("^AlarmTopic") }],
    });
  });

  test("ALARM_NOTIFY_URL がなければ転送用の Lambda を作らない", () => {
    const template = synth();
    template.resourceCountIs("AWS::SNS::Subscription", 1); // ReceiveMailTopic -> ReceiveMailHandler のみ
    assert.equal(
      Object.values(template.findResources("AWS::Lambda::Function")).some(
        (f) => f.Properties.Handler === "index.alarmNotifyHandler",
      ),
      false,
    );
  });

  test("ALARM_NOTIFY_URL があれば転送用の Lambda を購読させる", () => {
    const template = synth({ alarmNotifyUrl: "https://notify.example.invalid" });
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "index.alarmNotifyHandler",
      Environment: { Variables: Match.objectLike({ ALARM_NOTIFY_URL: "https://notify.example.invalid" }) },
    });
    template.resourceCountIs("AWS::SNS::Subscription", 2);
  });
});

describe("DeliveryQueue", () => {
  const findLogicalId = (template: Template, prefix: string) => {
    const id = Object.keys(template.findResources("AWS::SQS::Queue")).find((key) => key.startsWith(prefix));
    if (!id) {
      assert.fail(`${prefix} がない`);
    }
    return id;
  };

  test("保持期間14日、ロングポーリング、DLQ(maxReceiveCount 5)で作られる", () => {
    const template = synth();
    const dlqLogicalId = findLogicalId(template, "DeliveryDeadLetterQueue");
    const queues = template.findResources("AWS::SQS::Queue");
    assert.equal(queues[dlqLogicalId].Properties.MessageRetentionPeriod, 14 * 24 * 60 * 60);
    template.hasResourceProperties("AWS::SQS::Queue", {
      MessageRetentionPeriod: 14 * 24 * 60 * 60,
      ReceiveMessageWaitTimeSeconds: 20,
      VisibilityTimeout: 300,
      RedrivePolicy: {
        deadLetterTargetArn: { "Fn::GetAtt": [dlqLogicalId, "Arn"] },
        maxReceiveCount: 5,
      },
    });
  });

  test("DLQ ごとにアラームがある", () => {
    synth().resourceCountIs("AWS::CloudWatch::Alarm", 3);
  });

  test("完了通知のキューを Lambda が読み、失敗したメッセージだけを返す", () => {
    const template = synth();
    const functions = template.findResources("AWS::Lambda::Function");
    const handlerId = Object.keys(functions).find(
      (id) => functions[id].Properties.Handler === "index.deliveryCompletedHandler",
    );
    if (!handlerId) {
      assert.fail("deliveryCompletedHandler がない");
    }
    template.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      FunctionName: { Ref: handlerId },
      EventSourceArn: { "Fn::GetAtt": [Match.stringLikeRegexp("^DeliveryCompletionQueue"), "Arn"] },
      FunctionResponseTypes: ["ReportBatchItemFailures"],
    });
  });

  test("Lambda にキューの URL と配送の方式が渡る", () => {
    const template = synth({ deliveryMode: "both" });
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "index.forwardMailTopicHandler",
      Environment: {
        Variables: Match.objectLike({
          DELIVERY_MODE: "both",
          SQS_DELIVERY_QUEUE_URL: { Ref: Match.stringLikeRegexp("^DeliveryQueue") },
        }),
      },
    });
  });

  test("配送の方式の既定は post", () => {
    synth().hasResourceProperties("AWS::Lambda::Function", {
      Handler: "index.forwardMailTopicHandler",
      Environment: { Variables: Match.objectLike({ DELIVERY_MODE: "post" }) },
    });
  });

  test("queue なら MAIL_RECEIVER_URL がなくてもよい", () => {
    synth({ deliveryMode: "queue", mailReceiverUrl: "" });
    assert.throws(() => synth({ deliveryMode: "post", mailReceiverUrl: "" }), /MAIL_RECEIVER_URL/);
  });

  test("不明な配送の方式は受け付けない", () => {
    assert.throws(() => synth({ deliveryMode: "pull" }), /DELIVERY_MODE/);
  });
});

describe("配送デーモン用のロール", () => {
  test("Google のサブジェクトがなければ作らない", () => {
    const template = synth();
    const roles = Object.keys(template.findResources("AWS::IAM::Role"));
    assert.equal(roles.some((id) => id.startsWith("DeliveryDaemonRole")), false);
  });

  test("Google のサービスアカウントだけを信頼し、必要な権限だけを持つ", () => {
    const template = synth({ deliveryDaemonGoogleSubject: "123456789012345678901", deliveryDaemonGoogleAudience: "aud-test" });
    template.hasResourceProperties("AWS::IAM::Role", {
      AssumeRolePolicyDocument: {
        Statement: [
          {
            Action: "sts:AssumeRoleWithWebIdentity",
            Effect: "Allow",
            Principal: { Federated: "accounts.google.com" },
            Condition: {
              StringEquals: {
                "accounts.google.com:aud": "123456789012345678901",
                "accounts.google.com:sub": "123456789012345678901",
                "accounts.google.com:oaud": "aud-test",
              },
            },
          },
        ],
      },
    });
    const policies = template.findResources("AWS::IAM::Policy");
    const daemonPolicy = Object.entries(policies).find(([id]) => id.startsWith("DeliveryDaemonRole"));
    if (!daemonPolicy) {
      assert.fail("DeliveryDaemonRole のポリシーがない");
    }
    const actions = (daemonPolicy[1].Properties.PolicyDocument.Statement as Array<{ Action: string | string[] }>)
      .flatMap((statement) => (Array.isArray(statement.Action) ? statement.Action : [statement.Action]));
    for (const action of ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:SendMessage", "s3:GetObject*"]) {
      assert.ok(actions.includes(action), `${action} がない`);
    }
    assert.equal(actions.some((action) => action.startsWith("dynamodb:")), false, "DynamoDB の権限は持たない");
    const statements = daemonPolicy[1].Properties.PolicyDocument.Statement as Array<{ Action: string | string[]; Resource: unknown }>;
    const send = statements.find((statement) => [statement.Action].flat().includes("sqs:SendMessage"));
    assert.deepEqual(send?.Resource, { "Fn::GetAtt": [Object.keys(template.findResources("AWS::SQS::Queue")).find((id) => id.startsWith("DeliveryCompletionQueue")), "Arn"] });
    template.hasOutput("DeliveryDaemonRoleArn", {});
  });

  test("カンマ区切りの複数のサービスアカウントを、それぞれ別の文で信頼する", () => {
    const template = synth({ deliveryDaemonGoogleSubject: "111111111111111111111, 222222222222222222222" });
    const roles = template.findResources("AWS::IAM::Role");
    const role = Object.entries(roles).find(([id]) => id.startsWith("DeliveryDaemonRole"));
    if (!role) {
      assert.fail("DeliveryDaemonRole がない");
    }
    const statements = role[1].Properties.AssumeRolePolicyDocument.Statement as Array<{
      Condition: { StringEquals: Record<string, string> };
    }>;
    assert.deepEqual(
      statements.map((statement) => [
        statement.Condition.StringEquals["accounts.google.com:aud"],
        statement.Condition.StringEquals["accounts.google.com:sub"],
      ]),
      [
        ["111111111111111111111", "111111111111111111111"],
        ["222222222222222222222", "222222222222222222222"],
      ],
    );
  });

  test("数字でないサブジェクトは受け付けない", () => {
    assert.throws(() => synth({ deliveryDaemonGoogleSubject: "io@example.iam.gserviceaccount.com" }), /numeric/);
  });
});
