import { Forwarding } from "../../models";

export interface ForwardingRepository {
  getAsync(forwardingId: string): Promise<Forwarding | undefined>;
  requestForwardAsync(forwarding: Forwarding): Promise<void>;
  markFailedAsync(forwardingId: string): Promise<void>;
  markDroppedAsync(forwardingId: string): Promise<void>;
  /**
   * メールを配送し、成功したら completed にする。
   * 配送に失敗した場合は status を変えずに例外を投げる(SQS に再配送させるため)。
   */
  executeForwardAsync(forwarding: Forwarding, accountEmail: string): Promise<boolean>;
  /**
   * DeliveryQueue に配送を依頼する。status は received のまま残し、受信側からの完了通知で completed にする。
   * verifyOnly なら、受信側には確認だけをさせる(すでに配送済みのとき)。
   */
  requestDeliveryAsync(forwarding: Forwarding, accountEmail: string, verifyOnly: boolean): Promise<void>;
  /**
   * status が received のときだけ completed にする。更新したら true、項目がないか received でなければ false。
   */
  markDeliveredAsync(forwardingId: string): Promise<boolean>;
}
