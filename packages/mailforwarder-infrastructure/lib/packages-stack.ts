import { CfnOutput, Duration, Stack, StackProps } from "aws-cdk-lib";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cloudwatchActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { ApplicationLogLevel, LoggingFormat } from "aws-cdk-lib/aws-lambda";
import * as lambdaEvents from "aws-cdk-lib/aws-lambda-event-sources";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as ses from "aws-cdk-lib/aws-ses";
import * as sesActions from "aws-cdk-lib/aws-ses-actions";
import * as sns from "aws-cdk-lib/aws-sns";
import * as snsSubscriptions from "aws-cdk-lib/aws-sns-subscriptions";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as ddb from "aws-cdk-lib/aws-dynamodb";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import { Construct } from "constructs";

interface PackageStackProps {
  mailReceiverUrl: string;
  mailReceiverAuthorization: string;
  mailReceiverAuthorizationHeader: string;
  mailReceiverGoogleWorkloadAuthorizationEnabled: string;
  mailReceiverGoogleWorkloadCredentialConfig: string;
  /** DLQ アラームの転送先(notify の URL)。空なら転送用の Lambda を作らない */
  alarmNotifyUrl?: string;
  /** 配送の方式(post / queue / both)。空なら post */
  deliveryMode?: string;
  /**
   * 配送デーモンが AssumeRoleWithWebIdentity に使う Google サービスアカウントの一意の ID(数字)。
   * カンマ区切りで複数指定できる(複数のホストでデーモンを動かすとき)。空なら配送デーモン用のロールを作らない
   */
  deliveryDaemonGoogleSubject?: string;
  /** 配送デーモンが取得する Google ID トークンの audience。空なら既定値 */
  deliveryDaemonGoogleAudience?: string;
}

const DELIVERY_MODES = ["post", "queue", "both"];
const DEFAULT_DELIVERY_DAEMON_AUDIENCE = "mailforwarder-delivery";

export class PackagesStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps & PackageStackProps) {
    super(scope, id, props);

    const deliveryMode = props?.deliveryMode || "post";
    if (!DELIVERY_MODES.includes(deliveryMode)) {
      throw new Error(`Unknown DELIVERY_MODE: ${deliveryMode}`);
    }
    const mailReceiverUrl = props?.mailReceiverUrl || "";
    if (deliveryMode !== "queue" && !mailReceiverUrl) {
      throw new Error("MAIL_RECEIVER_URL Required.");
    }
    const deliveryDaemonGoogleSubjects = (props?.deliveryDaemonGoogleSubject || "")
      .split(",")
      .map((subject) => subject.trim())
      .filter((subject) => subject !== "");
    for (const subject of deliveryDaemonGoogleSubjects) {
      if (!/^\d+$/.test(subject)) {
        throw new Error(`DELIVERY_DAEMON_GOOGLE_SUBJECT must be numeric unique IDs: ${subject}`);
      }
    }
    const deliveryDaemonGoogleAudience = props?.deliveryDaemonGoogleAudience || DEFAULT_DELIVERY_DAEMON_AUDIENCE;
    const mailReceiverAuthorization = props?.mailReceiverAuthorization || "";
    const mailReceiverAuthorizationHeader = props?.mailReceiverAuthorizationHeader || "";
    const mailReceiverGoogleWorkloadAuthorizationEnabled = Boolean(props?.mailReceiverGoogleWorkloadAuthorizationEnabled);
    const mailReceiverGoogleWorkloadCredentialConfig = props?.mailReceiverGoogleWorkloadCredentialConfig || "";
    const alarmNotifyUrl = props?.alarmNotifyUrl || "";
    if (mailReceiverGoogleWorkloadAuthorizationEnabled) {
      if (!mailReceiverGoogleWorkloadCredentialConfig) {
        throw new Error("MAIL_RECEIVER_GOOGLE_WORKLOAD_CREDENTIAL_CONFIG Required when Google Authorization is enabled.");
      }
    }

    // Functions Set
    const code = new lambda.AssetCode("../mailforwarder-functions/lib");
    const functionRole = new iam.Role(this, "ForwarderFunctionsRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName("service-role/AWSLambdaBasicExecutionRole"),
        iam.ManagedPolicy.fromAwsManagedPolicyName("service-role/AWSLambdaVPCAccessExecutionRole"),
      ],
    })

    // tables
    const accountsTable = new ddb.Table(this, "AccountsTable", {
      partitionKey: {
        name: "accountId",
        type: ddb.AttributeType.STRING
      },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
    });
    accountsTable.grantReadWriteData(functionRole);
    const accountMappingsTable = new ddb.Table(this, "AccountMappingsTable", {
      partitionKey: {
        name: "mappingKey",
        type: ddb.AttributeType.STRING
      },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
    });
    accountMappingsTable.grantReadWriteData(functionRole);
    accountMappingsTable.addGlobalSecondaryIndex({
      indexName: "mappingAccountIndex",
      partitionKey: { name: "accountId", type: ddb.AttributeType.STRING },
      sortKey: {
        name: "createdAt", type: ddb.AttributeType.NUMBER
      },
    });
    const forwardingTable = new ddb.Table(this, "ForwardingTable", {
      partitionKey: {
        name: "forwardingId",
        type: ddb.AttributeType.STRING
      },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
    });
    forwardingTable.grantReadWriteData(functionRole);
    forwardingTable.addGlobalSecondaryIndex({
      indexName: "forwardingStatusIndex",
      partitionKey: { name: "status", type: ddb.AttributeType.STRING },
      sortKey: {
        name: "createdAt", type: ddb.AttributeType.NUMBER
      },
    })
    const dropConfigsTable = new ddb.Table(this, "DropConfigsTable", {
      partitionKey: {
        name: "dropConfigId",
        type: ddb.AttributeType.STRING
      },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
    });
    dropConfigsTable.grantReadWriteData(functionRole);
    dropConfigsTable.addGlobalSecondaryIndex({
      indexName: "dropConfigAccountIndex",
      partitionKey: { name: "accountId", type: ddb.AttributeType.STRING },
      sortKey: {
        name: "createdAt", type: ddb.AttributeType.NUMBER
      },
    })
    const tableNameEnvironments = {
      DDB_FORWARDING_TABLE_NAME: forwardingTable.tableName,
      DDB_MAPPING_TABLE_NAME: accountMappingsTable.tableName,
      DDB_ACCOUNTS_TABLE_NAME: accountsTable.tableName,
      DDB_DROP_CONFIGS_TABLE_NAME: dropConfigsTable.tableName,
    };

    // queue
    // 配送に失敗したメッセージの退避先。標準キューの DLQ では、保持期間は元のキューに積まれた時刻から数える
    const forwardingDeadLetterQueue = new sqs.Queue(this, "ForwardingDeadLetterQueue", {
      retentionPeriod: Duration.days(14),
    });
    const forwardingQueue = new sqs.Queue(this, "ForwardingQueue", {
      // 再試行の間隔。maxReceiveCount 5 回で、DLQ に移るまでおよそ25分
      visibilityTimeout: Duration.minutes(5),
      deadLetterQueue: {
        queue: forwardingDeadLetterQueue,
        maxReceiveCount: 5,
      },
    });
    forwardingQueue.grantConsumeMessages(functionRole);
    forwardingQueue.grantSendMessages(functionRole);

    // 受信側のデーモンがロングポーリングで取りに来るキュー。デーモンが長く止まっても失われないよう、保持期間は最大の14日
    const deliveryDeadLetterQueue = new sqs.Queue(this, "DeliveryDeadLetterQueue", {
      retentionPeriod: Duration.days(14),
    });
    const deliveryQueue = new sqs.Queue(this, "DeliveryQueue", {
      retentionPeriod: Duration.days(14),
      visibilityTimeout: Duration.minutes(5),
      receiveMessageWaitTime: Duration.seconds(20),
      deadLetterQueue: {
        queue: deliveryDeadLetterQueue,
        maxReceiveCount: 5,
      },
    });
    deliveryQueue.grantSendMessages(functionRole);

    // 受信側が配送を終えたメールの forwardingId を積むキュー。status の更新は Lambda が行い、受信側には DynamoDB を触らせない
    const deliveryCompletionDeadLetterQueue = new sqs.Queue(this, "DeliveryCompletionDeadLetterQueue", {
      retentionPeriod: Duration.days(14),
    });
    const deliveryCompletionQueue = new sqs.Queue(this, "DeliveryCompletionQueue", {
      retentionPeriod: Duration.days(14),
      visibilityTimeout: Duration.minutes(1),
      deadLetterQueue: {
        queue: deliveryCompletionDeadLetterQueue,
        maxReceiveCount: 5,
      },
    });
    deliveryCompletionQueue.grantConsumeMessages(functionRole);

    const queueNameEnvironments = {
      SQS_FORWARDING_QUEUE_URL: forwardingQueue.queueUrl,
      SQS_DELIVERY_QUEUE_URL: deliveryQueue.queueUrl,
    }

    // mail receive
    const receiveBucket = new s3.Bucket(this, "ReceiveMailsBucket", {
      accessControl: s3.BucketAccessControl.PRIVATE,
    });
    receiveBucket.addLifecycleRule({
      expiration: Duration.days(90),
    })
    receiveBucket.grantRead(functionRole);
    const receiveTopic = new sns.Topic(this, "ReceiveMailTopic");
    const ruleSet = new ses.ReceiptRuleSet(this, "MailForwarderStack-ReceiveRuleSet", {
      rules: [
        {
          actions: [
            new sesActions.S3({
              bucket: receiveBucket,
              topic: receiveTopic,
            })
          ]
        }
      ]
    });

    // vpc
    const vpc = new ec2.Vpc(this, "MailForwarderVPC", {
      natGateways: 0,
      maxAzs: 2,
      subnetConfiguration: [
        {
          name: "private",
          subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
        }
      ],
      ipProtocol: ec2.IpProtocol.DUAL_STACK,
      enableDnsHostnames: true,
      enableDnsSupport: true,
    });
    vpc.addGatewayEndpoint("S3Gateway", {
      service: ec2.GatewayVpcEndpointAwsService.S3,
    });
    vpc.addGatewayEndpoint("DynamoDBGateway", {
      service: ec2.GatewayVpcEndpointAwsService.DYNAMODB,
    });

    const securityGroup = new ec2.SecurityGroup(this, "MailForwarderSecurityGroup", {
      vpc,
      allowAllOutbound: true,
      allowAllIpv6Outbound: true,
    });

    // lambda environment
    const environment = {
      ...tableNameEnvironments,
      ...queueNameEnvironments,
      RECEIVE_BUCKET_NAME: receiveBucket.bucketName,
      DELIVERY_MODE: deliveryMode,
      MAIL_RECEIVER_URL: mailReceiverUrl,
      MAIL_RECEIVER_AUTH: mailReceiverAuthorization,
      MAIL_RECEIVER_AUTH_HEADER: mailReceiverAuthorizationHeader,
      MAIL_RECEIVER_GOOGLE_AUTHORIZATION_ENABLED: mailReceiverGoogleWorkloadAuthorizationEnabled ? "1" : "0",
      MAIL_RECEIVER_GOOGLE_WORKLOAD_CREDENTIAL_CONFIG: mailReceiverGoogleWorkloadCredentialConfig,
      GOOGLE_APPLICATION_CREDENTIALS: mailReceiverGoogleWorkloadCredentialConfig ? "/tmp/google-application-credentials.json" : "",
    };

    // Mail Receive handler
    const receiveMailFunction = new lambda.Function(this, "ReceiveMailHandler", {
      runtime: lambda.Runtime.NODEJS_24_X,
      code,
      environment,
      role: functionRole,
      handler: "index.receiveMailTopicHandler"
    });
    receiveMailFunction.addPermission("ReceiveMailTopicFunctionPermission", {
      principal: new iam.ServicePrincipal("sns.amazonaws.com"),
      action: "lambda:InvokeFunction",
      sourceArn: receiveTopic.topicArn
    });
    receiveMailFunction.addEventSource(new lambdaEvents.SnsEventSource(receiveTopic));

    // forwarding queue handler
    const forwardMailFunction = new lambda.Function(this, "ForwardMailHandler", {
      runtime: lambda.Runtime.NODEJS_24_X,
      code,
      environment,
      role: functionRole,
      handler: "index.forwardMailTopicHandler",
      timeout: Duration.seconds(20),
      vpc,
      securityGroups: [securityGroup],
      ipv6AllowedForDualStack: true,
      memorySize: 256,
    });
    forwardMailFunction.addPermission("ForwardMailQueueFunctionPermission", {
      principal: new iam.ServicePrincipal("sqs.amazonaws.com"),
      action: "lambda:InvokeFunction",
      sourceArn: forwardingQueue.queueArn
    });
    forwardMailFunction.addEventSource(new lambdaEvents.SqsEventSource(forwardingQueue, {
      reportBatchItemFailures: true,
    }));

    // delivery completion handler
    const deliveryCompletedFunction = new lambda.Function(this, "DeliveryCompletedHandler", {
      runtime: lambda.Runtime.NODEJS_24_X,
      code,
      environment,
      role: functionRole,
      handler: "index.deliveryCompletedHandler",
      timeout: Duration.seconds(20),
    });
    deliveryCompletedFunction.addEventSource(new lambdaEvents.SqsEventSource(deliveryCompletionQueue, {
      reportBatchItemFailures: true,
    }));

    // DLQ monitoring
    const alarmTopic = new sns.Topic(this, "AlarmTopic");
    const addDeadLetterAlarm = (id: string, queue: sqs.Queue, description: string) => {
      const alarm = new cloudwatch.Alarm(this, id, {
        alarmDescription: description,
        metric: queue.metricApproximateNumberOfMessagesVisible({
          period: Duration.minutes(5),
          statistic: cloudwatch.Stats.MAXIMUM,
        }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      alarm.addAlarmAction(new cloudwatchActions.SnsAction(alarmTopic));
      alarm.addOkAction(new cloudwatchActions.SnsAction(alarmTopic));
    };
    addDeadLetterAlarm("ForwardingDeadLetterQueueAlarm", forwardingDeadLetterQueue, "ForwardingQueue の DLQ にメッセージが滞留しています");
    addDeadLetterAlarm("DeliveryDeadLetterQueueAlarm", deliveryDeadLetterQueue, "DeliveryQueue の DLQ にメッセージが滞留しています");
    addDeadLetterAlarm(
      "DeliveryCompletionDeadLetterQueueAlarm",
      deliveryCompletionDeadLetterQueue,
      "DeliveryCompletionQueue の DLQ にメッセージが滞留しています",
    );

    if (alarmNotifyUrl) {
      // 通知先は Discord の Webhook URL(ALARM_NOTIFY_URL)
      const alarmNotifyFunction = new lambda.Function(this, "AlarmNotifyHandler", {
        runtime: lambda.Runtime.NODEJS_24_X,
        code,
        environment: {
          ...environment,
          ALARM_NOTIFY_URL: alarmNotifyUrl,
        },
        role: functionRole,
        handler: "index.alarmNotifyHandler",
        timeout: Duration.seconds(20),
      });
      alarmTopic.addSubscription(new snsSubscriptions.LambdaSubscription(alarmNotifyFunction));
    }

    // Delivery daemon
    // 受信側のデーモンは、GCE のメタデータサーバーから取った Google ID トークンでこのロールを引き受ける
    if (deliveryDaemonGoogleSubjects.length > 0) {
      // サービスアカウントごとに信頼の文を分け、aud と sub が同じサービスアカウントの組でだけ引き受けられるようにする
      const googlePrincipal = (subject: string) =>
        new iam.WebIdentityPrincipal("accounts.google.com", {
          StringEquals: {
            // accounts.google.com:aud は ID トークンの azp(サービスアカウントの一意の ID)、oaud は aud
            "accounts.google.com:aud": subject,
            "accounts.google.com:sub": subject,
            "accounts.google.com:oaud": deliveryDaemonGoogleAudience,
          },
        });
      const [firstSubject, ...otherSubjects] = deliveryDaemonGoogleSubjects;
      const deliveryDaemonRole = new iam.Role(this, "DeliveryDaemonRole", {
        assumedBy: googlePrincipal(firstSubject),
      });
      for (const subject of otherSubjects) {
        deliveryDaemonRole.assumeRolePolicy?.addStatements(new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["sts:AssumeRoleWithWebIdentity"],
          principals: [googlePrincipal(subject)],
        }));
      }
      deliveryQueue.grantConsumeMessages(deliveryDaemonRole);
      deliveryCompletionQueue.grantSendMessages(deliveryDaemonRole);
      receiveBucket.grantRead(deliveryDaemonRole);
      new CfnOutput(this, "DeliveryDaemonRoleArn", { value: deliveryDaemonRole.roleArn });
    }
    new CfnOutput(this, "DeliveryQueueUrl", { value: deliveryQueue.queueUrl });
    new CfnOutput(this, "DeliveryCompletionQueueUrl", { value: deliveryCompletionQueue.queueUrl });
    new CfnOutput(this, "ReceiveBucketName", { value: receiveBucket.bucketName });

    // Mailbox
    const muaUser = new iam.User(this, "MailForwarder-MUAUser");
    const mailboxBucket = new s3.Bucket(this, "MailboxBucket", {
      accessControl: s3.BucketAccessControl.PRIVATE,
    });
    mailboxBucket.grantReadWrite(muaUser);

    // Mail Sender
    const mailSender = new iam.User(this, "MailSender");
    mailSender.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      resources: [
        '*'
      ],
      actions: [
        'ses:SendRawEmail',
        'ses:SendEmail',
      ]
    }));
  }
}
