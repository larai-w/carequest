import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CareLog } from "@/lib/types";
import { backupCareLogs, deleteCloudEntry, fetchCareEntriesResult } from "@/lib/api";

vi.mock("@/lib/api", () => ({
  checkSignIn: async () => "signed-in",
  checkCurrentDeviceOwner: async () => "ok",
  backupCareLogs: vi.fn(),
  deleteCloudEntry: vi.fn(),
  fetchCareEntriesResult: vi.fn(),
}));

const state = "carequest-state-v1";
const queue = "carequest-pending-cloud-deletes-v1";
const local: CareLog = {
  id: "local", title: "見本", taskId: "example", points: 1,
  energyLevel: "normal", date: "2035-01-01", completedAt: "2035-01-01T10:00:00",
};
const removed = { ...local, id: "removed" };
const store = new Map<string, string>();
const get = vi.fn((key: string) => store.get(key) ?? null);
beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  store.clear();
  store.set(state, JSON.stringify({ version: 6, logs: [local] }));
  store.set(queue, JSON.stringify([removed.id]));
  vi.stubGlobal("window", {
    localStorage: {
      getItem: get,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    },
    dispatchEvent: vi.fn(),
  });
  vi.stubGlobal("fetch", vi.fn(() => { throw Error("offline"); }));
  vi.mocked(fetchCareEntriesResult).mockResolvedValue({ status: "ok", entries: [removed], partial: false });
  vi.mocked(backupCareLogs).mockResolvedValue({ skipped: false, total: 1, succeeded: 1, failed: 0 });
  vi.mocked(deleteCloudEntry).mockResolvedValue({ skipped: false, ok: true });
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

async function expectStopped() {
  const { syncOnSignIn } = await import("@/lib/sync");
  const before = new Map(store);
  const result = await syncOnSignIn();
  expect.soft(store).toEqual(before);
  expect.soft(window.dispatchEvent).not.toHaveBeenCalled();
  expect.soft(backupCareLogs).not.toHaveBeenCalled();
  expect.soft(deleteCloudEntry).not.toHaveBeenCalled();
  expect(result).toMatchObject({ restoreIssue: "storage-unavailable", restoredCount: 0, backedUp: false });
  const { signInSyncMessage } = await import("@/lib/cloudMessages");
  expect(signInSyncMessage(result)).toContain("同期を止めました");
}

it.each([false, true])("記録の読み取り異常で送信も削除も中断する（新規分あり %s）", async fresh => {
  store.set(state, "{broken");
  if (fresh) vi.mocked(fetchCareEntriesResult).mockResolvedValue({
    status: "ok", entries: [{ ...local, id: "other" }], partial: false,
  });
  await expectStopped();
});

it("クラウド障害の後、送信直前の端末読み取りに失敗したら中断する", async () => {
  vi.mocked(fetchCareEntriesResult).mockResolvedValue({ status: "failed" });
  store.set(state, JSON.stringify({ version: 999, logs: [] }));
  await expectStopped();
});

it.each(["", "{broken", "{}", '["other",null]'])("削除待ちが不正なときは取り込みも削除もしない %j", async raw => {
  store.set(queue, raw);
  await expectStopped();
});

it("削除待ちを最初の一度だけ読めなくても、同じ同期では処理を進めない", async () => {
  let once = true;
  get.mockImplementation(key => {
    if (key === queue && once) { once = false; throw Error("temporary"); }
    return store.get(key) ?? null;
  });
  await expectStopped();
  expect((await (await import("@/lib/sync")).syncOnSignIn()).backedUp).toBe(true);
  expect(deleteCloudEntry).toHaveBeenCalledWith(removed.id);
});

it("手動復元の応答待ちに削除待ちが読めなくなったら、端末の記録を変えない", async () => {
  store.delete(queue);
  const before = store.get(state);
  vi.mocked(fetchCareEntriesResult).mockImplementation(async () => {
    store.set(queue, "{broken");
    return { status: "ok", entries: [removed], partial: false };
  });
  const { restoreCloudEntries } = await import("@/lib/sync");
  const result = await restoreCloudEntries();
  expect(store.get(state)).toBe(before);
  expect(result.status).toBe("storage-unavailable");
});

it("壊れた削除待ちの一部で削除せず、別の取り消しで上書きしない", async () => {
  const raw = '["removed",null]';
  store.set(queue, raw);
  const { flushPendingCloudDeletes, markDeletedForCloud } = await import("@/lib/cloudDeletes");
  await flushPendingCloudDeletes(deleteCloudEntry);
  markDeletedForCloud("other");
  expect.soft(deleteCloudEntry).not.toHaveBeenCalled();
  expect(store.get(queue)).toBe(raw);
});

it("端末の記録が読めないときは単独の削除処理でも送らない", async () => {
  store.set(state, "{broken");
  const { flushPendingCloudDeletes } = await import("@/lib/cloudDeletes");
  await flushPendingCloudDeletes(deleteCloudEntry);
  expect(deleteCloudEntry).not.toHaveBeenCalled();
  expect(store.get(queue)).toBe(JSON.stringify([removed.id]));
});

it("元に戻した後、削除待ちの解除に失敗していても端末にある記録を消さない", async () => {
  store.set(state, JSON.stringify({ version: 6, logs: [local, removed] }));
  window.localStorage.removeItem = () => { throw Error("temporary"); };
  const { unmarkDeletedForCloud, flushPendingCloudDeletes } = await import("@/lib/cloudDeletes");
  unmarkDeletedForCloud(removed.id);
  await flushPendingCloudDeletes(deleteCloudEntry);
  expect(deleteCloudEntry).not.toHaveBeenCalled();
});
