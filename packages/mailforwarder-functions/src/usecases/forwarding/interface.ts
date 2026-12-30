import { Forwarding } from "../../models";

export interface ForwardingUseCase {
  handleForwardEventAsync(message: Forwarding): Promise<void>;
  /** 受信側からの配送完了の通知を処理する */
  handleDeliveryCompletedAsync(forwardingId: string): Promise<void>;
}
