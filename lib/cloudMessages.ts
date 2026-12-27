import type { BackupResult } from "@/lib/api";
import type { RestoreResult, SignInSyncResult } from "@/lib/sync";

// クラウド控えの知らせ(2026-09-14 /hci-check「クラウド控え」)。
// 「試みた」を「できた」と同じ言い方にしない。システムが知っている以上を言わない。

const OTHER_ACCOUNT =
  "この端末には、別のアカウントで控えていた記録があります。混ざらないように、クラウドとのやりとりを止めました。";
const PAUSED_SUFFIX = "自動でクラウドへ控えるのは止めています。";

// 通信できず、ログインしているか確かめられなかった(「切れた」とは言わない・「直した後」#1)。
const UNREACHABLE_AUTO =
  "通信できず、クラウドへ控えられませんでした。記録はこの端末に残っています。次に記録したときに、もう一度控えます。";

// 自動の控えを止めている間、記録するたびに確認カードで言う(2026-09-14 /hci-check「直した後」#4)。
// 止めた記憶は端末にしか無く、機種変更の日に初めて気づくことがないように。
export const AUTO_BACKUP_PAUSED_NOTE =
  "自動でクラウドへ控えるのは止めています。再開するときは、ふりかえりの「クラウドにバックアップ」を押してください。";

export const SESSION_LOST_MESSAGE =
  "ログインが切れたため、クラウドへ控えられませんでした。記録はこの端末に残っています。ホームでもう一度ログインすると、また控えます。";

export const LOGIN_UNCONFIRMED =
  "ログインを確かめられませんでした。この端末の記録はそのままです。";

function restoreIssueMessage(issue: NonNullable<SignInSyncResult["restoreIssue"]>, count: number): string {
  if (issue === "storage-unavailable") {
    const saved = count > 0 ? `${count}件の記録を読み込みました。` : "";
    return saved + "端末の記録か取り消しの控えを確認できず、同期を止めました。端末のデータを消さずに画面を再読み込みしてください。";
  }
  if (issue === "partial") {
    const saved = count > 0 ? `${count}件の記録を読み込みました。` : "";
    return `${saved}一部の記録を読み込めませんでした。`;
  }
  if (issue === "save-failed") {
    return "保存できませんでした。端末の空き容量をお確かめください。";
  }
  return "クラウドの記録を読み込めませんでした。この端末の記録はそのままです。";
}

export function restoreMessage(result: RestoreResult): string {
  if (result.status === "auth-unconfirmed") return LOGIN_UNCONFIRMED;
  if (result.status !== "ok") {
    return restoreIssueMessage(result.status, result.status === "partial" ? result.restoredCount : 0);
  }
  if (result.empty) return "クラウドの控えに記録はありませんでした。";
  return result.restoredCount > 0
    ? `${result.restoredCount}件の記録を読み込みました。`
    : "新しく増えた記録はありませんでした。";
}

export function signInSyncMessage(result: SignInSyncResult): string {
  if (result.blocked === "other-account") {
    return OTHER_ACCOUNT;
  }
  if (result.blocked === "unreachable") {
    return "通信できず、クラウドとやりとりできませんでした。記録はこの端末に残っています。通信できる場所で、もう一度「クラウドと同期する」を押してください。";
  }
  if (result.blocked === "unknown") {
    return "ログインしている人を確かめられなかったため、クラウドとのやりとりを止めました。記録はこの端末に残っています。";
  }
  const retry = "「クラウドと同期する」でもう一度試せます。";
  if (result.blocked === "auth-unconfirmed") return LOGIN_UNCONFIRMED + retry;
  const n = result.restoredCount;
  if (result.restoreIssue) {
    const read = restoreIssueMessage(result.restoreIssue, n);
    if (result.restoreIssue === "storage-unavailable") return read;
    if (result.paused) return read + PAUSED_SUFFIX + retry;
    if (result.backedUp) return read + "端末の記録はクラウドに控えました。" + retry;
    if (result.backupTotal > 0) return read + "クラウドにも控えられませんでした。" + retry;
    return read + retry;
  }
  if (n > 0) {
    if (result.paused) {
      return `クラウドから${n}件の記録を読み込みました。${PAUSED_SUFFIX}`;
    }
    return result.backedUp
      ? `クラウドから${n}件の記録を読み込み、クラウドに控えました。`
      : `クラウドから${n}件の記録を読み込みました。ただ、クラウドに控えられませんでした。記録はこの端末に残っています。`;
  }
  if (result.paused) {
    return `ログインしました。${PAUSED_SUFFIX}（再開するときは、ふりかえりの「クラウドにバックアップ」を押してください）`;
  }
  if (result.backedUp) {
    return "記録をクラウドに控えました。";
  }
  if (result.backupTotal === 0) {
    return "ログインしました。クラウドに控える記録は、まだありません。";
  }
  return "クラウドに控えられませんでした。記録はこの端末に残っています。次に記録したときに、もう一度控えます。";
}

export function cloudDeletedMessage(ok: boolean): string {
  return ok
    ? "クラウドの記録を削除しました。この端末の記録は残っています。自動でクラウドへ控えるのも止めました（再開するときは、ふりかえりの「クラウドにバックアップ」を押してください）。"
    : "削除できませんでした。もう一度お試しください。";
}

function formatBackupTime(iso: string): string | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return null;
  }
  return `${d.getMonth() + 1}月${d.getDate()}日 ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function lastBackupLine(lastIso: string | null, paused: boolean): string {
  const when = lastIso ? formatBackupTime(lastIso) : null;
  const base = when
    ? `この端末から最後にクラウドへ控えたのは ${when} です。`
    : "この端末から、まだクラウドへ控えていません。";
  return paused ? `${base}${PAUSED_SUFFIX}` : base;
}

export function backupStatusMessage(
  result: BackupResult,
  mode: "manual" | "auto",
  // resumedAuto: 手動のバックアップで、止めていた自動の控えを再開した(「直した後」#5)。黙って再開しない。
  // pendingCloudDeletes: 取り消したのにクラウドから消せず、控えに残っている件数(「直した後」#7)。
  options: { resumedAuto?: boolean; pendingCloudDeletes?: number } = {},
): string {
  let message = backupStatusBase(result, mode);
  if (!result.skipped && options.resumedAuto) {
    message = `${message}自動でクラウドへ控えるのも再開しました。`;
  }
  if (!result.skipped && (options.pendingCloudDeletes ?? 0) > 0) {
    // 控える記録が0件（最後の1件を取り消した直後など）だと元の文は空になる。
    // そのときも消し残しは黙らない(2026-10-03 Qwen レビュー #2)。
    message = message
      ? `${message}取り消した記録は、次にクラウドとやりとりするときに消します。`
      : "取り消した記録は、まだクラウドに残っています。次にクラウドとやりとりするときに消します。";
  }
  return message;
}

/**
 * 控えが止まった・届かなかった知らせか(2026-09-14 /hci-check「直した後」#8)。
 * true のときは、ページ下の小さい文字だけでなく、目が向いている確認カードでも言う。
 * 止めている(paused)ときは確認カードで別に言うので、ここでは false。
 */
export function backupNeedsAttention(result: BackupResult): boolean {
  if (result.skipped) {
    return result.reason === "unreachable" || result.reason === "other-account";
  }
  return result.failed > 0;
}

function backupStatusBase(result: BackupResult, mode: "manual" | "auto"): string {
  if (result.skipped) {
    if (result.reason === "unreachable") {
      return mode === "manual"
        ? "通信できず、クラウドへ控えられませんでした。記録はこの端末に残っています。通信できる場所で、もう一度お試しください。"
        : UNREACHABLE_AUTO;
    }
    if (result.reason === "other-account") {
      return "この端末には、別のアカウントで控えていた記録があります。混ざらないように、クラウドへ控えるのを止めました。ホームの「アカウント」で確かめてください。";
    }
    if (result.reason === "paused") {
      return "";
    }
    return mode === "manual" ? "ログインすると、この端末の記録をクラウドに控えておけます。" : "";
  }
  if (result.total === 0) {
    return mode === "manual" ? "まだ控えておく記録がありません。" : "";
  }
  if (result.failed === 0) {
    return "バックアップが完了しました。";
  }
  if (result.succeeded > 0) {
    return "一部の記録を控えました。残りはこの端末にちゃんと残っています。";
  }
  return "同期できませんでした。記録はこの端末にちゃんと残っています。";
}
