import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fetchAuthSession, deleteUser } from "@aws-amplify/auth";

// Amplify の初期化と認証モジュールをモックする。
// テスト環境ではブラウザ API も Cognito も利用できないため。
// T45 で lib/amplify は副作用 configure から ensureAmplifyConfigured(動的 import 前提)に変わった。
vi.mock("@/lib/amplify", () => ({
  ensureAmplifyConfigured: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@aws-amplify/auth", () => ({
  fetchAuthSession: vi.fn().mockResolvedValue({ tokens: undefined }),
  getCurrentUser: vi.fn().mockRejectedValue(new Error("not authenticated")),
  deleteUser: vi.fn().mockResolvedValue(undefined),
}));

// SIGNED_IN_FLAG_KEY と揃える(lib/api の軽量フラグの localStorage キー)。
const SIGNED_IN_FLAG_KEY = "carequest-signed-in-v1";

// localStorage の簡易モック。二段判定の第一段(フラグ)を制御するために使う。
function mockLocalStorage(flag: string | null) {
  const store = new Map<string, string>();
  if (flag !== null) {
    store.set(SIGNED_IN_FLAG_KEY, flag);
  }
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    },
  });
  return store;
}

// グローバル fetch をモックする関数
function mockFetch(body: unknown, ok = true) {
  const response = {
    ok,
    json: vi.fn().mockResolvedValue(body),
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
}

function mockReadSession() {
  type Session = Awaited<ReturnType<typeof fetchAuthSession>>;
  vi.mocked(fetchAuthSession).mockResolvedValueOnce({
    tokens: { idToken: { toString: () => "fixture" } },
  } as Session);
}

describe("fetchCareEntries", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    mockReadSession();
    // NEXT_PUBLIC_API_URL を設定して entriesEndpoint が空でないようにする
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://example.com/api");
  });

  it("正常なレスポンスをそのまま返す", async () => {
    const validLogs = [
      {
        id: "log-1",
        taskId: "medicine",
        title: "薬を渡した",
        points: 5,
        completedAt: "2024-03-15T10:00:00",
        date: "2024-03-15",
        energyLevel: "normal",
      },
      {
        id: "log-2",
        taskId: "meal",
        title: "食事を手伝った",
        points: 10,
        completedAt: "2024-03-15T12:00:00",
        date: "2024-03-15",
        energyLevel: "energetic",
      },
    ];
    mockFetch(validLogs);

    const { fetchCareEntries } = await import("@/lib/api");
    const result = await fetchCareEntries();
    expect(result).toHaveLength(2);
    expect(result[0].id).toBe("log-1");
    expect(result[1].id).toBe("log-2");
  });

  it("points が文字列の不正要素を静かに除外する", async () => {
    const mixed = [
      {
        id: "log-ok",
        taskId: "medicine",
        title: "薬を渡した",
        points: 5,
        completedAt: "2024-03-15T10:00:00",
        date: "2024-03-15",
        energyLevel: "normal",
      },
      {
        id: "log-bad-points",
        taskId: "meal",
        title: "食事",
        points: "ten",   // 数値でない → 除外
        completedAt: "2024-03-15T12:00:00",
        date: "2024-03-15",
        energyLevel: "normal",
      },
    ];
    mockFetch(mixed);

    const { fetchCareEntries } = await import("@/lib/api");
    const result = await fetchCareEntries();
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("log-ok");
  });

  it("date 形式が不正な要素を静かに除外する", async () => {
    const mixed = [
      {
        id: "log-ok",
        taskId: "medicine",
        title: "薬を渡した",
        points: 5,
        completedAt: "2024-03-15T10:00:00",
        date: "2024-03-15",
        energyLevel: "normal",
      },
      {
        id: "log-bad-date",
        taskId: "meal",
        title: "食事",
        points: 10,
        completedAt: "2024-03-15T12:00:00",
        date: "2024/03/15",   // スラッシュ区切り → 除外
        energyLevel: "normal",
      },
    ];
    mockFetch(mixed);

    const { fetchCareEntries } = await import("@/lib/api");
    const result = await fetchCareEntries();
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("log-ok");
  });

  it("配列に文字列・null・非オブジェクト要素が混ざっていても除外して健全要素を返す", async () => {
    const mixed = [
      {
        id: "log-ok",
        taskId: "medicine",
        title: "薬を渡した",
        points: 5,
        completedAt: "2024-03-15T10:00:00",
        date: "2024-03-15",
        energyLevel: "normal",
      },
      "not-an-object",   // 文字列 → 除外
      null,              // null → 除外
      42,                // 数値 → 除外
      [],                // 配列 → 除外
    ];
    mockFetch(mixed);

    const { fetchCareEntries } = await import("@/lib/api");
    const result = await fetchCareEntries();
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("log-ok");
  });

  it("レスポンスが配列でない場合は空配列を返す", async () => {
    mockFetch({ items: [] });  // オブジェクト → 空配列

    const { fetchCareEntries } = await import("@/lib/api");
    const result = await fetchCareEntries();
    expect(result).toEqual([]);
  });

  it("レスポンスが null の場合は空配列を返す", async () => {
    mockFetch(null);

    const { fetchCareEntries } = await import("@/lib/api");
    const result = await fetchCareEntries();
    expect(result).toEqual([]);
  });

  it("レスポンスが ok でない場合は空配列を返す", async () => {
    mockFetch([], false);  // ok=false

    const { fetchCareEntries } = await import("@/lib/api");
    const result = await fetchCareEntries();
    expect(result).toEqual([]);
  });

  it("全要素が不正でも空配列を返し例外を出さない", async () => {
    const allInvalid = [
      { id: "bad1", points: "x", date: "2024-03-15" },
      { id: "bad2", points: 5, date: "not-a-date" },
      "string-entry",
    ];
    mockFetch(allInvalid);

    const { fetchCareEntries } = await import("@/lib/api");
    await expect(fetchCareEntries()).resolves.toEqual([]);
  });
});

describe("fetchCareEntriesResult", () => {
  afterEach(() => {
    vi.mocked(fetchAuthSession).mockReset();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://example.invalid/api");
  });

  it("空の配列は読み込み成功", async () => {
    mockReadSession();
    mockFetch([]);
    const { fetchCareEntriesResult } = await import("@/lib/api");
    expect(await fetchCareEntriesResult()).toEqual({ status: "ok", entries: [], partial: false });
  });

  it.each([{ body: null }, { body: { items: [] } }, { body: [null, {}] }])("読める配列でなければ失敗 ($body)", async ({ body }) => {
    mockReadSession();
    mockFetch(body);
    const { fetchCareEntriesResult } = await import("@/lib/api");
    expect(await fetchCareEntriesResult()).toEqual({ status: "failed" });
  });

  it("読める分を残し、一部未完了と伝える", async () => {
    mockReadSession();
    mockFetch([{ id: "example", date: "2030-01-02", points: 1 }, null]);
    const { fetchCareEntriesResult } = await import("@/lib/api");
    expect(await fetchCareEntriesResult()).toMatchObject({
      status: "ok", entries: [{ id: "example" }], partial: true,
    });
  });

  it.each([401, 403, 503])("HTTP %i は空の配列にしない", async status => {
    mockReadSession();
    const json = vi.fn();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status, json }));
    const { fetchCareEntriesResult } = await import("@/lib/api");
    expect(await fetchCareEntriesResult()).toEqual({
      status: status === 503 ? "failed" : "auth-unconfirmed",
    });
    expect(json).not.toHaveBeenCalled();
  });

  it("通信エラーと壊れたJSONを空扱いしない", async () => {
    mockReadSession();
    mockReadSession();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockRejectedValue(new Error("invalid")) }));
    const { fetchCareEntriesResult } = await import("@/lib/api");
    expect(await fetchCareEntriesResult()).toEqual({ status: "failed" });
    expect(await fetchCareEntriesResult()).toEqual({ status: "failed" });
  });

  it("認証を確かめられないときは送信しない", async () => {
    vi.mocked(fetchAuthSession).mockRejectedValueOnce(new Error("offline"));
    vi.stubGlobal("fetch", vi.fn());
    const { fetchCareEntriesResult } = await import("@/lib/api");
    expect(await fetchCareEntriesResult()).toEqual({ status: "auth-unconfirmed" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("取得先がないときも成功の0件にしない", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "");
    vi.stubGlobal("fetch", vi.fn());
    const { fetchCareEntriesResult } = await import("@/lib/api");
    expect(await fetchCareEntriesResult()).toEqual({ status: "failed" });
    expect(fetch).not.toHaveBeenCalled();
  });
});

// isSignedIn のテスト(T45: 二段判定)
// 第一段: 軽量フラグ(localStorage)。第二段: amplify 動的 import + fetchAuthSession。
describe("isSignedIn", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("フラグが無ければ amplify を一切読み込まず即 false を返す", async () => {
    mockLocalStorage(null); // フラグなし
    const amplify = await import("@/lib/amplify");

    const { isSignedIn } = await import("@/lib/api");
    await expect(isSignedIn()).resolves.toBe(false);

    // 第一段で確定 → amplify も fetchAuthSession も呼ばれていないこと
    expect(vi.mocked(amplify.ensureAmplifyConfigured)).not.toHaveBeenCalled();
    expect(vi.mocked(fetchAuthSession)).not.toHaveBeenCalled();
  });

  it("フラグがあり有効なトークンがある場合は true を返す", async () => {
    mockLocalStorage("1"); // フラグあり → 第二段へ
    // idToken が存在するセッションを返す
    vi.mocked(fetchAuthSession).mockResolvedValueOnce({
      tokens: {
        idToken: { toString: () => "valid-token" } as unknown as NonNullable<Awaited<ReturnType<typeof fetchAuthSession>>["tokens"]>["idToken"],
        accessToken: undefined as unknown as NonNullable<Awaited<ReturnType<typeof fetchAuthSession>>["tokens"]>["accessToken"],
      },
      credentials: undefined,
      identityId: undefined,
      userSub: undefined,
    });

    const { isSignedIn } = await import("@/lib/api");
    await expect(isSignedIn()).resolves.toBe(true);
    expect(vi.mocked(fetchAuthSession)).toHaveBeenCalled();
  });

  it("フラグはあるがトークンが undefined の場合は false を返し、フラグを掃除する", async () => {
    const store = mockLocalStorage("1");
    vi.mocked(fetchAuthSession).mockResolvedValueOnce({
      tokens: undefined,
      credentials: undefined,
      identityId: undefined,
      userSub: undefined,
    });

    const { isSignedIn } = await import("@/lib/api");
    await expect(isSignedIn()).resolves.toBe(false);
    // 不整合フラグが掃除されていること
    expect(store.has(SIGNED_IN_FLAG_KEY)).toBe(false);
  });

  it("フラグはあるが idToken が存在しない場合は false を返す", async () => {
    mockLocalStorage("1");
    vi.mocked(fetchAuthSession).mockResolvedValueOnce({
      tokens: {
        idToken: undefined,
        accessToken: undefined as unknown as NonNullable<Awaited<ReturnType<typeof fetchAuthSession>>["tokens"]>["accessToken"],
      },
      credentials: undefined,
      identityId: undefined,
      userSub: undefined,
    });

    const { isSignedIn } = await import("@/lib/api");
    await expect(isSignedIn()).resolves.toBe(false);
  });

  // 2026-09-14 /hci-check「直した後」#1: 電波が弱いだけで「ログインが切れた」にしない。
  // Amplify は通信エラーではトークンを残したまま例外を投げる。ここでフラグを消すと、
  // 画面は未ログインになり、ログインし直しても「すでにログイン中」で拒否される。
  it("通信エラーで確かめられなければ false だが、フラグは残し「切れた」印も付けない", async () => {
    const store = mockLocalStorage("1");
    vi.mocked(fetchAuthSession).mockRejectedValueOnce(Object.assign(new Error("Network error"), { name: "NetworkError" }));

    const api = await import("@/lib/api");
    const state = await import("@/lib/cloudState");
    await expect(api.isSignedIn()).resolves.toBe(false);
    expect(store.get(SIGNED_IN_FLAG_KEY)).toBe("1");
    expect(state.hasSessionLost()).toBe(false);
  });

  it("通信エラーは checkSignIn で unreachable と返す", async () => {
    mockLocalStorage("1");
    vi.mocked(fetchAuthSession).mockRejectedValueOnce(Object.assign(new Error("Network error"), { name: "NetworkError" }));

    const { checkSignIn } = await import("@/lib/api");
    await expect(checkSignIn()).resolves.toBe("unreachable");
  });

  it("認証の失敗(トークン取り消しなど)ならフラグを掃除し、「切れた」印を付ける", async () => {
    const store = mockLocalStorage("1");
    vi.mocked(fetchAuthSession).mockRejectedValueOnce(Object.assign(new Error("revoked"), { name: "TokenRevokedException" }));

    const api = await import("@/lib/api");
    const state = await import("@/lib/cloudState");
    await expect(api.checkSignIn()).resolves.toBe("signed-out");
    expect(store.has(SIGNED_IN_FLAG_KEY)).toBe(false);
    expect(state.hasSessionLost()).toBe(true);
  });
});

describe("classifyAuthError", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("ログインしていない・認証が無効なら signed-out", async () => {
    const { classifyAuthError } = await import("@/lib/api");
    for (const name of ["UserUnAuthenticatedException", "NotAuthorizedException", "RefreshTokenReuseException"]) {
      expect(classifyAuthError(Object.assign(new Error(name), { name }))).toBe("signed-out");
    }
  });

  it("すでにログイン中なら already-signed-in", async () => {
    const { classifyAuthError } = await import("@/lib/api");
    expect(
      classifyAuthError(Object.assign(new Error("x"), { name: "UserAlreadyAuthenticatedException" })),
    ).toBe("already-signed-in");
  });

  it("通信エラーや名前の無い例外は unreachable(ログアウト扱いにしない)", async () => {
    const { classifyAuthError } = await import("@/lib/api");
    expect(classifyAuthError(Object.assign(new Error("x"), { name: "NetworkError" }))).toBe("unreachable");
    expect(classifyAuthError(new Error("Failed to fetch"))).toBe("unreachable");
    expect(classifyAuthError("oops")).toBe("unreachable");
  });
});

describe("backupCareLogs と通信できないとき", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("ログインを確かめられなければ、未ログインと区別して unreachable を理由に返す", async () => {
    mockLocalStorage("1");
    vi.mocked(fetchAuthSession).mockRejectedValueOnce(Object.assign(new Error("Network error"), { name: "NetworkError" }));

    const { backupCareLogs } = await import("@/lib/api");
    const log = {
      id: "a",
      taskId: "medicine",
      title: "薬を渡した",
      points: 5,
      completedAt: "2026-09-14T10:00:00",
      date: "2026-09-14",
      energyLevel: "normal" as const,
    };
    await expect(backupCareLogs([log], { auto: true })).resolves.toEqual({ skipped: true, reason: "unreachable" });
  });
});

// syncCareLog のテスト(T45: 未サインインフラグなしなら amplify を読まずスキップ)
describe("syncCareLog", () => {
  const sampleLog = {
    id: "log-1",
    taskId: "medicine",
    title: "薬を渡した",
    points: 5,
    completedAt: "2024-03-15T10:00:00",
    date: "2024-03-15",
    energyLevel: "normal" as const,
  };

  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://example.com/api");
  });

  it("フラグが無ければ amplify を読まずに { skipped: true } を返す", async () => {
    mockLocalStorage(null); // 未サインイン
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const amplify = await import("@/lib/amplify");

    const { syncCareLog } = await import("@/lib/api");
    await expect(syncCareLog(sampleLog)).resolves.toEqual({ skipped: true });

    // 認証 SDK も同期 fetch も呼ばれない
    expect(vi.mocked(amplify.ensureAmplifyConfigured)).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("フラグがあり有効セッションなら同期を実行し成功を返す", async () => {
    // isSignedIn(第二段)と getAuthHeaders 用にトークンを返す
    mockLocalStorage("1");
    vi.mocked(fetchAuthSession).mockResolvedValue({
      tokens: {
        idToken: { toString: () => "valid-token" } as unknown as NonNullable<Awaited<ReturnType<typeof fetchAuthSession>>["tokens"]>["idToken"],
        accessToken: undefined as unknown as NonNullable<Awaited<ReturnType<typeof fetchAuthSession>>["tokens"]>["accessToken"],
      },
      credentials: undefined,
      identityId: undefined,
      userSub: undefined,
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }));

    const { syncCareLog } = await import("@/lib/api");
    await expect(syncCareLog(sampleLog)).resolves.toEqual({ skipped: false, ok: true });
  });
});

// deleteCloudEntries / deleteAccount のテスト(US-503)
describe("deleteCloudEntries / deleteAccount", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://example.com/api");
  });

  function signedInSession() {
    return {
      tokens: {
        idToken: { toString: () => "valid-token" } as unknown as NonNullable<Awaited<ReturnType<typeof fetchAuthSession>>["tokens"]>["idToken"],
        accessToken: undefined as unknown as NonNullable<Awaited<ReturnType<typeof fetchAuthSession>>["tokens"]>["accessToken"],
      },
      credentials: undefined,
      identityId: undefined,
      userSub: undefined,
    };
  }

  it("未サインインなら DELETE せず { ok: false }", async () => {
    mockLocalStorage(null);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { deleteCloudEntries } = await import("@/lib/api");
    await expect(deleteCloudEntries()).resolves.toEqual({ ok: false });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("サインイン済みで削除成功 → { ok: true, deleted } を DELETE メソッドで呼ぶ", async () => {
    mockLocalStorage("1");
    vi.mocked(fetchAuthSession).mockResolvedValue(signedInSession());
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({ ok: true, deleted: 3 }) }));
    const { deleteCloudEntries } = await import("@/lib/api");
    const result = await deleteCloudEntries();
    expect(result).toEqual({ ok: true, deleted: 3 });
    const init = vi.mocked(fetch).mock.calls[0][1] as RequestInit;
    expect(init.method).toBe("DELETE");
  });

  it("レスポンスが ok でなければ { ok: false }", async () => {
    mockLocalStorage("1");
    vi.mocked(fetchAuthSession).mockResolvedValue(signedInSession());
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, json: vi.fn().mockResolvedValue({}) }));
    const { deleteCloudEntries } = await import("@/lib/api");
    await expect(deleteCloudEntries()).resolves.toEqual({ ok: false });
  });

  it("deleteAccount: データ削除が失敗したら deleteUser を呼ばず { ok: false }(孤児 PII を残さない)", async () => {
    mockLocalStorage("1");
    vi.mocked(fetchAuthSession).mockResolvedValue(signedInSession());
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, json: vi.fn().mockResolvedValue({}) }));
    const { deleteAccount } = await import("@/lib/api");
    await expect(deleteAccount()).resolves.toEqual({ ok: false });
    expect(vi.mocked(deleteUser)).not.toHaveBeenCalled();
  });

  it("deleteAccount: データ削除成功 → deleteUser 実行・軽量フラグ解除 → { ok: true }", async () => {
    const store = mockLocalStorage("1");
    vi.mocked(fetchAuthSession).mockResolvedValue(signedInSession());
    vi.mocked(deleteUser).mockResolvedValue(undefined);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({ ok: true, deleted: 1 }) }));
    const { deleteAccount } = await import("@/lib/api");
    await expect(deleteAccount()).resolves.toEqual({ ok: true });
    expect(vi.mocked(deleteUser)).toHaveBeenCalled();
    expect(store.has(SIGNED_IN_FLAG_KEY)).toBe(false);
  });
});

// deleteCloudEntry: 取り消した1件だけをクラウドから消す(2026-09-14 /hci-check 候補 #3)
describe("deleteCloudEntry", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://example.com/api");
  });

  function signedInSession() {
    return {
      tokens: {
        idToken: { toString: () => "valid-token" } as unknown as NonNullable<Awaited<ReturnType<typeof fetchAuthSession>>["tokens"]>["idToken"],
        accessToken: undefined as unknown as NonNullable<Awaited<ReturnType<typeof fetchAuthSession>>["tokens"]>["accessToken"],
      },
      credentials: undefined,
      identityId: undefined,
      userSub: undefined,
    };
  }

  it("未サインインなら通信せず { skipped: true }", async () => {
    mockLocalStorage(null);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { deleteCloudEntry } = await import("@/lib/api");
    await expect(deleteCloudEntry("log-1")).resolves.toEqual({ skipped: true });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("サインイン済みなら /entries/<id> へ DELETE し、成功を返す", async () => {
    mockLocalStorage("1");
    vi.mocked(fetchAuthSession).mockResolvedValue(signedInSession());
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({ ok: true }) }));
    const { deleteCloudEntry } = await import("@/lib/api");
    await expect(deleteCloudEntry("medicine-1726")).resolves.toEqual({ skipped: false, ok: true });
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe("https://example.com/api/entries/medicine-1726");
    expect((init as RequestInit).method).toBe("DELETE");
  });

  it("id に / などが含まれてもパスを壊さない(エンコードする)", async () => {
    mockLocalStorage("1");
    vi.mocked(fetchAuthSession).mockResolvedValue(signedInSession());
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({}) }));
    const { deleteCloudEntry } = await import("@/lib/api");
    await deleteCloudEntry("a/b c");
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe("https://example.com/api/entries/a%2Fb%20c");
  });

  it("レスポンスが ok でない・通信が失敗したら { skipped: false, ok: false }", async () => {
    mockLocalStorage("1");
    vi.mocked(fetchAuthSession).mockResolvedValue(signedInSession());
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, json: vi.fn().mockResolvedValue({}) }));
    let mod = await import("@/lib/api");
    await expect(mod.deleteCloudEntry("log-1")).resolves.toEqual({ skipped: false, ok: false });

    vi.resetModules();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    mod = await import("@/lib/api");
    await expect(mod.deleteCloudEntry("log-1")).resolves.toEqual({ skipped: false, ok: false });
  });
});

// 2026-09-14 /hci-check「クラウド控え」: 持ち主(#1)・最後に控えた日時(#3)・削除後の停止(#4)・ログイン切れ(#6)。
describe("クラウド控えの守り", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://example.com/api");
  });

  function signedInSession() {
    return {
      tokens: {
        idToken: { toString: () => "valid-token" } as unknown as NonNullable<Awaited<ReturnType<typeof fetchAuthSession>>["tokens"]>["idToken"],
        accessToken: undefined as unknown as NonNullable<Awaited<ReturnType<typeof fetchAuthSession>>["tokens"]>["accessToken"],
      },
      credentials: undefined,
      identityId: undefined,
      userSub: undefined,
    };
  }

  const log = {
    id: "medicine-1",
    taskId: "medicine",
    title: "薬を渡した",
    points: 5,
    completedAt: "2026-09-14T01:00:00.000Z",
    date: "2026-09-14",
    energyLevel: "normal" as const,
  };

  async function asUser(username: string | null) {
    const auth = await import("@aws-amplify/auth");
    vi.mocked(auth.fetchAuthSession).mockResolvedValue(signedInSession());
    if (username) {
      vi.mocked(auth.getCurrentUser).mockResolvedValue({ username, userId: username } as Awaited<ReturnType<typeof auth.getCurrentUser>>);
    } else {
      vi.mocked(auth.getCurrentUser).mockRejectedValue(new Error("unknown"));
    }
  }

  it("自動バックアップは、止めている間は送らない(#4)", async () => {
    mockLocalStorage("1");
    await asUser("alice");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { pauseAutoBackup } = await import("@/lib/cloudState");
    pauseAutoBackup();
    const { backupCareLogs } = await import("@/lib/api");
    await expect(backupCareLogs([log], { auto: true })).resolves.toEqual({ skipped: true, reason: "paused" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("別のアカウントの記録がある端末では送らない(#1)", async () => {
    mockLocalStorage("1");
    await asUser("bob");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { adoptDeviceOwner } = await import("@/lib/cloudState");
    await adoptDeviceOwner("alice");
    const { backupCareLogs } = await import("@/lib/api");
    await expect(backupCareLogs([log])).resolves.toEqual({ skipped: true, reason: "other-account" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("誰のログインか確かめられなければ送らず、失敗として返す(#1)", async () => {
    mockLocalStorage("1");
    await asUser(null);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { backupCareLogs } = await import("@/lib/api");
    await expect(backupCareLogs([log])).resolves.toEqual({ skipped: false, total: 1, succeeded: 0, failed: 1 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("全件控えられたら、最後に控えた日時を残す。失敗したら残さない(#3)", async () => {
    mockLocalStorage("1");
    await asUser("alice");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, json: vi.fn() }));
    const api = await import("@/lib/api");
    const state = await import("@/lib/cloudState");
    await api.backupCareLogs([log]);
    expect(state.getLastCloudBackupAt()).toBeNull();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: vi.fn() }));
    await api.backupCareLogs([log]);
    expect(state.getLastCloudBackupAt()).not.toBeNull();
  });

  it("クラウドの記録を削除できたら、自動で控えるのを止め、最後の日時を消す(#4)", async () => {
    mockLocalStorage("1");
    await asUser("alice");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({ ok: true, deleted: 3 }) }));
    const state = await import("@/lib/cloudState");
    state.setLastCloudBackupAt("2026-09-14T01:00:00.000Z");
    const { deleteCloudEntries } = await import("@/lib/api");
    await deleteCloudEntries();
    expect(state.isAutoBackupPaused()).toBe(true);
    expect(state.getLastCloudBackupAt()).toBeNull();
  });

  it("別のアカウントの記録がある端末では、1件の削除もしない(#1)", async () => {
    mockLocalStorage("1");
    await asUser("bob");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { adoptDeviceOwner } = await import("@/lib/cloudState");
    await adoptDeviceOwner("alice");
    const { deleteCloudEntry } = await import("@/lib/api");
    await expect(deleteCloudEntry("medicine-1")).resolves.toEqual({ skipped: true });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("ログインが切れていたら印を付け、ログインし直したら外す(#6)", async () => {
    mockLocalStorage("1");
    const auth = await import("@aws-amplify/auth");
    vi.mocked(auth.fetchAuthSession).mockResolvedValue({ tokens: undefined } as Awaited<ReturnType<typeof auth.fetchAuthSession>>);
    const api = await import("@/lib/api");
    const state = await import("@/lib/cloudState");
    await expect(api.isSignedIn()).resolves.toBe(false);
    expect(state.hasSessionLost()).toBe(true);
    api.setSignedInFlag(true);
    expect(state.hasSessionLost()).toBe(false);
  });

  it("フラグが無い(ログインしていない)ときは、切れた印を付けない(#6)", async () => {
    mockLocalStorage(null);
    const api = await import("@/lib/api");
    const state = await import("@/lib/cloudState");
    await api.isSignedIn();
    expect(state.hasSessionLost()).toBe(false);
  });
});
