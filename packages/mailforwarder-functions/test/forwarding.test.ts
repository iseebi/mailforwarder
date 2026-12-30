import * as assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Account, DeliveryMode, Forwarding, ForwardingStatus } from "../src/models";
import { AccountsRepository } from "../src/repositories/accounts";
import { ForwardingRepository } from "../src/repositories/forwarding";
import { ForwardingUseCaseImplementation } from "../src/usecases/forwarding";

const forwarding: Forwarding = {
  forwardingId: "obj1/alias",
  createdAt: 1,
  objectKey: "obj1",
  recipient: "alias@example.com",
  mappingKey: "alias",
  accountId: "account1",
  timestamp: 1,
  headers: {} as Forwarding["headers"],
  status: ForwardingStatus.Received,
};

const account: Account = { accountId: "account1", createdAt: 1, accountEmail: "user@example.com" };

class FakeForwardingRepository implements ForwardingRepository {
  public calls: string[] = [];
  public markDeliveredResult = true;

  public constructor(private readonly item: Forwarding | undefined = forwarding) {}

  public async getAsync(): Promise<Forwarding | undefined> {
    return this.item;
  }
  public async requestForwardAsync(): Promise<void> {
    this.calls.push("requestForward");
  }
  public async markFailedAsync(): Promise<void> {
    this.calls.push("markFailed");
  }
  public async markDroppedAsync(): Promise<void> {
    this.calls.push("markDropped");
  }
  public async executeForwardAsync(_f: Forwarding, accountEmail: string): Promise<boolean> {
    this.calls.push(`post:${accountEmail}`);
    return true;
  }
  public async requestDeliveryAsync(_f: Forwarding, accountEmail: string, verifyOnly: boolean): Promise<void> {
    this.calls.push(`queue:${accountEmail}:${verifyOnly ? "verify" : "deliver"}`);
  }
  public async markDeliveredAsync(forwardingId: string): Promise<boolean> {
    this.calls.push(`markDelivered:${forwardingId}`);
    return this.markDeliveredResult;
  }
}

const accounts = (drop = false): AccountsRepository =>
  ({
    getAsync: async () => account,
    isDropAsync: async () => drop,
  }) as unknown as AccountsRepository;

describe("配送の方式", () => {
  test("post は POST だけ", async () => {
    const repo = new FakeForwardingRepository();
    await new ForwardingUseCaseImplementation(repo, accounts(), DeliveryMode.Post).handleForwardEventAsync(forwarding);
    assert.deepEqual(repo.calls, ["post:user@example.com"]);
  });

  test("queue は DeliveryQueue に配送を依頼するだけ", async () => {
    const repo = new FakeForwardingRepository();
    await new ForwardingUseCaseImplementation(repo, accounts(), DeliveryMode.Queue).handleForwardEventAsync(forwarding);
    assert.deepEqual(repo.calls, ["queue:user@example.com:deliver"]);
  });

  test("both は POST したあとに確認だけのメッセージを積む", async () => {
    const repo = new FakeForwardingRepository();
    await new ForwardingUseCaseImplementation(repo, accounts(), DeliveryMode.Both).handleForwardEventAsync(forwarding);
    assert.deepEqual(repo.calls, ["post:user@example.com", "queue:user@example.com:verify"]);
  });

  test("Drop されるメールはキューに積まない", async () => {
    const repo = new FakeForwardingRepository();
    await new ForwardingUseCaseImplementation(repo, accounts(true), DeliveryMode.Queue).handleForwardEventAsync(forwarding);
    assert.deepEqual(repo.calls, ["markDropped"]);
  });

  test("completed のメールはキューに積まない", async () => {
    const repo = new FakeForwardingRepository({ ...forwarding, status: ForwardingStatus.Completed });
    await new ForwardingUseCaseImplementation(repo, accounts(), DeliveryMode.Queue).handleForwardEventAsync(forwarding);
    assert.deepEqual(repo.calls, []);
  });
});

describe("配送完了の通知", () => {
  test("completed にする", async () => {
    const repo = new FakeForwardingRepository();
    await new ForwardingUseCaseImplementation(repo, accounts(), DeliveryMode.Queue).handleDeliveryCompletedAsync("obj1/alias");
    assert.deepEqual(repo.calls, ["markDelivered:obj1/alias"]);
  });

  test("received でなくても失敗にしない(同じ通知が2回届いた場合)", async () => {
    const repo = new FakeForwardingRepository();
    repo.markDeliveredResult = false;
    await new ForwardingUseCaseImplementation(repo, accounts(), DeliveryMode.Queue).handleDeliveryCompletedAsync("obj1/alias");
  });
});
