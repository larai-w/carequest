import { formatLocalDate } from "@/lib/date";
import { CARE_STATE_KEY } from "@/lib/storage";

// 画面での追加・取り消し・元に戻すを同一オリジンのタブ間で順に行う。
// 取得した後で必ず端末の最新値を読む。ネットワークを待つ間は保持しない。
export async function changeLogs(change: () => void, unavailable: () => void): Promise<void> {
  let started = false;
  try {
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
    if (!locks) {
      // 未対応環境でも従来どおり記録できる。完全な同時書き込みは排他できない。
      started = true;
      change();
      return;
    }
    await locks.request("carequest-log-change", () => {
      started = true;
      change();
    });
  } catch (error) {
    // すでに書き込んだ可能性がある操作を再実行しない。
    if (started) throw error;
    unavailable();
  }
}

// 他タブから届く古い値をそのまま表示せず、通知のたびに端末の現在値を読む。
export function watchCareState(refresh: (cleared: boolean, dayChanged?: boolean) => void): () => void {
  const receive = (event: StorageEvent) => {
    if (event.key !== CARE_STATE_KEY && event.key !== null) return;
    if (event.storageArea !== window.localStorage) return;
    refresh(event.key === null || event.newValue === null);
  };
  // 端末の暦で次の午前0時を求める。休止中にタイマーが遅れたら復帰時に追いつく。
  let day = formatLocalDate(new Date());
  let timer: ReturnType<typeof setTimeout>;
  const doc = typeof document === "undefined" ? undefined : document;
  function checkDay() {
    const now = new Date();
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    clearTimeout(timer);
    timer = setTimeout(checkDay, Math.max(1, midnight.getTime() - now.getTime()));
    const today = formatLocalDate(now);
    if (today === day) return;
    day = today;
    refresh(false, true);
  }
  const resume = () => {
    if (doc?.visibilityState === "visible") checkDay();
  };
  checkDay();
  window.addEventListener("storage", receive);
  window.addEventListener("pageshow", checkDay);
  window.addEventListener("focus", checkDay);
  doc?.addEventListener("visibilitychange", resume);
  return () => {
    clearTimeout(timer);
    window.removeEventListener("storage", receive);
    window.removeEventListener("pageshow", checkDay);
    window.removeEventListener("focus", checkDay);
    doc?.removeEventListener("visibilitychange", resume);
  };
}
