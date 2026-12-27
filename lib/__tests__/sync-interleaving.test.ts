// In an isolated CareQuest copy, place this file in lib/__tests__/.
// No network, real user identity, browser storage or account is involved.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CareLog } from "@/lib/types";
import { createInitialState, loadCareState, saveCareState } from "@/lib/storage";
import { removeLog, restoreLog } from "@/lib/logs";
import {
  flushPendingCloudDeletes,
  markDeletedForCloud,
  pendingCloudDeletes,
  unmarkDeletedForCloud,
} from "@/lib/cloudDeletes";
import { restoreCloudEntries, syncOnSignIn } from "@/lib/sync";
import { backupCareLogs, deleteCloudEntry, fetchCareEntriesResult } from "@/lib/api";

vi.mock("@/lib/api", () => ({
  checkCurrentDeviceOwner: async () => "ok",
  checkSignIn: async () => "signed-in",
  fetchCareEntriesResult: vi.fn(),
  backupCareLogs: vi.fn(),
  deleteCloudEntry: vi.fn(),
}));

function row(id: string, title = "架空の項目"): CareLog {
  return { id, title, taskId: "sample", points: 1, energyLevel: "normal",
    date: "2035-01-01", completedAt: "2035-01-01T10:00:00" };
}
const a = row("a"), b = row("b"), c = row("c");
const remote = new Map<string, CareLog>();
const uploaded: string[] = [];
const removed: string[] = [];
const storedIds = () => loadCareState().logs.map(x => x.id).sort();
function save(logs: CareLog[]) {
  expect(saveCareState({ ...loadCareState(), logs })).toBe(true);
}
function cancel(log: CareLog) {
  save(removeLog(loadCareState().logs, log.id));
  markDeletedForCloud(log.id);
}
function putBack(log: CareLog) {
  save(restoreLog(loadCareState().logs, log));
  unmarkDeletedForCloud(log.id);
}
function latch() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}
function delayListing() {
  const captured = latch(), release = latch();
  vi.mocked(fetchCareEntriesResult).mockImplementationOnce(async () => {
    const entries = [...remote.values()];
    captured.open();
    await release.wait;
    return { status: "ok", entries, partial: false };
  });
  return { started: captured.wait, resume: release.open };
}
async function erase(id: string) {
  removed.push(id);
  remote.delete(id);
  return { skipped: false, ok: true } as const;
}

beforeEach(() => {
  vi.resetAllMocks();
  const mem = new Map<string, string>();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v); },
      removeItem: (k: string) => { mem.delete(k); },
    },
    dispatchEvent: vi.fn(),
  });
  vi.stubGlobal("fetch", vi.fn(() => { throw Error("No network allowed"); }));
  remote.clear();
  for (const x of [a, b, c]) remote.set(x.id, x);
  uploaded.length = removed.length = 0;
  expect(saveCareState({ ...createInitialState(), logs: [a, b] })).toBe(true);
  vi.mocked(fetchCareEntriesResult).mockImplementation(async () => ({
    status: "ok", entries: [...remote.values()], partial: false,
  }));
  vi.mocked(deleteCloudEntry).mockImplementation(erase);
  vi.mocked(backupCareLogs).mockImplementation(async logs => {
    for (const x of logs) {
      uploaded.push(x.id);
      remote.set(x.id, x);
    }
    return { skipped: false, succeeded: logs.length, failed: 0, total: logs.length };
  });
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

describe("同期中に取り消しの状態が変わったとき", () => {
  it.each(["一覧の要求前", "一覧の応答待ち"])("%s に取り消し、削除完了後に古い一覧が届いても復活・再送しない", async when => {
    if (when === "一覧の要求前") cancel(a);
    const gate = delayListing();
    const syncing = syncOnSignIn();
    await gate.started;
    if (when === "一覧の応答待ち") cancel(a);
    await flushPendingCloudDeletes(deleteCloudEntry);
    expect(pendingCloudDeletes()).toEqual([]);
    expect(remote.has(a.id)).toBe(false);
    gate.resume();
    const result = await syncing;
    expect.soft(storedIds()).toEqual(["b", "c"]);
    expect.soft(result.restoredCount).toBe(1);
    expect.soft(uploaded).not.toContain("a");
    expect([...remote.keys()].sort()).toEqual(["b", "c"]);
    expect((await syncOnSignIn()).restoredCount).toBe(0);
  });

  it("並んだ復元のうち早い一覧から取り込んだ記録を取り消すと、遅い一覧から復活しない", async () => {
    const gate = delayListing();
    const slow = restoreCloudEntries();
    await gate.started;
    expect(await restoreCloudEntries()).toMatchObject({ restoredCount: 1 });
    cancel(c);
    await flushPendingCloudDeletes(deleteCloudEntry);
    gate.resume();
    expect.soft(await slow).toMatchObject({ restoredCount: 0 });
    expect(storedIds()).toEqual(["a", "b"]);
  });

  it("一覧の処理に失敗しても、以後の新しい復元までは止めない", async () => {
    vi.mocked(fetchCareEntriesResult).mockResolvedValueOnce({ status: "failed" });
    expect(await restoreCloudEntries()).toEqual({ status: "failed" });
    expect(storedIds()).toEqual(["a", "b"]);
    expect(await restoreCloudEntries()).toMatchObject({ restoredCount: 1 });
    expect(storedIds()).toEqual(["a", "b", "c"]);
  });

  it("削除の応答が途絶えても、次回の試行で取り消しだけを反映する", async () => {
    const gate = delayListing();
    const restoring = restoreCloudEntries();
    await gate.started;
    cancel(a);
    await expect(flushPendingCloudDeletes(async id => {
      await erase(id);
      throw Error("simulated lost reply");
    })).rejects.toThrow("simulated lost reply");
    gate.resume();
    expect(await restoring).toMatchObject({ restoredCount: 1 });
    expect(storedIds()).toEqual(["b", "c"]);
    expect(pendingCloudDeletes()).toEqual(["a"]);
    await syncOnSignIn();
    expect(pendingCloudDeletes()).toEqual([]);
    expect(removed).toEqual(["a", "a"]);
    expect(uploaded).not.toContain("a");
  });

  it("先の削除を待つ間に元に戻した次の記録を消さない", async () => {
    cancel(a);
    cancel(b);
    const blocked = latch(), release = latch();
    const job = flushPendingCloudDeletes(async id => {
      if (id === "a") { blocked.open(); await release.wait; }
      return erase(id);
    });
    await blocked.wait;
    putBack(b);
    await backupCareLogs([b], { auto: true, partial: true });
    release.open();
    const summary = await job;
    expect.soft(removed).toEqual(["a"]);
    expect.soft(remote.get("b")).toEqual(b);
    expect.soft(summary).toEqual({ skipped: false, deleted: 1, failed: 0 });
    expect(storedIds()).toEqual(["b"]);
    expect(pendingCloudDeletes()).toEqual([]);
  });

  it("元に戻した後に再び取り消した記録は削除する", async () => {
    cancel(a);
    cancel(b);
    await flushPendingCloudDeletes(async id => {
      if (id === "a") { putBack(b); cancel(b); }
      return erase(id);
    });
    expect(removed).toEqual(["a", "b"]);
    expect(pendingCloudDeletes()).toEqual([]);
    expect(storedIds()).toEqual([]);
  });

  it("古い一覧より端末の戻した内容を優先し、別の記録も取り込む", async () => {
    cancel(a);
    const gate = delayListing();
    const task = restoreCloudEntries();
    await gate.started;
    putBack(row("a", "端末で変更した見本"));
    gate.resume();
    expect(await task).toMatchObject({ restoredCount: 1 });
    expect(storedIds()).toEqual(["a", "b", "c"]);
    expect(loadCareState().logs.find(x => x.id === a.id)?.title).toBe("端末で変更した見本");
    expect(pendingCloudDeletes()).toEqual([]);
  });
});
