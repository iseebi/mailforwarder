import { DeliveryMode, Forwarding, ForwardingStatus } from "../../models";
import { AccountsRepository } from "../../repositories/accounts";
import { ForwardingRepository } from "../../repositories/forwarding";
import { ForwardingUseCase } from "./interface";

class ForwardingUseCaseImplementation implements ForwardingUseCase {
  private forwardingRepository: ForwardingRepository;
  private accountsRepository: AccountsRepository;
  private deliveryMode: DeliveryMode;

  public constructor(
    forwardingRepository: ForwardingRepository,
    accountsRepository: AccountsRepository,
    deliveryMode: DeliveryMode = DeliveryMode.Post,
  ) {
    this.forwardingRepository = forwardingRepository;
    this.accountsRepository = accountsRepository;
    this.deliveryMode = deliveryMode;
  }

  public async handleForwardEventAsync(inputForwarding: Forwarding): Promise<void> {
    // Pre-check
    const forwarding = await this.forwardingRepository.getAsync(inputForwarding.forwardingId);
    if (!forwarding) {
      console.warn(`[${inputForwarding.forwardingId}] forwarding not found`);
      return;
    }
    if (forwarding.status === ForwardingStatus.Completed) {
      console.warn(`[${inputForwarding.forwardingId}] already finished`);
      return;
    }

    // Account
    const account = await this.accountsRepository.getAsync(forwarding.accountId);
    if (!account) {
      console.warn(`[${inputForwarding.forwardingId}] account not found`);
      await this.forwardingRepository.markFailedAsync(forwarding.forwardingId);
      return;
    }

    // Drop
    const drop = await this.accountsRepository.isDropAsync(account.accountId, forwarding.recipient);
    if (drop === true) {
      console.info(`[${inputForwarding.forwardingId}] drop`);
      await this.forwardingRepository.markDroppedAsync(forwarding.forwardingId);
      return;
    }

    // Forwarding
    console.info(`[${inputForwarding.forwardingId}] forwarding start (mode: ${this.deliveryMode})`);
    if (this.deliveryMode === DeliveryMode.Post || this.deliveryMode === DeliveryMode.Both) {
      await this.forwardingRepository.executeForwardAsync(forwarding, account.accountEmail);
    }
    if (this.deliveryMode === DeliveryMode.Queue || this.deliveryMode === DeliveryMode.Both) {
      // both では POST で配送したあとに、確認だけのメッセージとして積む
      await this.forwardingRepository.requestDeliveryAsync(
        forwarding,
        account.accountEmail,
        this.deliveryMode === DeliveryMode.Both,
      );
    }
    console.info(`[${inputForwarding.forwardingId}] forwarding end`);
  }

  public async handleDeliveryCompletedAsync(forwardingId: string): Promise<void> {
    const updated = await this.forwardingRepository.markDeliveredAsync(forwardingId);
    if (!updated) {
      // 同じ完了の通知が2回届いたか、項目がない
      console.warn(`[${forwardingId}] not marked: not found or not received`);
    }
  }
}

export default ForwardingUseCaseImplementation;
