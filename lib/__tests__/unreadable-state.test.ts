import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const key = "carequest-state-v1";
const valid = JSON.stringify({ version: 6, logs: [], note: "keep this example", onboardingShown: true });

describe("読めなかった元の記録を空の状態で上書きしない", () => {
  let raw: string | null;
  const getItem = vi.fn((name: string) => name === key ? raw : null);
  const setItem = vi.fn((name: string, value: string) => { if (name === key) raw = value; });

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubGlobal("window", { localStorage: { getItem, setItem } });
    raw = valid;
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(["{broken", "null", "[]", "", '{"version":99,"logs":[]}', '{"logs":"unreadable"}'])(
    "読み込めない状態のときは書き換えない (%s)", async (input) => {
      const { loadCareState, saveCareState } = await import("@/lib/storage");
      raw = input;
      const next = { ...loadCareState(), onboardingShown: true };
      expect(saveCareState(next)).toBe(false);
      expect(raw).toBe(input);
      expect(setItem).not.toHaveBeenCalled();
    }
  );

  it("最初の読み取りだけ失敗しても、直後に空の値を保存しない", async () => {
    const { loadCareState, saveCareState } = await import("@/lib/storage");
    getItem.mockImplementationOnce(() => { throw new Error("temporary"); });
    const fallback = loadCareState();
    expect(saveCareState({ ...fallback, onboardingShown: true })).toBe(false);
    expect(raw).toBe(valid);
    expect(setItem).not.toHaveBeenCalled();
  });

  it("表示後に元のデータが読めなくなった場合も保護する", async () => {
    const { loadCareState, saveCareState } = await import("@/lib/storage");
    const state = loadCareState();
    raw = "{unreadable";
    expect(saveCareState(state)).toBe(false);
    expect(raw).toBe("{unreadable");
    expect(setItem).not.toHaveBeenCalled();
  });

  it("新規の端末では通常どおり保存できる", async () => {
    const { loadCareState, saveCareState } = await import("@/lib/storage");
    raw = null;
    expect(saveCareState({ ...loadCareState(), note: "example" })).toBe(true);
    expect(loadCareState().note).toBe("example");
  });

  it("再読み込み後に読み取れたら元の記録を保って保存できる", async () => {
    const before = await import("@/lib/storage");
    getItem.mockImplementationOnce(() => { throw new Error("temporary"); });
    before.loadCareState();
    vi.resetModules();
    const after = await import("@/lib/storage");
    const state = after.loadCareState();
    expect(state.note).toBe("keep this example");
    expect(after.saveCareState(state)).toBe(true);
    expect(after.loadCareState().note).toBe(state.note);
  });
});
