import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as queue from "@/lib/cloudDeletes";
import { createInitialState, loadCareState, saveCareState } from "@/lib/storage";
import { removeLog } from "@/lib/logs";
import { restoreCloudEntries } from "@/lib/sync";
import { fetchCareEntriesResult } from "@/lib/api";
import type { CareLog } from "@/lib/types";

vi.mock("@/lib/api", () => ({ fetchCareEntriesResult: vi.fn() }));
const stateKey = "carequest-state-v1";
const queueKey = "carequest-pending-cloud-deletes-v1";
const log: CareLog = {
  id: "first", title: "見本", taskId: "example", points: 1, energyLevel: "normal",
  date: "2035-01-01", completedAt: "2035-01-01T10:00:00",
};
const other = { ...log, id: "other" };
const data = new Map<string, string>();
const remove = vi.fn(() => {
  const state = loadCareState();
  return saveCareState({ ...state, logs: removeLog(state.logs, log.id) });
});
const erase = vi.fn(async () => ({ skipped: false, ok: true } as const));

// 試験だけを適用した時は、既存画面と同じ「本体保存 → 削除待ち」の順を再現する。
function undo(save: () => boolean = remove) {
  const { markDeletedForCloud } = queue;
  if ("saveWithPendingDeletion" in queue) return queue.saveWithPendingDeletion(log.id, save);
  if (!save()) return false;
  markDeletedForCloud(log.id);
  return true;
}

beforeEach(() => {
  vi.resetAllMocks();
  data.clear();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); },
      removeItem: (key: string) => { data.delete(key); },
    },
  });
  vi.stubGlobal("fetch", vi.fn(() => { throw Error("offline"); }));
  vi.mocked(fetchCareEntriesResult).mockResolvedValue({ status: "ok", entries: [log], partial: false });
  expect(saveCareState({ ...createInitialState(), logs: [log, other] })).toBe(true);
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it.each(["quota", "ignored", "unreadable", "invalid", "readback"])(
  "削除待ちを確認できなければ記録を消さない %s", async problem => {
    if (problem === "invalid") data.set(queueKey, "{broken");
    const before = new Map(data);
    const storage = window.localStorage;
    const { getItem, setItem } = storage;
    let written = false;
    storage.getItem = key => {
      if (key === queueKey && (problem === "unreadable" || (problem === "readback" && written))) {
        throw Error("unavailable");
      }
      return getItem(key);
    };
    storage.setItem = (key, value) => {
      if (key === queueKey) {
        if (problem === "quota") throw Error("quota");
        if (problem === "ignored") return;
        written = true;
      }
      setItem(key, value);
    };
    expect.soft(undo()).toBe(false);
    expect.soft(remove).not.toHaveBeenCalled();
    expect.soft(data.get(stateKey)).toBe(before.get(stateKey));
    storage.getItem = getItem;
    storage.setItem = setItem;
    await queue.flushPendingCloudDeletes(erase);
    expect.soft(erase).not.toHaveBeenCalled();
    expect.soft(data).toEqual(before);
    if (problem !== "invalid") {
      expect(await restoreCloudEntries()).toMatchObject({ status: "ok", restoredCount: 0 });
    }
  },
);

it("本体の保存に先立ち以前の削除待ちと新しいIDが両方残っている", () => {
  queue.markDeletedForCloud("previous");
  let during: string[] = [];
  expect(undo(() => {
    during = queue.pendingCloudDeletes();
    return remove();
  })).toBe(true);
  expect(during).toEqual(["previous", log.id]);
  expect(loadCareState().logs).toEqual([other]);
});

it("本体を保存できなければ今回のIDだけ取り除く", () => {
  queue.markDeletedForCloud("previous");
  expect(undo(() => {
    queue.markDeletedForCloud("later");
    return false;
  })).toBe(false);
  expect(queue.pendingCloudDeletes()).toEqual(["previous", "later"]);
  expect(loadCareState().logs).toEqual([log, other]);
});

it("本体保存で例外が出ても既存の削除待ちは解除しない", () => {
  queue.markDeletedForCloud(log.id);
  expect(undo(() => { throw Error("failed"); })).toBe(false);
  expect(queue.pendingCloudDeletes()).toEqual([log.id]);
});

it("本体保存と控えの解除に続けて失敗しても再試行時に削除しない", async () => {
  const { setItem, removeItem } = window.localStorage;
  window.localStorage.setItem = (key, value) => {
    if (key === stateKey) throw Error("quota");
    setItem(key, value);
  };
  window.localStorage.removeItem = () => { throw Error("unavailable"); };
  expect(undo()).toBe(false);
  expect(queue.pendingCloudDeletes()).toEqual([log.id]);
  window.localStorage.setItem = setItem;
  window.localStorage.removeItem = removeItem;
  await queue.flushPendingCloudDeletes(erase);
  expect(erase).not.toHaveBeenCalled();
  expect(queue.pendingCloudDeletes()).toEqual([]);
  expect(loadCareState().logs).toEqual([log, other]);
});

it("直前に消えた記録へ新たな削除待ちを作らない", () => {
  expect(remove()).toBe(true);
  const save = vi.fn(() => true);
  expect(undo(save)).toBe(false);
  expect(save).not.toHaveBeenCalled();
  expect(queue.pendingCloudDeletes()).toEqual([]);
});

it("正常時は削除が終わっても先に要求した古い一覧から復活しない", async () => {
  const guard = queue.trackDeletesDuringRestore();
  try {
    expect(undo()).toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
    await queue.flushPendingCloudDeletes(erase);
    expect(erase).toHaveBeenCalledWith(log.id);
    expect(queue.pendingCloudDeletes()).toEqual([]);
    expect(guard?.filter([log, other])).toEqual([other]);
  } finally {
    guard?.finish();
  }
});
