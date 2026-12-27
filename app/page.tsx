"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";
import Link from "next/link";
import { changeLogs, watchCareState } from "@/lib/logChanges";
import Layout from "@/components/Layout";
import AuthPanel from "@/components/AuthPanel";
import EnergySelector from "@/components/EnergySelector";
import EncouragementCard from "@/components/EncouragementCard";
import StatCard from "@/components/StatCard";
import OnboardingCard from "@/components/OnboardingCard";
import RestModeCard from "@/components/RestModeCard";
import SupportNudgeCard from "@/components/SupportNudgeCard";
import UndoNotice from "@/components/UndoNotice";
import { getEncouragementMessage } from "@/lib/messages";
import { loadCareState, loadCareStateWithReport, saveCareState } from "@/lib/storage";
import { useHydratedState } from "@/lib/useHydratedState";
import { recordDailyEnergy, shouldShowSupportNudge } from "@/lib/support";
import { SYNC_EVENT_NAME } from "@/lib/sync";
import { getTodayDate, formatLogWhen } from "@/lib/date";
import { removeLog, recalcTodayStats, restoreLog } from "@/lib/logs";
import { backupCareLogs, deleteCloudEntry } from "@/lib/api";
import { flushPendingCloudDeletes, saveWithPendingDeletion, unmarkDeletedForCloud } from "@/lib/cloudDeletes";
import type { CareLog, DailyEnergy, EnergyLevel } from "@/lib/types";

interface HomeViewState {
  energyLevel: EnergyLevel;
  todayPoints: number;
  completedCount: number;
  profileName: string;
  latestTaskTitle: string;
  restMode: boolean;
  todayLogs: CareLog[];
  justExitedRestMode: boolean;
  dataRecovered: boolean;
  // 保存失敗の通知を表示するかどうか。
  saveFailed: boolean;
  energyHistory: DailyEnergy[];
  // 相談窓口カードの throttle 判定に使う「読み込み時点の」最終表示日。
  // セッション中は更新しない。表示中に今日へ書き換えるとカードが即座に
  // 消えてしまうため、スナップショットとして固定する。
  supportNudgeLastShownAtLoad: string;
  supportNudgeDismissed: boolean;
  onboardingShown: boolean;
  // ×で取り消した直前の記録(元に戻す用)。2026-09-14 /hci-check 候補 #1。
  lastRemovedLog: CareLog | null;
  // 取り消し・元に戻すに失敗したときの知らせ。空文字なら出さない。
  logNotice: string;
}

// サーバー/クライアント初回描画で使う既定状態。localStorage を読まない。
// 空データでもカードの骨組みがそのまま出る形にして、ちらつきを最小化する。
const serverHomeViewState: HomeViewState = {
  energyLevel: "normal",
  todayPoints: 0,
  completedCount: 0,
  profileName: "あなた",
  latestTaskTitle: "",
  restMode: false,
  todayLogs: [],
  justExitedRestMode: false,
  dataRecovered: false,
  saveFailed: false,
  energyHistory: [],
  supportNudgeLastShownAtLoad: "",
  supportNudgeDismissed: false,
  // 初回描画ではオンボーディングカードを出さない(実データ読み込み後に判定する)。
  // 未読み込みの一瞬にカードを出してからすぐ消すと、逆にちらついて見えるため。
  onboardingShown: true,
  lastRemovedLog: null,
  logNotice: "",
};

function loadHomeViewState(): HomeViewState {
  const { state, recovered } = loadCareStateWithReport();
  const todayLogs = state.logs.filter((log) => log.date === getTodayDate());

  return {
    energyLevel: state.user.energyLevel,
    todayPoints: todayLogs.reduce((sum, log) => sum + log.points, 0),
    completedCount: todayLogs.length,
    profileName: state.user.name || "あなた",
    latestTaskTitle: todayLogs.at(-1)?.title ?? "",
    restMode: state.user.restMode ?? false,
    todayLogs,
    justExitedRestMode: false,
    dataRecovered: recovered,
    saveFailed: false,
    energyHistory: state.energyHistory,
    supportNudgeLastShownAtLoad: state.supportNudgeLastShown,
    supportNudgeDismissed: false,
    onboardingShown: state.onboardingShown,
    lastRemovedLog: null,
    logNotice: "",
  };
}

export default function HomePage() {
  const [viewState, setViewState] = useHydratedState<HomeViewState>(
    serverHomeViewState,
    loadHomeViewState,
  );
  useEffect(() => watchCareState((cleared) => {
    const latest = loadHomeViewState();
    setViewState((current) => ({
      ...current,
      ...latest,
      supportNudgeDismissed: current.supportNudgeDismissed,
      lastRemovedLog: !cleared && current.lastRemovedLog &&
        !latest.todayLogs.some(log => log.id === current.lastRemovedLog?.id)
        ? current.lastRemovedLog : null,
      logNotice: "",
    }));
  }), [setViewState]);

  const runChange = useCallback((change: () => void) => {
    void changeLogs(change, () => setViewState(current => ({
      ...current, logNotice: "記録を変更できませんでした。もう一度お試しください。",
    })));
  }, [setViewState]);
  const {
    energyLevel,
    todayPoints,
    completedCount,
    profileName,
    latestTaskTitle,
    restMode,
    todayLogs,
    justExitedRestMode,
    dataRecovered,
    saveFailed,
    energyHistory,
    supportNudgeLastShownAtLoad,
    supportNudgeDismissed,
    onboardingShown,
    lastRemovedLog,
    logNotice,
  } = viewState;

  // サインイン時の背景同期(Phase B)でクラウドの記録が復元されたら、
  // 表示中のホーム(今日の記録・ポイント)を最新化する。イベントコールバック内の
  // setState なので react-hooks/set-state-in-effect には該当しない。
  useEffect(() => {
    const onSynced = () => setViewState(loadHomeViewState());
    window.addEventListener(SYNC_EVENT_NAME, onSynced);
    return () => window.removeEventListener(SYNC_EVENT_NAME, onSynced);
  }, [setViewState]);

  const dismissRecoveryNotice = useCallback(() => {
    setViewState((current) => ({ ...current, dataRecovered: false }));
  }, [setViewState]);

  const dismissSaveFailedNotice = useCallback(() => {
    setViewState((current) => ({ ...current, saveFailed: false }));
  }, [setViewState]);

  // 連続 low + throttle を満たすときだけ相談窓口カードを出す。
  const showSupportNudge = useMemo(
    () =>
      !supportNudgeDismissed &&
      shouldShowSupportNudge(
        { energyHistory, supportNudgeLastShown: supportNudgeLastShownAtLoad },
        getTodayDate(),
      ),
    [supportNudgeDismissed, energyHistory, supportNudgeLastShownAtLoad],
  );

  // カードを表示したら「最終表示日=今日」を保存し、数日は再表示しない。
  // 保存しても supportNudgeLastShownAtLoad(スナップショット)は変えないので、
  // このセッションの表示は消えない。1度だけ保存する。
  // 保存失敗は throttle 用の副作用なので、失敗通知は出さない(記録操作ではない)。
  const nudgePersistedRef = useRef(false);
  useEffect(() => {
    if (showSupportNudge && !nudgePersistedRef.current) {
      nudgePersistedRef.current = true;
      const state = loadCareState();
      saveCareState({ ...state, supportNudgeLastShown: getTodayDate() });
    }
  }, [showSupportNudge]);

  const dismissSupportNudge = useCallback(() => {
    setViewState((current) => ({ ...current, supportNudgeDismissed: true }));
  }, [setViewState]);

  const handleOnboardingStart = useCallback(() => {
    setViewState((current) => ({ ...current, onboardingShown: true }));
    const state = loadCareState();
    const ok = saveCareState({ ...state, onboardingShown: true });
    if (!ok) {
      setViewState((current) => ({ ...current, saveFailed: true }));
    }
  }, [setViewState]);

  const message = useMemo(
    () => getEncouragementMessage(energyLevel, todayPoints, completedCount, latestTaskTitle),
    [energyLevel, todayPoints, completedCount, latestTaskTitle],
  );

  const handleEnergyChange = useCallback(
    (value: EnergyLevel) => {
      const state = loadCareState();
      const today = getTodayDate();
      // 今日のエネルギーレベルを日別履歴に記録する(同日は上書き)。
      // これが「low が続いたら相談窓口をそっと出す」判定の元データになる。
      const nextEnergyHistory = recordDailyEnergy(state.energyHistory, today, value);
      setViewState((current) => ({
        ...current,
        energyLevel: value,
        energyHistory: nextEnergyHistory,
      }));
      const ok = saveCareState({
        ...state,
        user: {
          ...state.user,
          energyLevel: value,
          todayPoints,
          lastActiveDate: today,
        },
        energyHistory: nextEnergyHistory,
      });
      if (!ok) {
        setViewState((current) => ({ ...current, saveFailed: true }));
      }
    },
    [todayPoints, setViewState],
  );

  const handleProfileNameChange = useCallback((value: string) => {
    setViewState((current) => ({ ...current, profileName: value }));
    const state = loadCareState();
    const ok = saveCareState({
      ...state,
      user: {
        ...state.user,
        name: value || "あなた",
      },
    });
    if (!ok) {
      setViewState((current) => ({ ...current, saveFailed: true }));
    }
  }, [setViewState]);

  const handleEnterRestMode = useCallback(() => {
    setViewState((current) => ({
      ...current,
      restMode: true,
      justExitedRestMode: false,
    }));
    const state = loadCareState();
    const ok = saveCareState({
      ...state,
      user: { ...state.user, restMode: true },
    });
    if (!ok) {
      setViewState((current) => ({ ...current, saveFailed: true }));
    }
  }, [setViewState]);

  const handleExitRestMode = useCallback(() => {
    setViewState((current) => ({
      ...current,
      restMode: false,
      justExitedRestMode: true,
    }));
    const state = loadCareState();
    const ok = saveCareState({
      ...state,
      user: { ...state.user, restMode: false },
    });
    if (!ok) {
      setViewState((current) => ({ ...current, saveFailed: true }));
    }
  }, [setViewState]);

  // ×で取り消す。**保存できてから画面を変える**(2026-09-14 /hci-check 候補 #1・#5)。
  // 確認は挟まず、取り消した直後に「元に戻す」を出す(10秒ルール)。
  const handleDeleteLog = useCallback(
    (logId: string) => {
      const state = loadCareState();
      const removed = state.logs.find((log) => log.id === logId);
      // 先の操作が済んでいれば「元に戻す」を残す。他タブの変更は購読側が反映する。
      if (!removed) return;
      const nextLogs = removeLog(state.logs, logId);
      const today = getTodayDate();
      const { todayPoints: nextTodayPoints, completedCount: nextCompletedCount } =
        recalcTodayStats(nextLogs, today);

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

      const nextTodayLogs = nextLogs.filter((log) => log.date === today);
      setViewState((current) => ({
        ...current,
        todayLogs: nextTodayLogs,
        todayPoints: nextTodayPoints,
        completedCount: nextCompletedCount,
        latestTaskTitle: nextTodayLogs.at(-1)?.title ?? "",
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
    const { todayPoints: nextTodayPoints, completedCount: nextCompletedCount } =
      recalcTodayStats(nextLogs, today);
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
    // 止めている間や、別のアカウントの記録がある端末では送らない(クラウド控え #1・#4)。
    void backupCareLogs([lastRemovedLog], { auto: true, partial: true }).catch(() => undefined);
    const nextTodayLogs = nextLogs.filter((log) => log.date === today);
    setViewState((current) => ({
      ...current,
      todayLogs: nextTodayLogs,
      todayPoints: nextTodayPoints,
      completedCount: nextCompletedCount,
      latestTaskTitle: nextTodayLogs.at(-1)?.title ?? "",
      lastRemovedLog: null,
      logNotice: "",
    }));
  }, [lastRemovedLog, setViewState]);

  if (restMode) {
    return (
      <Layout>
        <div className="space-y-4">
          <RestModeCard onExit={handleExitRestMode} />
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      <div className="space-y-4">
        {!onboardingShown && <OnboardingCard onStart={handleOnboardingStart} />}

        {dataRecovered && (
          <section className="rounded-[28px] border border-stone-200 bg-stone-50/80 p-4 shadow-sm">
            <p className="text-base leading-6 text-stone-600">
              一部のデータを読み込めなかったため、整えて復元しました。これまでの記録はちゃんと残っています。
            </p>
            <button
              type="button"
              onClick={dismissRecoveryNotice}
              className="mt-3 min-h-[44px] rounded-full bg-stone-100 px-3 py-1.5 text-sm font-semibold text-stone-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2"
            >
              わかりました
            </button>
          </section>
        )}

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

        {justExitedRestMode && (
          <section className="rounded-[28px] border border-amber-100 bg-amber-50/80 p-4 shadow-sm">
            <p className="text-base leading-6 text-amber-700">
              おかえりなさい。今日もここにいてくれてありがとう。
            </p>
          </section>
        )}

        {showSupportNudge && <SupportNudgeCard onDismiss={dismissSupportNudge} />}

        <Link
          href="/quest"
          className="flex min-h-[52px] items-center justify-center rounded-[24px] bg-stone-800 px-4 py-3 text-sm font-semibold text-white shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2"
        >
          今日の介護を記録する
        </Link>

        <section className="rounded-[28px] border border-amber-100 bg-white/80 p-4 shadow-sm">
          <p className="text-sm text-stone-500">今日の自分のポイント</p>
          <p className="mt-2 text-4xl font-semibold text-amber-700">{todayPoints}pt</p>
          <p className="mt-2 text-base text-stone-600">{completedCount}件の介護を記録しました。</p>
        </section>

        <EncouragementCard title="今日のひとこと" body={message} />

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
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-stone-800">今日の記録</h2>
              <p className="mt-1 text-base text-stone-600">今日やったことを、ゆっくり見返せます。</p>
            </div>
            <button
              type="button"
              onClick={handleEnterRestMode}
              className="min-h-[44px] rounded-full bg-stone-100 px-3 py-2 text-sm font-semibold text-stone-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2"
            >
              今日は無理しない
            </button>
          </div>

          {todayLogs.length === 0 ? (
            <p className="mt-3 text-base text-stone-600">まだ記録はありません。小さな一歩でも大丈夫です。</p>
          ) : (
            <div className="mt-3 space-y-2">
              {todayLogs.map((log) => (
                <div key={log.id} className="relative flex items-center rounded-2xl bg-stone-50 px-3 py-2 pr-12 text-sm text-stone-700">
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
              ))}
            </div>
          )}
        </section>

        <AuthPanel />

        <section className="rounded-[28px] border border-stone-200 bg-white/80 p-4 shadow-sm">
          <label htmlFor="profile-name" className="text-lg font-semibold text-stone-800">
            プロフィール
          </label>
          <p className="mt-1 text-base text-stone-600">名前を入れて、今日の記録にひとつの安心を添えましょう。</p>
          <input
            id="profile-name"
            value={profileName}
            onChange={(event) => handleProfileNameChange(event.target.value)}
            className="mt-3 w-full rounded-2xl border border-stone-200 bg-stone-50 px-3 py-3 text-base text-stone-700 outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2"
            placeholder="あなたの名前"
          />
        </section>

        <section className="rounded-[28px] border border-stone-200 bg-white/80 p-4 shadow-sm">
          <h2 className="text-lg font-semibold text-stone-800">エネルギーレベル</h2>
          <p className="mt-1 text-base text-stone-600">今日の気分に合わせて選びましょう。</p>
          <div className="mt-3">
            <EnergySelector value={energyLevel} onChange={handleEnergyChange} />
          </div>
        </section>

        <div className="grid grid-cols-2 gap-3">
          <StatCard label="今日の達成" value={completedCount} accent="text-amber-700" />
          <StatCard
            label="今日の気持ち"
            value={energyLevel === "low" ? "ゆっくり" : energyLevel === "normal" ? "ふつう" : "やる気"}
            accent="text-stone-800"
          />
        </div>

        {/* 読みもの検索の入口。**主目的（記録）と競合させない。**
            ホーム上部に検索窓を置くと「まず調べる場所」に見えてしまう。
            記録のボタンの下に、1行だけ置く。
            置き場所を作った理由: 機能を /about の中に入れたが、
            **About を開く人はほとんどいない**（ナビの一番端で、さらにスクロールの先）。 */}
        <Link
          href="/about#question-finder"
          className="flex min-h-[44px] items-center justify-center py-2 text-center text-sm text-stone-600 underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2"
        >
          介護のことで調べたいことがあれば
        </Link>
      </div>
    </Layout>
  );
}
