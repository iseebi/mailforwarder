#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { PackagesStack } from '../lib/packages-stack';

const app = new cdk.App();
new PackagesStack(app, 'MailForwarderStack', {
  mailReceiverUrl: process.env.MAIL_RECEIVER_URL || "",
  mailReceiverAuthorization: process.env.MAIL_RECEIVER_AUTH || "",
  mailReceiverAuthorizationHeader: process.env.MAIL_RECEIVER_AUTH_HEADER || "",
  mailReceiverGoogleWorkloadAuthorizationEnabled: process.env.MAIL_RECEIVER_GOOGLE_AUTHORIZATION_ENABLED || "",
  mailReceiverGoogleWorkloadCredentialConfig: process.env.MAIL_RECEIVER_GOOGLE_WORKLOAD_CREDENTIAL_CONFIG || "",
  alarmNotifyUrl: process.env.ALARM_NOTIFY_URL || "",
  deliveryMode: process.env.DELIVERY_MODE || "",
  deliveryDaemonGoogleSubject: process.env.DELIVERY_DAEMON_GOOGLE_SUBJECT || "",
  deliveryDaemonGoogleAudience: process.env.DELIVERY_DAEMON_GOOGLE_AUDIENCE || "",

  /* If you don't specify 'env', this stack will be environment-agnostic.
   * Account/Region-dependent features and context lookups will not work,
   * but a single synthesized template can be deployed anywhere. */

  /* Uncomment the next line to specialize this stack for the AWS Account
   * and Region that are implied by the current CLI configuration. */
  // env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },

  /* Uncomment the next line if you know exactly what Account and Region you
   * want to deploy the stack to. */
  // env: { account: '123456789012', region: 'us-east-1' },

  /* For more information, see https://docs.aws.amazon.com/cdk/latest/guide/environments.html */
});
