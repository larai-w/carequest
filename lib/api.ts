import type { CareLog } from "@/lib/types";
import { sanitizeLog } from "@/lib/storage";
import { chunk } from "@/lib/backup";
import {
  adoptDeviceOwner,
  checkDeviceOwner,
  clearCloudState,
  clearLastCloudBackupAt,
  clearSessionLost,
  isAutoBackupPaused,
  markSessionLost,
  pauseAutoBackup,
  setLastCloudBackupAt,
} from "@/lib/cloudState";

const apiBase = process.env.NEXT_PUBLIC_API_URL?.replace(/\/$/, "");
const entriesEndpoint = apiBase ? `${apiBase}/entries` : "";
const presenceEndpoint = apiBase ? `${apiBase}/presence` : "";

// 「サインイン済みかもしれない」ことを示す軽量フラグの localStorage キー。
// このフラグは amplify を読み込まずに未サインインを即断するための一次判定に使う。
// サインイン成功時に立て、サインアウト時・実セッション不整合時に除去する。
export const SIGNED_IN_FLAG_KEY = "carequest-signed-in-v1";

/**
 * 軽量サインインフラグを立てる/下ろす(AuthPanel から呼ぶ)。
 * localStorage が使えない環境では静かに無視する(認証は安全側に倒れる)。
 */
export function setSignedInFlag(value: boolean): void {
  try {
    if (value) {
      window.localStorage.setItem(SIGNED_IN_FLAG_KEY, "1");
      clearSessionLost();
    } else {
      window.localStorage.removeItem(SIGNED_IN_FLAG_KEY);
    }
  } catch {
    // localStorage 不可(プライベートモード等)。フラグを残せなくても安全側=未サインイン。
  }
}

/**
 * 軽量フラグの有無を返す(amplify を読み込まない一次判定)。
 * フラグがなければ「確実に未サインイン」とみなせる。
 */
function hasSignedInFlag(): boolean {
  try {
    return window.localStorage.getItem(SIGNED_IN_FLAG_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * サインイン状態を判定するヘルパー(二段判定)。
 *
 * 第一段: 軽量フラグを見る。フラグがなければ amplify を一切読み込まず即 false。
 *   → 認証しない大多数のユーザーは認証 SDK をダウンロードしない(T45 の要)。
 * 第二段: フラグがある場合のみ amplify を動的 import し、実セッションを確認する。
 *   fetchAuthSession でトークンを取得できた場合のみ true。
 *
 * フラグは立っているが実セッションが無い/例外(セッション切れ・オフライン・
 * 設定なし)の場合は false を返し、同時に矛盾したフラグを除去して安全側=未サインインへ倒す。
 */
export async function isSignedIn(): Promise<boolean> {
  return (await checkSignIn()) === "signed-in";
}

export type SignInCheck = "signed-in" | "signed-out" | "unreachable";

// Amplify(TokenOrchestrator.isAuthenticationError)がトークンを無効とみなすエラーと、
// トークンが無いときの UserUnAuthenticatedException。これ以外はログアウト扱いにしない。
const AUTH_FAILURE_NAMES = [
  "UserUnAuthenticatedException",
  "NotAuthorizedException",
  "TokenRevokedException",
  "UserNotFoundException",
  "PasswordResetRequiredException",
  "UserNotConfirmedException",
  "RefreshTokenReuseException",
];

/**
 * 認証 SDK の例外を、画面の扱いに合わせて分ける(2026-09-14 /hci-check「直した後」#1)。
 * - signed-out: ログインしていない・認証が無効(ログインし直しが要る)
 * - already-signed-in: ログインしようとしたが、すでにログイン中
 * - unreachable: 通信エラーなど。ログインしているかどうか分からない
 */
export function classifyAuthError(error: unknown): "signed-out" | "already-signed-in" | "unreachable" {
  const name = typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined;
  if (typeof name !== "string") {
    return "unreachable";
  }
  if (name === "UserAlreadyAuthenticatedException") {
    return "already-signed-in";
  }
  return AUTH_FAILURE_NAMES.some((authName) => name.startsWith(authName)) ? "signed-out" : "unreachable";
}

/**
 * isSignedIn の三値版。通信できないときに「ログインが切れた」と決めつけない。
 * Amplify は通信エラーではトークンを残すので、ここでフラグを消すと、画面は未ログインになり、
 * ログインし直しても「すでにログイン中」で拒否される(2026-09-14 /hci-check「直した後」#1)。
 */
export async function checkSignIn(): Promise<SignInCheck> {
  // 第一段: フラグなし → amplify を読まずに未サインイン確定
  if (!hasSignedInFlag()) {
    return "signed-out";
  }

  // 第二段: フラグあり → amplify を読み込んで実セッションを検証
  try {
    const { ensureAmplifyConfigured } = await import("@/lib/amplify");
    await ensureAmplifyConfigured();
    const { fetchAuthSession } = await import("@aws-amplify/auth");
    const session = await fetchAuthSession({ forceRefresh: false });
    if (session.tokens?.idToken) {
      return "signed-in";
    }
    // フラグはあるが実セッションが無い → 不整合。安全側に倒し、フラグも掃除する。
    // 自動バックアップが黙って止まらないよう、切れた印を残す(2026-09-14 /hci-check クラウド控え #6)。
    setSignedInFlag(false);
    markSessionLost();
    return "signed-out";
  } catch (error) {
    if (classifyAuthError(error) === "signed-out") {
      setSignedInFlag(false);
      markSessionLost();
      return "signed-out";
    }
    // 通信エラーなど。フラグは残し、次の機会にまた確かめる。
    return "unreachable";
  }
}

async function getCurrentUserId(): Promise<string> {
  try {
    const { ensureAmplifyConfigured } = await import("@/lib/amplify");
    await ensureAmplifyConfigured();
    const { getCurrentUser } = await import("@aws-amplify/auth");
    const user = await getCurrentUser();
    const currentUser = user as { username?: string; attributes?: { email?: string } };
    return currentUser.username ?? currentUser.attributes?.email ?? "anonymous";
  } catch {
    return "anonymous";
  }
}

async function getAuthHeaders(): Promise<Record<string, string>> {
  try {
    const { ensureAmplifyConfigured } = await import("@/lib/amplify");
    await ensureAmplifyConfigured();
    const { fetchAuthSession } = await import("@aws-amplify/auth");
    const session = await fetchAuthSession({ forceRefresh: false });
    const idToken = session.tokens?.idToken?.toString();
    if (idToken) {
      return {
        "Content-Type": "application/json",
        Authorization: `Bearer ${idToken}`,
      };
    }
  } catch {
    // 認証トークンが取れなければ、通常のリクエストを行います。
  }
  return { "Content-Type": "application/json" };
}

export type DeviceOwnerStatus = "ok" | "other-account" | "unknown";

/**
 * いまログインしているアカウントが、この端末の記録の持ち主かを確かめる
 * (2026-09-14 /hci-check クラウド控え #1)。持ち主がまだいなければ、このアカウントを覚える。
 * 誰のログインか確かめられないときは "unknown"(送る側は止める)。
 */
export async function checkCurrentDeviceOwner(): Promise<DeviceOwnerStatus> {
  const userId = await getCurrentUserId();
  if (userId === "anonymous") {
    return "unknown";
  }
  return checkDeviceOwner(userId);
}

/** 本人が「この端末の記録を、このアカウントのクラウドへ送る」を選んだときだけ呼ぶ。 */
export async function adoptDeviceForCurrentUser(): Promise<boolean> {
  const userId = await getCurrentUserId();
  if (userId === "anonymous") {
    return false;
  }
  await adoptDeviceOwner(userId);
  return true;
}

export type SyncResult =
  | { skipped: true }            // 未サインイン — 同期不要、ローカル保存で完結
  | { skipped: false; ok: true }  // サインイン済み、同期成功
  | { skipped: false; ok: false }; // サインイン済み、同期失敗

/**
 * ケアログをクラウドに同期する。
 *
 * 未サインイン時は API を呼ばず { skipped: true } を返す(正常状態)。
 * 未サインイン判定は isSignedIn の二段判定に委ねるため、フラグが無ければ
 * amplify を読み込まずにスキップできる。
 * サインイン済みで同期に失敗した場合は { skipped: false, ok: false } を返す。
 */
export async function syncCareLog(log: CareLog): Promise<SyncResult> {
  // 未サインイン: API 呼び出しをスキップ(ローカル保存のみで完結が正常状態)
  if (!(await isSignedIn())) {
    return { skipped: true };
  }

  if (!entriesEndpoint) {
    return { skipped: false, ok: false };
  }

  const body = {
    userId: await getCurrentUserId(),
    ...log,
  };

  try {
    const response = await fetch(entriesEndpoint, {
      method: "POST",
      headers: await getAuthHeaders(),
      body: JSON.stringify(body),
    });
    return { skipped: false, ok: response.ok };
  } catch {
    return { skipped: false, ok: false };
  }
}

export type CareEntriesResult =
  | { status: "ok"; entries: CareLog[]; partial: boolean }
  | { status: "failed" }
  | { status: "auth-unconfirmed" };

export async function fetchCareEntriesResult(): Promise<CareEntriesResult> {
  if (!entriesEndpoint) return { status: "failed" };
  const headers = await getAuthHeaders();
  if (!headers.Authorization) return { status: "auth-unconfirmed" };
  try {
    const response = await fetch(entriesEndpoint, { headers });
    if (response.status === 401 || response.status === 403) {
      return { status: "auth-unconfirmed" };
    }
    if (!response.ok) return { status: "failed" };
    const raw: unknown = await response.json();
    if (!Array.isArray(raw)) return { status: "failed" };
    const items: CareLog[] = [];
    for (const entry of raw) {
      const log = sanitizeLog(entry);
      if (log) {
        items.push(log);
      }
    }
    // 元から空の配列と、検証後に一件も残らなかった応答を区別する。
    if (raw.length > 0 && items.length === 0) return { status: "failed" };
    return { status: "ok", entries: items, partial: items.length < raw.length };
  } catch {
    return { status: "failed" };
  }
}

/** 配列だけを使う旧呼び出し用。復元の成否には fetchCareEntriesResult を使う。 */
export async function fetchCareEntries(): Promise<CareLog[]> {
  const result = await fetchCareEntriesResult();
  return result.status === "ok" ? result.entries : [];
}

/**
 * 今日(JST)に記録を同期した介護者の人数(匿名の distinct 集計)を取得する(T54)。
 * 認証不要・素の fetch(amplify を一切読み込まない = T45 維持)。
 * 失敗・非2xx・不正レスポンスは null を返し、表示側はフォールバック文言に落とす。
 */
export async function fetchPresence(): Promise<number | null> {
  if (!presenceEndpoint) {
    return null;
  }
  try {
    const response = await fetch(presenceEndpoint);
    if (!response.ok) {
      return null;
    }
    const raw: unknown = await response.json();
    if (typeof raw === "object" && raw !== null) {
      const count = (raw as { count?: unknown }).count;
      if (typeof count === "number" && Number.isFinite(count)) {
        return count;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export type BackupResult =
  // 未サインイン — バックアップ不要、ローカル保存で完結。
  // reason があれば、ログインしていても送らなかった理由(#4 止めている / #1 別のアカウントの記録)。
  // unreachable: 通信できず、ログインしているか確かめられなかった(未ログインとは言わない)。
  | { skipped: true; reason?: "paused" | "other-account" | "unreachable" }
  | { skipped: false; total: number; succeeded: number; failed: number };

// バックアップ送信のチャンク設定。API スロットリング(T29: 10rps / バースト 20)を
// 超えないよう、小さめのチャンクを送ってからチャンク間に短い間隔を置く。
const BACKUP_CHUNK_SIZE = 5;
const BACKUP_CHUNK_PAUSE_MS = 600;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * ローカルの全 logs をクラウドへ冪等 PUT でバックアップする(手動・Phase A)。
 *
 * - 未サインインなら { skipped: true }(ローカル保存で完結が正常状態)。
 * - sk = log.id の冪等 PUT(T27)なので、全件送っても重複行にならない。
 *   差分最適化は不要で、まず全件送る安全側の実装。
 * - API スロットリング(T29)を超えないよう小さめチャンク + チャンク間の間隔で送る
 *   (design-sync.md §6 E-3)。
 * - 失敗しても記録はローカルに残る。呼び出し側は succeeded/failed で穏やかに通知する。
 */
export async function backupCareLogs(
  logs: CareLog[],
  // auto: 記録後・ログイン時の自動バックアップ。止めている間は送らない(#4)。
  // partial: 一部だけ送る(元に戻した1件など)。「最後に控えた日時」は更新しない(#3)。
  options: { auto?: boolean; partial?: boolean } = {},
): Promise<BackupResult> {
  const signIn = await checkSignIn();
  if (signIn === "unreachable") {
    return { skipped: true, reason: "unreachable" };
  }
  if (signIn === "signed-out") {
    return { skipped: true };
  }
  if (options.auto && isAutoBackupPaused()) {
    return { skipped: true, reason: "paused" };
  }
  const owner = await checkCurrentDeviceOwner();
  if (owner === "other-account") {
    return { skipped: true, reason: "other-account" };
  }
  if (owner === "unknown") {
    // 誰のクラウドへ送るのか確かめられないなら、送らない(失敗として返す)。
    return { skipped: false, total: logs.length, succeeded: 0, failed: logs.length };
  }
  if (logs.length === 0) {
    return { skipped: false, total: 0, succeeded: 0, failed: 0 };
  }

  let succeeded = 0;
  let failed = 0;
  const batches = chunk(logs, BACKUP_CHUNK_SIZE);
  for (let i = 0; i < batches.length; i += 1) {
    // チャンク内は逐次送信(連打によるバーストで API Gateway に 5XX が
    // 出るのを防ぐ。Promise.all で同時送信するとコールドスタート中の
    // 並行リクエストが API Gateway 層でエラーになることがある)。
    for (const log of batches[i]) {
      const result = await syncCareLog(log);
      if (!result.skipped && result.ok) {
        succeeded += 1;
      } else {
        failed += 1;
      }
    }
    // 最後のチャンク以外は、レート内に収めるため少し待つ。
    if (i < batches.length - 1) {
      await delay(BACKUP_CHUNK_PAUSE_MS);
    }
  }
  if (failed === 0 && !options.partial) {
    setLastCloudBackupAt(new Date().toISOString());
  }
  return { skipped: false, total: logs.length, succeeded, failed };
}

/**
 * クラウド(サーバー)に保存した自分の記録をすべて削除する(US-503)。
 * サーバー側で pk = userId(トークン由来)に固定して削除するので、他人のデータは消えない。
 * **ローカル(localStorage)の記録には一切触れない** — 端末の記録は本人のものとして残す。
 */
export async function deleteCloudEntries(): Promise<{ ok: boolean; deleted?: number }> {
  if (!(await isSignedIn())) {
    return { ok: false };
  }
  if (!entriesEndpoint) {
    return { ok: false };
  }
  try {
    const response = await fetch(entriesEndpoint, {
      method: "DELETE",
      headers: await getAuthHeaders(),
    });
    if (!response.ok) {
      return { ok: false };
    }
    const raw: unknown = await response.json().catch(() => ({}));
    const deleted =
      typeof raw === "object" && raw !== null && typeof (raw as { deleted?: unknown }).deleted === "number"
        ? (raw as { deleted: number }).deleted
        : undefined;
    // ログインしたまま次に記録すると、全件がまたクラウドへ送られる。
    // 消したつもりの記録が戻らないよう、自動で控えるのを止める(2026-09-14 /hci-check クラウド控え #4)。
    pauseAutoBackup();
    clearLastCloudBackupAt();
    return { ok: true, deleted };
  } catch {
    return { ok: false };
  }
}

/**
 * 端末で取り消した記録を、クラウドからも1件だけ削除する(2026-09-14 /hci-check 候補 #3)。
 * - 未サインインなら通信せず { skipped: true }(クラウドに控えが無いので消すものも無い)。
 * - サーバー側で pk = userId(トークン由来)に固定するので、他人の記録は消えない。
 * - 無い記録を消しても成功(冪等)。失敗は呼び出し側が控えて次の同期で再送する。
 */
export async function deleteCloudEntry(id: string): Promise<SyncResult> {
  if (!(await isSignedIn())) {
    return { skipped: true };
  }
  // 別のアカウントの記録がある端末では、その人のクラウドを触らない(#1)。控えは残す。
  if ((await checkCurrentDeviceOwner()) === "other-account") {
    return { skipped: true };
  }
  if (!entriesEndpoint) {
    return { skipped: false, ok: false };
  }
  try {
    const response = await fetch(`${entriesEndpoint}/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: await getAuthHeaders(),
    });
    return { skipped: false, ok: response.ok };
  } catch {
    return { skipped: false, ok: false };
  }
}

/**
 * アカウントを削除する(US-503 / design-sync E-6)。
 * 1. 先にクラウドの記録を削除する(アカウント削除後は sub が変わり孤児データになるため)。
 *    データ削除に失敗したら、孤児 PII を残さないためアカウント削除には進まない。
 * 2. Cognito のユーザー自身を削除(deleteUser)。
 * **ローカルの記録は削除しない** — 端末の記録は本人の手元に残す。
 */
export async function deleteAccount(): Promise<{ ok: boolean }> {
  const del = await deleteCloudEntries();
  if (!del.ok) {
    return { ok: false };
  }
  try {
    const { ensureAmplifyConfigured } = await import("@/lib/amplify");
    await ensureAmplifyConfigured();
    const { deleteUser } = await import("@aws-amplify/auth");
    await deleteUser();
    setSignedInFlag(false);
    // アカウントが無くなったので、持ち主・止めた状態・最後の日時も忘れる。
    clearCloudState();
    return { ok: true };
  } catch {
    return { ok: false };
  }
}
