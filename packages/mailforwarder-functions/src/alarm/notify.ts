interface CloudWatchAlarmMessage {
  AlarmName?: string;
  AlarmDescription?: string | null;
  NewStateValue?: string;
  NewStateReason?: string;
  StateChangeTime?: string;
  Region?: string;
}

const stateIcon = (state: string | undefined): string => {
  switch (state) {
    case "ALARM":
      return "🚨";
    case "OK":
      return "✅";
    default:
      return "⚠️";
  }
};

/**
 * CloudWatch アラームの SNS メッセージを、Discord 向けの {content} に整形する。
 * JSON でないメッセージはそのまま本文に入れる。
 */
export const formatAlarmMessage = (subject: string | undefined, rawMessage: string): string => {
  let alarm: CloudWatchAlarmMessage | undefined;
  try {
    alarm = JSON.parse(rawMessage) as CloudWatchAlarmMessage;
  } catch {
    alarm = undefined;
  }
  if (!alarm || !alarm.AlarmName) {
    return `⚠️ mailforwarder: ${subject ?? "通知"}\n${rawMessage}`.slice(0, 1900);
  }
  const lines = [
    `${stateIcon(alarm.NewStateValue)} mailforwarder ${alarm.NewStateValue ?? ""}: ${alarm.AlarmName}`,
    alarm.AlarmDescription ?? "",
    alarm.NewStateReason ?? "",
    alarm.StateChangeTime ? `(${alarm.Region ?? ""} ${alarm.StateChangeTime})` : "",
  ].filter((l) => l.length > 0);
  return lines.join("\n").slice(0, 1900);
};

/**
 * Discord の Webhook URL に {content} を POST する。
 * Webhook URL 自体が秘密の値なので、認証ヘッダーは付けない。
 */
export const postNotificationAsync = async (url: string, content: string): Promise<void> => {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content }),
  });
  if (!response.ok) {
    throw new Error(`Failed to post notification: ${response.status} ${response.statusText}`);
  }
};
