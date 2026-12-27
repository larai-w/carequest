import { afterEach, expect, it, vi } from "vitest";
import { changeLogs, watchCareState } from "@/lib/logChanges";
import { CARE_STATE_KEY } from "@/lib/storage";

afterEach(() => { vi.unstubAllGlobals(); });

it("waits for the shared lock before reading a record and never replays it", async () => {
  let release: () => void = () => {};
  const ready = new Promise<void>(resolve => { release = resolve; });
  const request = vi.fn(async (_name: string, run: () => void) => { await ready; run(); });
  vi.stubGlobal("navigator", { locks: { request } });
  let value = "before";
  const save = vi.fn(() => value);
  const failed = vi.fn();
  const done = changeLogs(save, failed);
  expect(save).not.toHaveBeenCalled();
  value = "after";
  release();
  await done;
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveReturnedWith("after");
  expect(failed).not.toHaveBeenCalled();
});

it("runs once on browsers without Web Locks", async () => {
  vi.stubGlobal("navigator", {});
  const save = vi.fn();
  const failed = vi.fn();
  await changeLogs(save, failed);
  expect(save).toHaveBeenCalledTimes(1);
  expect(failed).not.toHaveBeenCalled();
});

it("does not write without a lock when a request is denied", async () => {
  vi.stubGlobal("navigator", { locks: { request: async () => { throw Error("denied"); } } });
  const save = vi.fn();
  const failed = vi.fn();
  await changeLogs(save, failed);
  expect(save).not.toHaveBeenCalled();
  expect(failed).toHaveBeenCalledTimes(1);
});

it("never retries a task that already started", async () => {
  vi.stubGlobal("navigator", { locks: { request: async (_key: string, run: () => void) => run() } });
  const save = vi.fn(() => { throw Error("interrupted"); });
  const failed = vi.fn();
  await expect(changeLogs(save, failed)).rejects.toThrow("interrupted");
  expect(save).toHaveBeenCalledTimes(1);
  expect(failed).not.toHaveBeenCalled();
});

it("only refreshes the local record, handles reset, and stops on unmount", () => {
  const view = Object.assign(new EventTarget(), { localStorage: {} });
  vi.stubGlobal("window", view);
  const refresh = vi.fn();
  const stop = watchCareState(refresh);
  function write(key: string | null, newValue: string | null, storageArea = view.localStorage) {
    view.dispatchEvent(Object.assign(new Event("storage"), { key, newValue, storageArea }));
  }
  write("another", "ok");
  write(CARE_STATE_KEY, "ok", {});
  write(CARE_STATE_KEY, "ok");
  write(CARE_STATE_KEY, null);
  write(null, null);
  stop();
  write(CARE_STATE_KEY, "after");
  expect(refresh.mock.calls).toEqual([[false], [true], [true]]);
});

it("changes day at each local midnight and removes the pending timer on unmount", () => {
  vi.useFakeTimers();
  try {
    const view = new EventTarget();
    vi.stubGlobal("window", view);
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 59));
    const changed = vi.fn();
    const stop = watchCareState(changed);
    vi.advanceTimersByTime(999);
    expect(changed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(changed.mock.calls).toEqual([[false, true]]);
    view.dispatchEvent(new Event("focus"));
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersToNextTimer();
    expect(changed).toHaveBeenCalledTimes(2);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("catches up once per date after sleep or page restoration and stops listening", () => {
  vi.useFakeTimers();
  try {
    const view = new EventTarget();
    const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("window", view);
    vi.stubGlobal("document", doc);
    vi.setSystemTime(new Date(2026, 11, 31, 14));
    const changed = vi.fn();
    const stop = watchCareState(changed);
    const resume = () => {
      view.dispatchEvent(new Event("pageshow"));
      view.dispatchEvent(new Event("focus"));
      doc.dispatchEvent(new Event("visibilitychange"));
    };
    resume();
    expect(changed).not.toHaveBeenCalled();
    vi.setSystemTime(new Date(2027, 0, 2, 9));
    resume();
    expect(changed).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date(2027, 0, 3, 10));
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(changed).toHaveBeenCalledTimes(2);
    stop();
    vi.setSystemTime(new Date(2027, 0, 4, 10));
    resume();
    expect(changed).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
