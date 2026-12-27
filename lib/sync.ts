import { getStorageReadIssue, loadCareState, saveCareState } from "@/lib/storage";
import { backupCareLogs, checkCurrentDeviceOwner, checkSignIn, deleteCloudEntry, fetchCareEntriesResult } from "@/lib/api";
import { mergeRestoredLogs } from "@/lib/backup";
import { flushPendingCloudDeletes, trackDeletesDuringRestore } from "@/lib/cloudDeletes";

// サインイン時の自動同期(Phase B)。Phase A の関数(復元・バックアップ)を
// オーケストレーションするだけで、新しい同期ロジックは発明しない。
//
// 方針(design-sync.md §5 Phase B / §4.3):
// - 復元(サーバー→ローカル)→ バックアップ(ローカル→サーバー)の順に実行。
//   先に復元して和集合を作り、その全 logs を冪等 PUT で送る。
// - 読み込みと送信の結果は分けて伝える。自動の再試行は増やさない。
// - ローカルは source of truth。復元は「既存優先」でローカルを上書きしない。
// - 結果は事実どおりに返す。画面は「試みた」を「できた」と言わない(2026-09-14 /hci-check クラウド控え #2)。

// 背景同期で localStorage を更新したことを画面へ知らせるイベント名。
// マウント中のページ(特にホーム = AuthPanel + 今日の記録を表示)が
// これを購読して表示を最新化する。
export const SYNC_EVENT_NAME = "carequest:synced";

function notifySynced(): void {
  try {
    window.dispatchEvent(new Event(SYNC_EVENT_NAME));
  } catch {
    // SSR や dispatchEvent 不可環境では何もしない(同期自体は完了している)。
  }
}

export type RestoreResult =
  | { status: "ok"; restoredCount: number; empty: boolean }
  | { status: "partial"; restoredCount: number }
  | { status: "auth-unconfirmed" }
  | { status: "storage-unavailable" }
  | { status: "failed" }
  | { status: "save-failed" };

/** ログインと端末の持ち主を確認した後の、手動・自動共通の復元処理。 */
export async function restoreCloudEntries(): Promise<RestoreResult> {
  if (getStorageReadIssue()) return { status: "storage-unavailable" };
  const guard = trackDeletesDuringRestore();
  if (guard === null) return { status: "storage-unavailable" };
  let read;
  try {
    read = await fetchCareEntriesResult();
  } finally {
    guard.finish();
  }
  if (read.status !== "ok") return read;
  try {
    const entries = guard.filter(read.entries);
    if (entries === null) return { status: "storage-unavailable" };
    const local = loadCareState();
    if (getStorageReadIssue()) return { status: "storage-unavailable" };
    const { state, importedLogCount } = mergeRestoredLogs(local, entries);
    if (importedLogCount > 0 && !saveCareState(state)) {
      return { status: getStorageReadIssue() ? "storage-unavailable" : "save-failed" };
    }
    if (read.partial) return { status: "partial", restoredCount: importedLogCount };
    return { status: "ok", restoredCount: importedLogCount, empty: read.entries.length === 0 };
  } catch {
    return { status: "save-failed" };
  }
}

export interface SignInSyncResult {
  // 未サインイン(同期不要・ローカル保存で完結が正常)。
  skipped: boolean;
  // 復元で新たにローカルへ足された記録の件数。
  restoredCount: number;
  // バックアップが(全件)成功したか。失敗しても記録はローカルに残る。
  backedUp: boolean;
  // 送ろうとした記録の件数。0件のときに「控えました」と言わないために使う(#2)。
  backupTotal: number;
  // 自動で控えるのを止めている(クラウドの記録を削除した後など・#4)。
  paused: boolean;
  // クラウドとのやりとりを止めた理由(#1)。null なら止めていない。
  // unreachable: 通信できず、ログインしているか確かめられなかった。
  blocked: null | "other-account" | "unknown" | "unreachable" | "auth-unconfirmed";
  restoreIssue?: "failed" | "partial" | "save-failed" | "storage-unavailable";
}

/**
 * サインイン成功時に呼ぶ自動同期。復元 → バックアップの順に背景実行する。
 * どの段で失敗してもローカルの記録は無傷。次トリガーで再送される。
 */
export async function syncOnSignIn(): Promise<SignInSyncResult> {
  const signIn = await checkSignIn();
  if (signIn === "signed-out") {
    return { skipped: true, restoredCount: 0, backedUp: false, backupTotal: 0, paused: false, blocked: null };
  }
  // 通信できないだけなら、ログアウト扱いにせず、そう返す(2026-09-14 /hci-check「直した後」#1)。
  if (signIn === "unreachable") {
    return { skipped: false, restoredCount: 0, backedUp: false, backupTotal: 0, paused: false, blocked: "unreachable" };
  }

  // 0. 端末の記録の持ち主を確かめる(#1)。別のアカウントの記録がある端末では、
  //    読み込みも送信もしない(家族の記録が混ざらないように)。
  let owner: "ok" | "other-account" | "unknown";
  try {
    owner = await checkCurrentDeviceOwner();
  } catch {
    owner = "unknown";
  }
  if (owner !== "ok") {
    return { skipped: false, restoredCount: 0, backedUp: false, backupTotal: 0, paused: false, blocked: owner };
  }

  // 1. 取得の直前や応答で認証を確認できなくなったら、送信・削除もしない。
  const restore = await restoreCloudEntries();
  if (restore.status === "auth-unconfirmed") {
    return { skipped: false, restoredCount: 0, backedUp: false, backupTotal: 0, paused: false, blocked: restore.status };
  }
  const restoredCount = "restoredCount" in restore ? restore.restoredCount : 0;
  if (restoredCount > 0) notifySynced();

  // 2. バックアップ(ローカル→サーバー)。復元後の和集合(全 logs)を冪等 PUT。
  //    以前に送信できなかった記録もここでまとめて再送される。
  //    クラウドの記録を削除した後など、自動で控えるのを止めているときは送らない(#4)。
  // 通信失敗だけなら端末の記録を送れる。端末の状態が不明なら送信も削除もしない。
  const local = restore.status === "storage-unavailable" ? null : loadCareState();
  if (!local || getStorageReadIssue()) {
    return { skipped: false, restoredCount, backedUp: false, backupTotal: 0, paused: false,
      blocked: null, restoreIssue: "storage-unavailable" };
  }
  let backedUp = false;
  let backupTotal = 0;
  let paused = false;
  try {
    const result = await backupCareLogs(local.logs, { auto: true });
    if (result.skipped) {
      paused = result.reason === "paused";
    } else {
      backupTotal = result.total;
      backedUp = result.total > 0 && result.failed === 0;
    }
  } catch {
    // バックアップ失敗も握る。次トリガーで再送。
  }

  // 3. 取り消した記録をクラウドからも消す。消せなかった分は控えに残り、次回また消す。
  try {
    await flushPendingCloudDeletes(deleteCloudEntry);
  } catch {
    // 失敗は握る。次トリガーで再送。
  }

  return {
    skipped: false, restoredCount, backedUp, backupTotal, paused, blocked: null,
    restoreIssue: restore.status === "ok" ? undefined : restore.status,
  };
}
