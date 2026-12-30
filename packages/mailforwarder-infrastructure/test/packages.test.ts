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

const synth = (extra: Partial<{ alarmNotifyUrl: string }> = {}) => {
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
