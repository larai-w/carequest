"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { changeLogs, watchCareState } from "@/lib/logChanges";
import Layout from "@/components/Layout";
import EncouragementCard from "@/components/EncouragementCard";
import BackupReminderCard from "@/components/BackupReminderCard";
import ResetDataCard from "@/components/ResetDataCard";
import UndoNotice from "@/components/UndoNotice";
import CloudBackupCard from "@/components/CloudBackupCard";
import FeedbackWidget from "@/components/FeedbackWidget";
import { loadCareState, saveCareState, resetCareState } from "@/lib/storage";
import { backupCareLogs, checkCurrentDeviceOwner, checkSignIn, deleteCloudEntry } from "@/lib/api";
import { clearCloudState, isAutoBackupPaused, resumeAutoBackup, shouldResumeAutoBackup } from "@/lib/cloudState";
import { backupStatusMessage, LOGIN_UNCONFIRMED, restoreMessage } from "@/lib/cloudMessages";
import {
  flushPendingCloudDeletes,
  saveWithPendingDeletion,
  pendingCloudDeletes,
  unmarkDeletedForCloud,
} from "@/lib/cloudDeletes";
import { restoreCloudEntries } from "@/lib/sync";
import { useHydratedState } from "@/lib/useHydratedState";
import { getTodayDate, formatLogWhen } from "@/lib/date";
import { getRecentDaySummaries, type RecentDaySummary } from "@/lib/stats";
import { getTodaySummaryBody } from "@/lib/messages";
import { buildExportPayload, downloadAsJson, downloadLogsCsv } from "@/lib/export";
import { parseAndMergeImport } from "@/lib/import";
import { getTodayGoodThings, setTodayGoodThings } from "@/lib/goodThings";
import { removeLog, recalcTodayStats, restoreLog } from "@/lib/logs";
import { shouldShowBackupReminder } from "@/lib/backup-reminder";
import type { CareLog } from "@/lib/types";

interface ReflectionViewState {
  allLogs: CareLog[];
  logs: CareLog[];
  recentDays: RecentDaySummary[];
  note: string;
  goodThings: string[];
  // 保存失敗の通知を表示するかどうか(T31 の saveFailed 通知パターン)。
  saveFailed: boolean;
  // バックアップリマインドカードの throttle 判定に使う「読み込み時点の」値。
  // app/page.tsx の supportNudgeLastShownAtLoad と同じスナップショット方式。
  // セッション中はこれを更新しない(表示中に消えないようにするため)。
  totalLogCount: number;
  lastExportDateAtLoad: string;
  exportReminderLastShownAtLoad: string;
  exportReminderDismissed: boolean;
  // T42: 全削除フロー。showResetConfirm が true のとき ResetDataCard を表示する。
  showResetConfirm: boolean;
  // T42: 削除完了メッセージ。削除後に一度だけ表示し、再アクションで消える。
  resetCompleted: boolean;
  // T42: 削除失敗の通知(T31 の saveFailed パターンと同様)。
  resetFailed: boolean;
  // ×で取り消した直前の記録(元に戻す用)。2026-09-14 /hci-check 候補 #1。
  lastRemovedLog: CareLog | null;
  // 取り消し・元に戻すに失敗したときの知らせ。空文字なら出さない。
  logNotice: string;
}

// サーバー/クライアント初回描画で使う既定状態。localStorage を読まない。
const serverReflectionViewState: ReflectionViewState = {
  allLogs: [],
  logs: [],
  recentDays: [],
  note: "",
  goodThings: [],
  saveFailed: false,
  totalLogCount: 0,
  lastExportDateAtLoad: "",
  exportReminderLastShownAtLoad: "",
  exportReminderDismissed: false,
  showResetConfirm: false,
  resetCompleted: false,
  resetFailed: false,
  lastRemovedLog: null,
  logNotice: "",
};


function loadReflectionViewState(): ReflectionViewState {
  const state = loadCareState();
  const today = getTodayDate();

  return {
    allLogs: state.logs,
    logs: state.logs.filter((log) => log.date === today),
    recentDays: getRecentDaySummaries(state.logs, 7, today, state.goodThingsHistory),
    note: state.note,
    goodThings: getTodayGoodThings(state.goodThingsHistory, today),
    saveFailed: false,
    totalLogCount: state.logs.length,
    lastExportDateAtLoad: state.lastExportDate,
    exportReminderLastShownAtLoad: state.exportReminderLastShown,
    exportReminderDismissed: false,
    showResetConfirm: false,
    resetCompleted: false,
    resetFailed: false,
    lastRemovedLog: null,
    logNotice: "",
  };
}

export default function ReflectionPage() {
  const [viewState, setViewState] = useHydratedState<ReflectionViewState>(
    serverReflectionViewState,
    loadReflectionViewState,
  );
  useEffect(() => watchCareState((cleared) => {
    const latest = loadReflectionViewState();
    setViewState((current) => ({
      ...current,
      allLogs: latest.allLogs,
      logs: latest.logs,
      totalLogCount: latest.totalLogCount,
      recentDays: latest.recentDays,
      goodThings: latest.goodThings,
      showResetConfirm: false,
      // 別タブの記録が増えても入力中のひとことは置き換えない。
      note: cleared ? latest.note : current.note,
      lastRemovedLog: !cleared && current.lastRemovedLog &&
        !latest.allLogs.some(log => log.id === current.lastRemovedLog?.id)
        ? current.lastRemovedLog : null,
      logNotice: "",
    }));
  }), [setViewState]);

  const runChange = useCallback((change: () => void) => {
    void changeLogs(change, () => setViewState(current => ({
      ...current, logNotice: "記録を変更できませんでした。もう一度お試しください。",
    })));
  }, [setViewState]);
  const { logs, recentDays, note, goodThings, saveFailed, totalLogCount, lastExportDateAtLoad, exportReminderLastShownAtLoad, exportReminderDismissed, showResetConfirm, resetCompleted, resetFailed, lastRemovedLog, logNotice } = viewState;

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [importMessage, setImportMessage] = useState("");
  // T10 Phase A: クラウドバックアップ/復元の穏やかな結果メッセージと実行中フラグ。
  const [cloudMessage, setCloudMessage] = useState("");
  const [cloudBusy, setCloudBusy] = useState(false);
  const [retryRestore, setRetryRestore] = useState(false);
  // 展開内容は最新の表示状態から取得し、復元後の件数と明細を一致させる。
  const [expandedDate, setExpandedDate] = useState<string | null>(null);
  const expandedLogs = viewState.allLogs.filter((log) => log.date === expandedDate);
  const toggleDay = (date: string) => {
    setExpandedDate((current) => current === date ? null : date);
  };

  const handleImportFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // 同じファイルを続けて選べるよう、input は毎回リセットする。
    event.target.value = "";
    if (!file) {
      return;
    }

    let text: string;
    try {
      text = await file.text();
    } catch {
      setImportMessage("ファイルを読み込めませんでした。もう一度お試しください。");
      return;
    }

    const result = parseAndMergeImport(text, loadCareState());
    if (!result.ok || !result.state) {
      setImportMessage(result.message);
      return;
    }

    if (!saveCareState(result.state)) {
      setImportMessage("保存できませんでした。今ある記録はそのままです。端末の空き容量などを確認して、もう一度読み込んでください。");
      return;
    }
    setViewState(loadReflectionViewState());
    setImportMessage(result.message);
  };

  // T10 Phase A: 手動でローカルの全 logs をクラウドへ冪等 PUT する。
  // 失敗しても記録はローカルに残る。文言は責めない・急かさない(design-sync §4)。
  const handleCloudBackup = async () => {
    setRetryRestore(false);
    setCloudBusy(true);
    setCloudMessage("クラウドにバックアップしています…");
    try {
      const wasPaused = isAutoBackupPaused();
      const result = await backupCareLogs(loadCareState().logs);
      // 本人が押して実際に送れたら、止めていた自動バックアップも再開する(2026-09-14 /hci-check クラウド控え #4)。
      // 未ログイン・通信できないときは再開しない。再開したら黙らずにそう言う(「直した後」#5)。
      let resumedAuto = false;
      // 1件も送れていない（持ち主を確かめられない・全件失敗・記録が0件）ときは再開しない。
      // 削除のあとに再開すると、次の記録で消した記録がクラウドに全部戻るため(2026-10-03 Qwen レビュー #1)。
      if (shouldResumeAutoBackup(result, wasPaused)) {
        resumeAutoBackup();
        resumedAuto = true;
      }
      // 取り消した記録がクラウドに残っていれば、ここで消し直す(候補 #3)。
      await flushPendingCloudDeletes(deleteCloudEntry).catch(() => undefined);
      // 消し直しても残っていれば、手動のバックアップでも黙らない(2026-10-03 Qwen レビュー #3)。
      setCloudMessage(
        backupStatusMessage(result, "manual", { resumedAuto, pendingCloudDeletes: pendingCloudDeletes().length }),
      );
    } catch {
      setCloudMessage("同期できませんでした。記録はこの端末にちゃんと残っています。");
    } finally {
      setCloudBusy(false);
    }
  };

  // T10 Phase A: クラウドの記録を取得し、既存優先でローカルにマージする(上書きしない)。
  const handleCloudRestore = async () => {
    setRetryRestore(false);
    setCloudBusy(true);
    setCloudMessage("クラウドから復元しています…");
    try {
      const signIn = await checkSignIn();
      if (signIn === "unreachable") {
        // 通信できないだけなら「ログインすると」と言わない(2026-09-14 /hci-check「直した後」#1)。
        setCloudMessage(LOGIN_UNCONFIRMED);
        setRetryRestore(true);
        return;
      }
      if (signIn === "signed-out") {
        setCloudMessage("ログインすると、クラウドの控えから復元できます。");
        return;
      }
      // 別のアカウントの記録がある端末に、クラウドの記録を混ぜない(#1)。
      if ((await checkCurrentDeviceOwner()) !== "ok") {
        setCloudMessage(
          "この端末に別のアカウントの記録があるか、ログインしている人を確かめられなかったため、復元を止めました。ホームの「アカウント」で確かめてください。",
        );
        return;
      }
      const result = await restoreCloudEntries();
      if (result.status === "ok" || result.status === "partial") {
        if (result.restoredCount > 0) setViewState(loadReflectionViewState());
        void flushPendingCloudDeletes(deleteCloudEntry).catch(() => undefined);
      }
      setRetryRestore(result.status !== "ok");
      setCloudMessage(restoreMessage(result));
    } catch {
      setRetryRestore(true);
      setCloudMessage("復元を確認できませんでした。");
    } finally {
      setCloudBusy(false);
    }
  };

  const goodThingOptions = [
    "小さな介護ができた",
    "自分の休憩ができた",
    "家族と安心できた",
    "今日の気持ちを整えられた",
  ];

  const totalPoints = useMemo(() => logs.reduce((sum, log) => sum + log.points, 0), [logs]);

  const handleNoteChange = (value: string) => {
    setViewState((current) => ({ ...current, note: value }));
    const state = loadCareState();
    saveCareState({
      ...state,
      note: value,
    });
  };

  const handleGoodThingToggle = (value: string) => {
    const nextGoodThings = goodThings.includes(value)
      ? goodThings.filter((item) => item !== value)
      : [...goodThings, value];

    setViewState((current) => ({ ...current, goodThings: nextGoodThings }));
    const state = loadCareState();
    const today = getTodayDate();
    // goodThingsHistory を今日分だけ更新する。items が空になった日はエントリごと削除。
    // user.goodThings への書き込みは廃止し、goodThingsHistory のみを更新する。
    const nextGoodThingsHistory = setTodayGoodThings(state.goodThingsHistory, today, nextGoodThings);
    saveCareState({
      ...state,
      goodThingsHistory: nextGoodThingsHistory,
    });
  };

  const dismissSaveFailedNotice = useCallback(() => {
    setViewState((current) => ({ ...current, saveFailed: false }));
  }, [setViewState]);

  // バックアップリマインドカードを表示すべきかを判定する。
  // app/page.tsx の showSupportNudge と同じスナップショット方式。
  const showBackupReminder = useMemo(
    () =>
      !exportReminderDismissed &&
      shouldShowBackupReminder(
        {
          logCount: totalLogCount,
          lastExportDate: lastExportDateAtLoad,
          exportReminderLastShown: exportReminderLastShownAtLoad,
        },
        getTodayDate(),
      ),
    [exportReminderDismissed, totalLogCount, lastExportDateAtLoad, exportReminderLastShownAtLoad],
  );

  // カードを表示したら「最終表示日=今日」を保存し、7日は再表示しない。
  // スナップショット(exportReminderLastShownAtLoad)は変えないので、このセッション中は消えない。
  const exportReminderPersistedRef = useRef(false);
  useEffect(() => {
    if (showBackupReminder && !exportReminderPersistedRef.current) {
      exportReminderPersistedRef.current = true;
      const state = loadCareState();
      saveCareState({ ...state, exportReminderLastShown: getTodayDate() });
    }
  }, [showBackupReminder]);

  const dismissExportReminder = useCallback(() => {
    setViewState((current) => ({ ...current, exportReminderDismissed: true }));
  }, [setViewState]);

  // エクスポートボタンのハンドラ。
  // buildExportPayload は純粋なままにし、lastExportDate の更新はここで行う。
  const handleExport = useCallback(() => {
    downloadAsJson(buildExportPayload());
    const today = getTodayDate();
    const state = loadCareState();
    saveCareState({ ...state, lastExportDate: today });
    // エクスポート直後はリマインドカードを非表示にする。
    setViewState((current) => ({ ...current, exportReminderDismissed: true }));
  }, [setViewState]);

  // US-503: 記録を CSV で書き出す(表計算ソフト・共有・印刷向け)。
  // JSON(復元用)とは別物なので lastExportDate は更新しない(バックアップ扱いにしない)。
  const handleExportCsv = useCallback(() => {
    downloadLogsCsv(loadCareState().logs);
  }, []);

  // ×で取り消す。**保存できてから画面を変える**(2026-09-14 /hci-check 候補 #1・#5)。
  // 以前は画面から先に消し、保存に失敗すると「消えたように見えて、実は残っている」状態になっていた。
  // 確認は挟まず、取り消した直後に「元に戻す」を出す(10秒ルール)。
  const handleDeleteLog = useCallback(
    (logId: string) => {
      const state = loadCareState();
      const removed = state.logs.find((log) => log.id === logId);
      // 先の操作が済んでいれば「元に戻す」を残す。他タブの変更は購読側が反映する。
      if (!removed) return;
      const nextLogs = removeLog(state.logs, logId);
      const today = getTodayDate();
      const { todayPoints: nextTodayPoints } = recalcTodayStats(nextLogs, today);

      const ok = saveWithPendingDeletion(logId, () => saveCareState({
        ...state,
        logs: nextLogs,
        user: {
          ...state.user,
          todayPoints: nextTodayPoints,
        },
      }));
      if (!ok) {
        setViewState((current) => ({
          ...current,
          logNotice: "取り消しできませんでした。記録はそのまま残っています。",
        }));
        return;
      }

      setViewState((current) => ({
        ...current,
        allLogs: nextLogs,
        totalLogCount: nextLogs.length,
        logs: nextLogs.filter((log) => log.date === today),
        recentDays: getRecentDaySummaries(nextLogs, 7, today, state.goodThingsHistory),
        lastRemovedLog: removed,
        logNotice: "",
      }));
      // クラウドに控えていた分も消す(候補 #3)。通信できなければ控えを残し、次の同期で消す。
      void flushPendingCloudDeletes(deleteCloudEntry).catch(() => undefined);
    },
    [setViewState],
  );

  const handleUndoRemoveLog = useCallback(() => {
    if (!lastRemovedLog) {
      return;
    }
    const state = loadCareState();
    if (state.logs.some(log => log.id === lastRemovedLog.id)) return;
    const nextLogs = restoreLog(state.logs, lastRemovedLog);
    const today = getTodayDate();
    const { todayPoints: nextTodayPoints } = recalcTodayStats(nextLogs, today);
    const ok = saveCareState({
      ...state,
      logs: nextLogs,
      user: { ...state.user, todayPoints: nextTodayPoints },
    });
    if (!ok) {
      setViewState((current) => ({
        ...current,
        logNotice: "元に戻せませんでした。端末の空き容量をご確認のうえ、もう一度お試しください。",
      }));
      return;
    }
    // 戻した記録は消しに行かない。すでにクラウドから消えていれば控え直す(候補 #3)。
    unmarkDeletedForCloud(lastRemovedLog.id);
    void backupCareLogs([lastRemovedLog], { auto: true, partial: true }).catch(() => undefined);
    setViewState((current) => ({
      ...current,
      allLogs: nextLogs,
      totalLogCount: nextLogs.length,
      logs: nextLogs.filter((log) => log.date === today),
      recentDays: getRecentDaySummaries(nextLogs, 7, today, state.goodThingsHistory),
      lastRemovedLog: null,
      logNotice: "",
    }));
  }, [lastRemovedLog, setViewState]);

  // T42: 全削除フローのハンドラ群。
  const handleShowResetConfirm = useCallback(() => {
    setViewState((current) => ({ ...current, showResetConfirm: true, resetCompleted: false, resetFailed: false }));
  }, [setViewState]);

  const handleCancelReset = useCallback(() => {
    setViewState((current) => ({ ...current, showResetConfirm: false }));
  }, [setViewState]);

  // エクスポート後に確認カードを閉じず、削除に進めるようにする。
  // エクスポート自体は handleExport を再利用するが、カードはそのまま残す。
  const handleExportFromResetCard = useCallback(() => {
    handleExport();
    // exportReminderDismissed を true にしても showResetConfirm は維持する。
    setViewState((current) => ({ ...current, exportReminderDismissed: true }));
  }, [handleExport, setViewState]);

  const handleConfirmReset = useCallback(() => {
    const ok = resetCareState();
    if (ok) {
      // 記録が無くなったので、持ち主・最後に控えた日時・止めた状態も忘れる(クラウド控え #1)。
      clearCloudState();
      // 削除成功: 画面を初期状態に近い表示へ切り替え、完了メッセージを表示する。
      setViewState({
        ...serverReflectionViewState,
        resetCompleted: true,
      });
    } else {
      // 削除失敗: 画面は継続(T31 の saveFailed パターンと同様)。
      setViewState((current) => ({ ...current, showResetConfirm: false, resetFailed: true }));
    }
  }, [setViewState]);

  return (
    <Layout>
      <div className="space-y-4">
        {saveFailed && (
          <section className="rounded-[28px] border border-stone-200 bg-stone-50/80 p-4 shadow-sm">
            <p className="text-base leading-6 text-stone-600">
              記録を保存できませんでした。端末の空き容量をご確認ください。今日の記録はこのままご利用いただけます。
            </p>
            <button
              type="button"
              onClick={dismissSaveFailedNotice}
              className="mt-3 min-h-[44px] rounded-full bg-stone-100 px-3 py-1.5 text-sm font-semibold text-stone-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2"
            >
              わかりました
            </button>
          </section>
        )}

        {resetFailed && (
          <section className="rounded-[28px] border border-stone-200 bg-stone-50/80 p-4 shadow-sm">
            <p className="text-base leading-6 text-stone-600">
              削除ができませんでした。端末の設定をご確認ください。記録はそのままです。
            </p>
            <button
              type="button"
              onClick={() => setViewState((current) => ({ ...current, resetFailed: false }))}
              className="mt-3 min-h-[44px] rounded-full bg-stone-100 px-3 py-1.5 text-sm font-semibold text-stone-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2"
            >
              わかりました
            </button>
          </section>
        )}

        {resetCompleted && (
          <section className="rounded-[28px] border border-stone-200 bg-stone-50/80 p-4 shadow-sm">
            <p className="text-base leading-6 text-stone-600">
              まっさらになりました。これまでの時間は、ちゃんとあなたのものです。
            </p>
          </section>
        )}

        {showBackupReminder && (
          <BackupReminderCard
            onDismiss={dismissExportReminder}
            onExport={() => {
              handleExport();
            }}
          />
        )}

        {logNotice && (
          <section aria-live="polite" className="rounded-[28px] border border-stone-200 bg-stone-50/80 p-4 shadow-sm">
            <p className="text-base leading-6 text-stone-600">{logNotice}</p>
            <button
              type="button"
              onClick={() => setViewState((current) => ({ ...current, logNotice: "" }))}
              className="mt-3 min-h-[44px] rounded-full bg-stone-100 px-3 py-1.5 text-sm font-semibold text-stone-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2"
            >
              わかりました
            </button>
          </section>
        )}

        {lastRemovedLog && (
          <UndoNotice
            message={`「${lastRemovedLog.title}」の記録を取り消しました。`}
            onUndo={() => runChange(handleUndoRemoveLog)}
          />
        )}

        <section className="rounded-[28px] border border-stone-200 bg-white/80 p-4 shadow-sm">
          <p className="text-sm text-stone-500">今日やったこと</p>
          <div className="mt-3 space-y-2">
            {logs.length === 0 ? (
              <p className="text-base text-stone-600">今日の記録はまだありません。小さな一歩でも大丈夫です。</p>
            ) : (
              logs.map((log) => (
                <div key={log.id} className="relative flex items-center rounded-2xl bg-stone-50 px-3 py-3 pr-12 text-sm text-stone-700">
                  <div className="flex-1">
                    <span>{log.title}</span>
                    {formatLogWhen(log.completedAt, log.date) ? (
                      <span className="mt-0.5 block text-xs text-stone-600">{formatLogWhen(log.completedAt, log.date)}</span>
                    ) : null}
                  </div>
                  <span className="ml-2 text-amber-700">+{log.points}pt</span>
                  <button
                    type="button"
                    onClick={() => runChange(() => handleDeleteLog(log.id))}
                    aria-label={`${log.title}の記録を取り消す`}
                    className="absolute right-1 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full text-stone-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2 hover:text-stone-800"
                  >
                    ×
                  </button>
                </div>
              ))
            )}
          </div>
        </section>

        <section className="rounded-[28px] border border-amber-100 bg-amber-50/80 p-4 shadow-sm">
          <p className="text-sm text-stone-500">今日の合計ポイント</p>
          <p className="mt-2 text-4xl font-semibold text-amber-700">{totalPoints}pt</p>
        </section>

        <EncouragementCard
          title="今日のまとめ"
          body={getTodaySummaryBody(logs)}
        />

        <section className="rounded-[28px] border border-stone-200 bg-white/80 p-4 shadow-sm">
          <h2 className="text-lg font-semibold text-stone-800">ここ7日間のあゆみ</h2>
          {recentDays.length === 0 ? (
            <p className="mt-3 text-base leading-6 text-stone-600">
              これからの記録が、ここに少しずつ残っていきます。今日の分だけで十分です。
            </p>
          ) : (
            <>
              <p className="mt-1 text-base text-stone-500">日をタップすると、その日の記録を見られます。</p>
              <div className="mt-3 space-y-2">
                {recentDays.map((day) => {
                  const expanded = expandedDate === day.date;
                  return (
                    <div key={day.date}>
                      <button
                        type="button"
                        onClick={() => toggleDay(day.date)}
                        aria-expanded={expanded}
                        className="flex w-full items-center justify-between rounded-2xl bg-stone-50 px-3 py-3 text-left text-sm text-stone-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2"
                      >
                        <span>
                          {day.label}
                          <span className="ml-2 text-xs text-stone-600">{expanded ? "とじる" : "ひらく"}</span>
                        </span>
                        <span>
                          {day.completedTasks > 0 ? (
                            <>{day.completedTasks}件の支え<span className="ml-2 text-amber-700">+{day.totalPoints}pt</span></>
                          ) : "よかったこと"}
                        </span>
                      </button>
                      {expanded ? (
                        <div className="mt-2 space-y-2 pl-3">
                          {day.goodThings.length > 0 && (
                            <div className="rounded-2xl bg-amber-50 px-3 py-2 text-sm text-stone-700">
                              <p className="font-semibold">この日のよかったこと</p>
                              <ul className="mt-1 list-inside list-disc">
                                {day.goodThings.map((item, index) => <li key={index}>{item}</li>)}
                              </ul>
                            </div>
                          )}
                          {expandedLogs.map((log) => (
                            <div key={log.id} className="flex items-center rounded-2xl bg-white px-3 py-2 text-sm text-stone-700">
                              <div className="flex-1">
                                <span>{log.title}</span>
                                {formatLogWhen(log.completedAt, log.date) ? (
                                  <span className="mt-0.5 block text-xs text-stone-600">{formatLogWhen(log.completedAt, log.date)}</span>
                                ) : null}
                              </div>
                              <span className="ml-2 text-amber-700">+{log.points}pt</span>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </section>

        <section className="rounded-[28px] border border-stone-200 bg-white/80 p-4 shadow-sm">
          <h2 className="text-lg font-semibold text-stone-800">今日のよかったこと</h2>
          <p className="mt-1 text-base text-stone-600">小さなことでも、ちゃんと残しておきましょう。</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {goodThingOptions.map((option) => {
              const active = goodThings.includes(option);
              return (
                <button
                  key={option}
                  type="button"
                  onClick={() => handleGoodThingToggle(option)}
                  className={`min-h-[44px] rounded-full px-3 py-2 text-sm ${
                    active ? "bg-amber-500 text-white" : "bg-stone-100 text-stone-700"
                  }`}
                >
                  {option}
                </button>
              );
            })}
          </div>
        </section>

        <section className="rounded-[28px] border border-stone-200 bg-white/80 p-4 shadow-sm">
          <label className="text-sm font-semibold text-stone-800" htmlFor="reflection-note">
            今日のひとこと
          </label>
          <textarea
            id="reflection-note"
            value={note}
            onChange={(event) => handleNoteChange(event.target.value)}
            rows={4}
            className="mt-3 w-full rounded-2xl border border-stone-200 bg-stone-50 px-3 py-3 text-base text-stone-700 outline-none focus-visible:ring-2 focus-visible:ring-amber-500"
            placeholder="今日の気持ちや小さなできごとを書いてみましょう。"
          />
        </section>

        <section className="rounded-[28px] border border-stone-200 bg-white/80 p-4 shadow-sm">
          <h2 className="text-base font-semibold text-stone-700">自分の記録を手元に残す</h2>
          <p className="mt-2 text-base leading-6 text-stone-600">
            これまでの記録は、いつでも手元に持ち出せます。
          </p>
          <p className="mt-1 text-base leading-6 text-stone-500">
            このファイルはあなたの端末に保存されるだけで、どこにも送信されません。
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={handleExport}
              className="min-h-[44px] rounded-full bg-stone-100 px-4 py-2 text-sm text-stone-700 hover:bg-stone-200 active:bg-stone-300"
            >
              自分の記録を保存する（JSON）
            </button>
            <button
              type="button"
              onClick={handleExportCsv}
              className="min-h-[44px] rounded-full bg-stone-100 px-4 py-2 text-sm text-stone-700 hover:bg-stone-200 active:bg-stone-300"
            >
              表計算ソフト用に書き出す（CSV）
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="min-h-[44px] rounded-full bg-stone-100 px-4 py-2 text-sm text-stone-700 hover:bg-stone-200 active:bg-stone-300"
            >
              記録を読み込む
            </button>
          </div>
          <p className="mt-2 text-base leading-6 text-stone-500">
            別の端末で書き出したファイルを選ぶと、今ある記録に足す形で読み込みます。今の記録が消えることはありません。
          </p>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            onChange={handleImportFile}
            className="hidden"
          />
          {importMessage ? (
            <p className="mt-3 rounded-2xl bg-amber-50 px-3 py-3 text-base leading-6 text-stone-700">
              {importMessage}
            </p>
          ) : null}

          {!showResetConfirm && !resetCompleted && (
            <div className="mt-4 border-t border-stone-100 pt-4">
              <button
                type="button"
                onClick={handleShowResetConfirm}
                aria-label="すべての記録を削除する"
                className="min-h-[44px] rounded-full px-3 py-1.5 text-sm text-stone-600 underline-offset-2 hover:text-stone-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2"
              >
                すべての記録を削除する
              </button>
            </div>
          )}
        </section>

        <CloudBackupCard
          onBackup={handleCloudBackup}
          onRestore={handleCloudRestore}
          retryRestore={retryRestore}
          message={cloudMessage}
          busy={cloudBusy}
        />

        <FeedbackWidget />

        {showResetConfirm && (
          <ResetDataCard
            onCancel={handleCancelReset}
            onExport={handleExportFromResetCard}
            onConfirmReset={handleConfirmReset}
          />
        )}
      </div>
    </Layout>
  );
}
