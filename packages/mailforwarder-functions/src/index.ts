import { Context, SESMessage, SNSEvent, SQSBatchResponse, SQSEvent } from "aws-lambda";
import * as fs from "fs";
import { formatAlarmMessage, postNotificationAsync } from "./alarm/notify";
import AppContainer from "./container";
import { DeliveryCompletion, Forwarding } from "./models";

const container = new AppContainer();

if (process.env.MAIL_RECEIVER_GOOGLE_WORKLOAD_CREDENTIAL_CONFIG && process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  const configPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  fs.writeFileSync(configPath, process.env.MAIL_RECEIVER_GOOGLE_WORKLOAD_CREDENTIAL_CONFIG, { mode: 0o600 });
}

export const receiveMailTopicHandler = async (event: SNSEvent, _context: Context): Promise<void> => {
  await Promise.all(
    event.Records.map(async (e) => {
      const message = JSON.parse(e.Sns.Message) as SESMessage;
      await container.getReceiveUseCase().handleReceiveEventAsync(message);
    }),
  );
};

/**
 * ForwardingQueue のハンドラ。
 * イベントソースで ReportBatchItemFailures を有効にしているので、失敗したメッセージだけを返し、
 * 成功したメッセージは SQS から削除させる。
 */
export const forwardMailTopicHandler = async (event: SQSEvent, _context: Context): Promise<SQSBatchResponse> => {
  const results = await Promise.allSettled(
    event.Records.map(async (e) => {
      const forwarding = JSON.parse(e.body) as Forwarding;
      await container.getForwardingUseCase().handleForwardEventAsync(forwarding);
    }),
  );
  const batchItemFailures = results.flatMap((result, index) => {
    if (result.status === "fulfilled") {
      return [];
    }
    const record = event.Records[index];
    console.error(`[${record.messageId}] forwarding failed`, result.reason);
    return [{ itemIdentifier: record.messageId }];
  });
  return { batchItemFailures };
};

/**
 * DeliveryCompletionQueue のハンドラ。受信側が配送を終えたメールを completed にする。
 */
export const deliveryCompletedHandler = async (event: SQSEvent, _context: Context): Promise<SQSBatchResponse> => {
  const results = await Promise.allSettled(
    event.Records.map(async (e) => {
      const completion = JSON.parse(e.body) as DeliveryCompletion;
      if (!completion.forwardingId) {
        throw new Error("forwardingId is missing");
      }
      await container.getForwardingUseCase().handleDeliveryCompletedAsync(completion.forwardingId);
    }),
  );
  const batchItemFailures = results.flatMap((result, index) => {
    if (result.status === "fulfilled") {
      return [];
    }
    const record = event.Records[index];
    console.error(`[${record.messageId}] delivery completion failed`, result.reason);
    return [{ itemIdentifier: record.messageId }];
  });
  return { batchItemFailures };
};

/**
 * CloudWatch アラーム(SNS)を通知先に転送するハンドラ。ALARM_NOTIFY_URL を設定したときだけデプロイされる。
 */
export const alarmNotifyHandler = async (event: SNSEvent, _context: Context): Promise<void> => {
  const url = process.env.ALARM_NOTIFY_URL;
  if (!url) {
    console.warn("ALARM_NOTIFY_URL is not set");
    return;
  }
  for (const record of event.Records) {
    const content = formatAlarmMessage(record.Sns.Subject, record.Sns.Message);
    await postNotificationAsync(url, content);
    console.log(`Posted alarm notification: ${content.split("\n")[0]}`);
  }
};
