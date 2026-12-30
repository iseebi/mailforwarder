import { Duration, Stack, StackProps } from "aws-cdk-lib";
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
}

export class PackagesStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps & PackageStackProps) {
    super(scope, id, props);

    const mailReceiverUrl = props?.mailReceiverUrl;
    if (!mailReceiverUrl) {
      throw new Error("MAIL_RECEIVER_URL Required.");
    }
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
    const queueNameEnvironments = {
      SQS_FORWARDING_QUEUE_URL: forwardingQueue.queueUrl,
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

    // DLQ monitoring
    const alarmTopic = new sns.Topic(this, "AlarmTopic");
    const deadLetterAlarm = new cloudwatch.Alarm(this, "ForwardingDeadLetterQueueAlarm", {
      alarmDescription: "ForwardingQueue の DLQ にメッセージが滞留しています",
      metric: forwardingDeadLetterQueue.metricApproximateNumberOfMessagesVisible({
        period: Duration.minutes(5),
        statistic: cloudwatch.Stats.MAXIMUM,
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    deadLetterAlarm.addAlarmAction(new cloudwatchActions.SnsAction(alarmTopic));
    deadLetterAlarm.addOkAction(new cloudwatchActions.SnsAction(alarmTopic));

    if (alarmNotifyUrl) {
      // Google の ID トークンを取るために、配送用と同じロール(WIF の信頼先)を使う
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
