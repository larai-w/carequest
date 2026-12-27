import { getStorageReadIssue, loadCareState } from "@/lib/storage";
import type { SyncResult } from "@/lib/api";

// 端末で取り消した記録を、クラウドのバックアップからも消すための控え(2026-09-14 /hci-check 候補 #3)。
//
// 以前は取り消しても、バックアップ済みの記録がクラウドに残り続け、
// 「クラウドから復元」で取り消した記録が戻ってきていた。
//
// - 取り消した id をここに控え、消せたら外す。通信できないときは次の同期で消し直す。
// - 「元に戻す」で控えから外す(戻した記録を消しに行かない)。
// - 復元・サインイン同期では、控えにある記録をクラウドから戻さない。
// - 控えの読み書きに失敗しても、記録の操作そのものは止めない。

const PENDING_KEY = "carequest-pending-cloud-deletes-v1";

// キー未作成は空の控え。読み取れない場合は、復元や削除の判断を保留する。
function read(): string[] | null {
  try {
    const raw = window.localStorage.getItem(PENDING_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every(id => typeof id === "string" && id.trim().length > 0)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function write(ids: string[]): void {
  try {
    if (ids.length === 0) {
      window.localStorage.removeItem(PENDING_KEY);
    } else {
      window.localStorage.setItem(PENDING_KEY, JSON.stringify(ids));
    }
  } catch {
    // 端末に控えられなくても、記録の取り消しは済んでいる。
  }
}

export function pendingCloudDeletes(): string[] {
  return read() ?? [];
}

// 復元を待つ間に削除が完了すると、通常の控えからは ID が消える。
// 先に取得し始めた一覧だけがその記録を戻さないよう、要求ごとに ID を覚える。
const restoring = new Set<Set<string>>();

export function trackDeletesDuringRestore() {
  const initial = read();
  if (initial === null) return null;
  const excluded = new Set(initial);
  restoring.add(excluded);
  function filter<T extends { id: string }>(logs: T[]) {
    const pending = read();
    if (pending === null) return null;
    return withoutPendingDeletes(logs, pending).filter(log => !excluded.has(log.id));
  }
  return { filter, finish: () => restoring.delete(excluded) };
}

export function markDeletedForCloud(id: string): void {
  for (const excluded of restoring) excluded.add(id);
  const ids = read();
  if (ids && !ids.includes(id)) {
    write([...ids, id]);
  }
}

export function unmarkDeletedForCloud(id: string): void {
  const ids = read();
  if (ids?.includes(id)) {
    write(ids.filter((existing) => existing !== id));
  }
}

export function withoutPendingDeletes<T extends { id: string }>(logs: T[], pending = read()): T[] {
  if (pending === null) return [];
  const ids = new Set(pending);
  return ids.size === 0 ? logs : logs.filter((log) => !ids.has(log.id));
}

export interface FlushResult {
  skipped: boolean;
  deleted: number;
  failed: number;
}

/**
 * 控えにある記録をクラウドから消す。消せたものだけ控えから外す。
 * 未サインインなら控えを残したまま何もしない。
 */
export async function flushPendingCloudDeletes(
  deleteOne: (id: string) => Promise<SyncResult>,
): Promise<FlushResult> {
  const ids = read();
  if (ids === null) return { skipped: true, deleted: 0, failed: 0 };
  let deleted = 0;
  let failed = 0;
  for (const id of ids) {
    // 先の削除を待つ間に「元に戻す」された次の記録には送らない。
    const pending = read();
    if (pending === null) return { skipped: true, deleted, failed };
    if (!pending.includes(id)) continue;
    // 「元に戻す」の保存後、控えの解除だけ失敗している場合も端末の記録を優先。
    const { logs } = loadCareState();
    if (getStorageReadIssue()) return { skipped: true, deleted, failed };
    if (logs.some(log => log.id === id)) {
      unmarkDeletedForCloud(id);
      continue;
    }
    const result = await deleteOne(id);
    if (result.skipped) {
      return { skipped: true, deleted, failed };
    }
    if (result.ok) {
      deleted += 1;
      // 途中で「元に戻す」されていても、外すだけなので問題ない。
      unmarkDeletedForCloud(id);
    } else {
      failed += 1;
    }
  }
  return { skipped: false, deleted, failed };
}
