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
}
