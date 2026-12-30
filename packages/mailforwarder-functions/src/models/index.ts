import { SESMailCommonHeaders } from "aws-lambda/trigger/ses";

export const ForwardingStatus = {
  Received: "received",
  Completed: "completed",
  Failed: "failed",
  Dropped: "dropped",
};
export type ForwardingStatus = typeof ForwardingStatus[keyof typeof ForwardingStatus];

export interface Forwarding {
  forwardingId: string;  // ${objectKey}/${mappingKey}
  createdAt: number;
  forwardedAt?: number;
  objectKey: string;
  recipient: string;
  mappingKey: string;
  accountId: string;
  timestamp: number;
  headers: SESMailCommonHeaders;
  status: ForwardingStatus;
}

/**
 * 配送の方式。
 * - post: 配送先に HTTP で POST する(従来の方式)
 * - queue: DeliveryQueue に積み、受信側のデーモンに配送させる
 * - both: POST したうえで DeliveryQueue にも積む(切り替え前の確認用)
 */
export const DeliveryMode = {
  Post: "post",
  Queue: "queue",
  Both: "both",
} as const;
export type DeliveryMode = typeof DeliveryMode[keyof typeof DeliveryMode];

/** DeliveryQueue に積むメッセージ。本文は objectKey で受信バケットから取る */
export interface DeliveryMessage {
  forwardingId: string;
  to: string;
  from: string;
  objectKey: string;
  /**
   * true なら、すでに POST で配送済み(both)。受信側は本文の取得と配送先への接続だけを確かめ、配送しない
   */
  verifyOnly?: boolean;
}

/** 受信側が配送を終えたときに DeliveryCompletionQueue に積むメッセージ */
export interface DeliveryCompletion {
  forwardingId: string;
}

export interface AccountMapping {
  mappingKey: string;
  accountId: string;
  createdAt: number;
}

export interface Account {
  accountId: string;
  createdAt: number;
  accountEmail: string;
}

export interface DropConfig {
  dropConfigId: string; // ${accountId}/${dropAddress}
  accountId: string;
  dropAddress: string;
  createdAt: number;
}
