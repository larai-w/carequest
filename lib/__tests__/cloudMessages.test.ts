import { describe, it, expect } from "vitest";
import {
  backupStatusMessage,
  cloudDeletedMessage,
  lastBackupLine,
  signInSyncMessage,
} from "@/lib/cloudMessages";

// クラウド控えの知らせ(2026-09-14 /hci-check「クラウド控え」)。
// 「試みた」を「できた」と同じ言い方にしない。

const base = { skipped: false, restoredCount: 0, backedUp: false, backupTotal: 0, paused: false, blocked: null } as const;

describe("signInSyncMessage(#2)", () => {
  it("控えられたときだけ「控えました」と言う", () => {
    expect(signInSyncMessage({ ...base, backedUp: true, backupTotal: 3 })).toBe("記録をクラウドに控えました。");
  });

  it("控えられなかったら、成功と違う言い方で、記録が端末に残っていると言う", () => {
    const message = signInSyncMessage({ ...base, backedUp: false, backupTotal: 3 });
    expect(message).not.toContain("控えました");
    expect(message).toContain("控えられませんでした");
    expect(message).toContain("この端末に残っています");
  });

  it("記録が0件なら「控えました」と言わない", () => {
    const message = signInSyncMessage({ ...base, backupTotal: 0 });
    expect(message).not.toContain("控えました");
    expect(message).toContain("まだありません");
  });

  it("読み込んだが控えられなかったら、両方を事実どおりに言う", () => {
    const message = signInSyncMessage({ ...base, restoredCount: 2, backedUp: false, backupTotal: 5 });
    expect(message).toContain("2件の記録を読み込みました");
    expect(message).toContain("控えられませんでした");
  });

  it("読み込んで控えられたら、両方を言う", () => {
    expect(signInSyncMessage({ ...base, restoredCount: 2, backedUp: true, backupTotal: 5 })).toBe(
      "クラウドから2件の記録を読み込み、クラウドに控えました。",
    );
  });

  it("自動で控えるのを止めているなら、そう言う(#4)", () => {
    const message = signInSyncMessage({ ...base, paused: true, backupTotal: 3 });
    expect(message).toContain("止めています");
    expect(message).not.toContain("控えました");
  });

  it("別のアカウントの記録がある端末では、止めたことを言う(#1)", () => {
    const message = signInSyncMessage({ ...base, blocked: "other-account" });
    expect(message).toContain("別のアカウント");
    expect(message).toContain("止めました");
  });

  it("誰のログインか確かめられなかったときも、止めたことを言う(#1)", () => {
    expect(signInSyncMessage({ ...base, blocked: "unknown" })).toContain("止めました");
  });
});

describe("signInSyncMessage と通信できないとき", () => {
  it("読み込めなかったときは、空や完了とせず、やり直す場所を伝える", () => {
    const message = signInSyncMessage({ ...base, restoreIssue: "failed" });
    expect(message).toContain("読み込めませんでした");
    expect(message).toContain("クラウドと同期する");
    expect(message).not.toMatch(/0件|まだありません|完了|控えました|切れ/);
  });

  it("控えの成功と読み込みの失敗を両方伝える", () => {
    const message = signInSyncMessage({ ...base, restoreIssue: "failed", backedUp: true, backupTotal: 1 });
    expect(message).toContain("読み込めませんでした");
    expect(message).toContain("控えました");
  });

  it("一部だけ読み込めても完了にしない", () => {
    const message = signInSyncMessage({ ...base, restoreIssue: "partial", restoredCount: 1, paused: true });
    expect(message).toContain("1件");
    expect(message).toContain("一部");
    expect(message).toContain("止めています");
    expect(message).not.toMatch(/完了|控えました/);
  });

  it("ログインを確認できなくても、切れたとは決めつけない", () => {
    const message = signInSyncMessage({ ...base, blocked: "auth-unconfirmed" });
    expect(message).toContain("ログインを確かめられません");
    expect(message).not.toMatch(/切れ|控えました|まだありません/);
  });

  it("ログインが切れたとは言わず、通信できなかったと言う", () => {
    const message = signInSyncMessage({ ...base, blocked: "unreachable" });
    expect(message).toContain("通信");
    expect(message).toContain("この端末に残っています");
    expect(message).not.toContain("切れ");
    expect(message).not.toContain("控えました");
  });
});

// 2026-09-14 /hci-check「直した後」#4: 止めた状態を、記録するたびに目に入る場所で言う。
describe("AUTO_BACKUP_PAUSED_NOTE(直した後 #4)", () => {
  it("止めていることと、再開する場所を言う", async () => {
    const { AUTO_BACKUP_PAUSED_NOTE } = await import("@/lib/cloudMessages");
    expect(AUTO_BACKUP_PAUSED_NOTE).toContain("自動でクラウドへ控えるのは止めています");
    expect(AUTO_BACKUP_PAUSED_NOTE).toContain("ふりかえり");
    expect(AUTO_BACKUP_PAUSED_NOTE).toContain("クラウドにバックアップ");
  });
});

// 2026-09-14 /hci-check「直した後」#8: 控えが止まる・届かなかった知らせは、ページ下の小さい文字だけにしない。
describe("backupNeedsAttention(直した後 #8)", () => {
  it("通信できない・別のアカウント・送れなかった分があるときは true", async () => {
    const { backupNeedsAttention } = await import("@/lib/cloudMessages");
    expect(backupNeedsAttention({ skipped: true, reason: "unreachable" })).toBe(true);
    expect(backupNeedsAttention({ skipped: true, reason: "other-account" })).toBe(true);
    expect(backupNeedsAttention({ skipped: false, total: 2, succeeded: 1, failed: 1 })).toBe(true);
    expect(backupNeedsAttention({ skipped: false, total: 2, succeeded: 0, failed: 2 })).toBe(true);
  });

  it("成功・未ログイン・止めている(確認カードで別に言う)ときは false", async () => {
    const { backupNeedsAttention } = await import("@/lib/cloudMessages");
    expect(backupNeedsAttention({ skipped: false, total: 2, succeeded: 2, failed: 0 })).toBe(false);
    expect(backupNeedsAttention({ skipped: true })).toBe(false);
    expect(backupNeedsAttention({ skipped: true, reason: "paused" })).toBe(false);
  });
});

describe("cloudDeletedMessage(#4)", () => {
  it("成功したら、自動で控えるのも止めたことと、再開のしかたを言う", () => {
    const message = cloudDeletedMessage(true);
    expect(message).toContain("クラウドの記録を削除しました");
    expect(message).toContain("この端末の記録は残っています");
    expect(message).toContain("自動でクラウドへ控えるのも止めました");
    expect(message).toContain("クラウドにバックアップ");
  });

  it("失敗したら、削除したとは言わない", () => {
    expect(cloudDeletedMessage(false)).not.toContain("削除しました");
  });
});

describe("lastBackupLine(#3)", () => {
  it("まだ控えていなければ、そう言う", () => {
    expect(lastBackupLine(null, false)).toBe("この端末から、まだクラウドへ控えていません。");
  });

  it("最後に控えた日時を、端末の時刻で言う", () => {
    const iso = new Date(2026, 8, 14, 14, 5).toISOString();
    expect(lastBackupLine(iso, false)).toBe("この端末から最後にクラウドへ控えたのは 9月14日 14:05 です。");
  });

  it("止めているなら、そのことも言う", () => {
    const iso = new Date(2026, 8, 14, 9, 30).toISOString();
    const line = lastBackupLine(iso, true);
    expect(line).toContain("9月14日 9:30");
    expect(line).toContain("自動でクラウドへ控えるのは止めています");
  });

  it("日時が読めなければ「まだ」と同じ扱い", () => {
    expect(lastBackupLine("not-a-date", false)).toBe("この端末から、まだクラウドへ控えていません。");
  });
});

describe("backupStatusMessage", () => {
  it("手動で未ログインなら、ログインで控えられると言う(ログインに統一 #8)", () => {
    const message = backupStatusMessage({ skipped: true }, "manual");
    expect(message).toContain("ログイン");
    expect(message).not.toContain("サインイン");
  });

  it("自動で未ログイン・止めているときは何も言わない", () => {
    expect(backupStatusMessage({ skipped: true }, "auto")).toBe("");
    expect(backupStatusMessage({ skipped: true, reason: "paused" }, "auto")).toBe("");
  });

  it("別のアカウントの記録がある端末では、止めたことと確かめる場所を言う(#1)", () => {
    const message = backupStatusMessage({ skipped: true, reason: "other-account" }, "auto");
    expect(message).toContain("別のアカウント");
    expect(message).toContain("アカウント");
  });

  it("成功・一部・失敗を言い分ける", () => {
    expect(backupStatusMessage({ skipped: false, total: 2, succeeded: 2, failed: 0 }, "manual")).toBe("バックアップが完了しました。");
    expect(backupStatusMessage({ skipped: false, total: 2, succeeded: 1, failed: 1 }, "auto")).toContain("一部");
    expect(backupStatusMessage({ skipped: false, total: 2, succeeded: 0, failed: 2 }, "auto")).toContain("できませんでした");
  });

  // 2026-09-14 /hci-check「直した後」#1: 通信できないことを、未ログインや成功と同じ言い方にしない。
  it("通信できずログインを確かめられなかったら、自動でも手動でも、そう言う", () => {
    for (const mode of ["auto", "manual"] as const) {
      const message = backupStatusMessage({ skipped: true, reason: "unreachable" }, mode);
      expect(message).toContain("通信");
      expect(message).toContain("この端末に残っています");
      expect(message).not.toContain("ログインすると");
      expect(message).not.toContain("完了");
    }
  });

  // 2026-09-14 /hci-check「直した後」#5: 手動のバックアップで、止めていた自動の控えを黙って再開しない。
  it("手動で止めていた自動の控えを再開したら、そのことを言う(直した後 #5)", () => {
    const message = backupStatusMessage({ skipped: false, total: 2, succeeded: 2, failed: 0 }, "manual", { resumedAuto: true });
    expect(message).toContain("バックアップが完了しました。");
    expect(message).toContain("自動でクラウドへ控えるのも再開しました");
  });

  it("再開していなければ、再開したとは言わない", () => {
    expect(backupStatusMessage({ skipped: false, total: 2, succeeded: 2, failed: 0 }, "manual")).not.toContain("再開");
    expect(backupStatusMessage({ skipped: true }, "manual", { resumedAuto: false })).not.toContain("再開");
  });

  // 2026-09-14 /hci-check「直した後」#7: 取り消した記録をクラウドから消せなかったのに「完了しました」だけで済ませない。
  it("取り消した記録をクラウドから消せずに残っていたら、そのことと次に消すことを言う(直した後 #7)", () => {
    const message = backupStatusMessage({ skipped: false, total: 2, succeeded: 2, failed: 0 }, "auto", {
      pendingCloudDeletes: 1,
    });
    expect(message).toContain("バックアップが完了しました。");
    expect(message).toContain("取り消した記録は、次にクラウドとやりとりするときに消します");
  });

  it("消し残しが無ければ、そのことは言わない", () => {
    expect(
      backupStatusMessage({ skipped: false, total: 2, succeeded: 2, failed: 0 }, "auto", { pendingCloudDeletes: 0 }),
    ).toBe("バックアップが完了しました。");
  });

  it("手動で0件なら、控える記録が無いと言う", () => {
    expect(backupStatusMessage({ skipped: false, total: 0, succeeded: 0, failed: 0 }, "manual")).toBe("まだ控えておく記録がありません。");
  });
});

describe("backupStatusMessage: 控える記録が0件でも消し残しは黙らない（Qwen #2）", () => {
  it("自動・0件・消し残し1件なら、消し残しを言う", () => {
    const m = backupStatusMessage({ skipped: false, total: 0, succeeded: 0, failed: 0 }, "auto", {
      pendingCloudDeletes: 1,
    });
    expect(m).toContain("取り消した記録は、まだクラウドに残っています");
  });
  it("手動・0件・消し残し1件なら、元の文に続けて言う", () => {
    const m = backupStatusMessage({ skipped: false, total: 0, succeeded: 0, failed: 0 }, "manual", {
      pendingCloudDeletes: 1,
    });
    expect(m).toContain("まだ控えておく記録がありません。");
    expect(m).toContain("取り消した記録は、次にクラウドとやりとりするときに消します。");
  });
  it("自動・0件・消し残しなしなら、何も言わない（今までどおり）", () => {
    expect(backupStatusMessage({ skipped: false, total: 0, succeeded: 0, failed: 0 }, "auto", { pendingCloudDeletes: 0 })).toBe("");
  });
});
