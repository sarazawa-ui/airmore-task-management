// Cloud Functions for Hittatsu
// メール送信（Gmail API + サービスアカウント / 送信元はタスク担当者本人）＋ リマインド（5分毎・当日分のみ）
//
// このファイルを functions/index.js としてコピーしてください。
// 依存：package.json に "googleapis" を追加（npm i googleapis）
//
// 必要な secrets（サービスアカウントの JSON キー全体を貼り付け）:
//   firebase functions:secrets:set GMAIL_SA_KEY
//
// 事前設定（Google Workspace 管理コンソール → セキュリティ → API制御 → ドメイン全体の委任）:
//   サービスアカウントのクライアントID に scope https://www.googleapis.com/auth/gmail.send を許可
//
// リマインド用インデックス（必須）:
//   collectionGroup "tasks" の startD（COLLECTION_GROUP スコープ）。
//   firestore.indexes.json を deploy するか、初回実行時のログのリンクから作成。

const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onDocumentWritten } = require("firebase-functions/v2/firestore");
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { setGlobalOptions } = require("firebase-functions/v2");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const { google } = require("googleapis");

admin.initializeApp();
setGlobalOptions({ region: "asia-northeast1" });

const APP_BASE_URL = "https://sarazawa-ui.github.io/airmore-task-management/";

// ============================================================
// メール送信：Gmail API + サービスアカウント（ドメイン全体委任）
//   各メールを「指定した Workspace ユーザー（＝タスク担当者など）」として送信する。
//   GMAIL_SA_KEY = サービスアカウントの JSON キー全体（secrets に設定）
//   ※ そのサービスアカウントを Google Workspace 管理コンソールで
//     ドメイン全体委任に登録し、scope gmail.send を許可しておくこと。
//   ※ 送信元（fromEmail）は Workspace 内の実在ユーザーのメールボックスである必要がある
//     （グループ／エイリアスは不可）。
// ============================================================
const GMAIL_SA_KEY = defineSecret("GMAIL_SA_KEY");

// fromEmail（成り代わるユーザー）ごとに Gmail クライアントを生成・キャッシュ
const _gmailClients = {};
async function getGmail(fromEmail) {
  if (_gmailClients[fromEmail]) return _gmailClients[fromEmail];
  const key = JSON.parse(GMAIL_SA_KEY.value());
  const jwt = new google.auth.JWT({
    email: key.client_email,
    key: key.private_key,
    scopes: ["https://www.googleapis.com/auth/gmail.send"],
    subject: fromEmail, // この Workspace ユーザーとして送信
  });
  await jwt.authorize();
  _gmailClients[fromEmail] = google.gmail({ version: "v1", auth: jwt });
  return _gmailClients[fromEmail];
}

function _b64url(buf) {
  return Buffer.from(buf).toString("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// メール送信（プレーンテキスト）。fromEmail として送信。to は文字列または配列。
async function sendMail(fromEmail, to, subject, text) {
  const recipients = (Array.isArray(to) ? to : [to]).filter(Boolean).join(", ");
  if (!recipients || !fromEmail) return false;
  const gmail = await getGmail(fromEmail);
  const subjEnc = "=?UTF-8?B?" + Buffer.from(subject, "utf8").toString("base64") + "?=";
  const message = [
    `From: ${fromEmail}`,
    `To: ${recipients}`,
    `Subject: ${subjEnc}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(text || "", "utf8").toString("base64"),
  ].join("\r\n");
  await gmail.users.messages.send({ userId: "me", requestBody: { raw: _b64url(message) } });
  return true;
}

// クライアント（タスク管理アプリ）から呼ぶ汎用メール送信（完了通知・リマインド等）。
//   認証必須。宛先は最大20件。from（送信元）未指定時は呼び出しユーザー本人。
//   ★ なりすまし防止(2026-10-21): 呼べるのは許可ドメインのユーザーだけ。送信元は必ず呼び出した本人にする
//     (画面が別の人を from に指定しても本人として送る。以前は from をそのまま使っていたため、
//     ログインさえすれば社外の人でも任意の社員の名義でメールを送れた)。1人あたりの送信数にも上限を設ける。
const MAIL_LIMIT_PER_HOUR = 60;
async function takeMailQuota(email, count) {
  const ref = admin.firestore().doc("mailQuota/" + email);
  const hour = new Date().toISOString().slice(0, 13);
  return admin.firestore().runTransaction(async (tx) => {
    const d = (await tx.get(ref)).data() || {};
    const used = d.hour === hour ? d.count || 0 : 0;
    if (used + count > MAIL_LIMIT_PER_HOUR) return false;
    tx.set(ref, { hour, count: used + count, at: new Date().toISOString() });
    return true;
  });
}

exports.sendAppEmail = onCall({ secrets: [GMAIL_SA_KEY] }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "ログインが必要です");
  const caller = String(req.auth.token.email || "").trim().toLowerCase();
  if (!req.auth.token.email_verified || !(await isAllowedEmail(caller))) throw new HttpsError("permission-denied", "許可されていないアカウントです");
  const { from, to, subject, text } = req.data || {};
  if (from && String(from).trim().toLowerCase() !== caller) console.log("[sendAppEmail] from を本人に置き換え:", caller, "(指定:", String(from), ")");
  const fromEmail = caller;
  const list = (Array.isArray(to) ? to : [to]).filter(Boolean);
  if (!fromEmail || !list.length || !subject) throw new HttpsError("invalid-argument", "to/subject は必須です");
  if (list.length > 20) throw new HttpsError("invalid-argument", "宛先が多すぎます（最大20件）");
  // 旧クライアント（キャッシュ未更新の端末）が送る「10分前リマインド」をサーバーで遮断する。
  //   リマインドはサーバーの sendReminders（内部 sendMail を直接呼ぶ）が唯一の送信元とし、
  //   クライアント経由の callable では受け付けない。これによりリロード不要で二重送信を停止できる。
  //   ※ サーバー側 sendReminders はこの callable を通らないため影響なし。
  if (/リマインド/.test(String(subject))) {
    console.log("[sendAppEmail] reminder via client blocked:", subject);
    return { ok: true, from: fromEmail, skipped: "client-reminder-blocked" };
  }
  if (!(await takeMailQuota(fromEmail, list.length))) throw new HttpsError("resource-exhausted", `送信数の上限(1時間に${MAIL_LIMIT_PER_HOUR}通)に達しました`);
  try {
    await sendMail(fromEmail, list, String(subject), String(text || ""));
    return { ok: true, from: fromEmail };
  } catch (e) {
    console.error("[sendAppEmail] failed:", e.message);
    throw new HttpsError("internal", "送信に失敗しました: " + e.message);
  }
});


// ============================================================
// 予実管理（予算管理）アクセス申請の通知
//   budgetAccessRequests/{email} の作成・更新を監視し、
//   - pending になった瞬間：admin 全員へ「承認依頼」メール
//   - approved になった瞬間：申請者へ「承認完了」メール
//   - rejected になった瞬間：申請者へ「却下」メール
// ============================================================
const BUDGET_URL = APP_BASE_URL + "budget/";
const BOOTSTRAP_ADMIN_EMAIL = "sarazawa@n-airmore.com";

async function getBudgetAdminEmails(db) {
  const set = new Set([BOOTSTRAP_ADMIN_EMAIL]);
  try {
    const snap = await db.doc("globalBudget/roles").get();
    const roles = (snap.exists ? (snap.data() || {}).roles : {}) || {};
    Object.entries(roles).forEach(([em, r]) => { if (r === "admin" && em) set.add(em); });
  } catch (e) {
    console.warn("[budgetAccess] read roles failed:", e.message);
  }
  return [...set];
}

exports.onBudgetAccessRequest = onDocumentWritten(
  {
    document: "budgetAccessRequests/{email}",
    secrets: [GMAIL_SA_KEY],
  },
  async (event) => {
    const after = event.data?.after?.exists ? event.data.after.data() : null;
    const before = event.data?.before?.exists ? event.data.before.data() : null;
    if (!after) return; // 削除は無視

    const becamePending  = after.status === "pending"  && (!before || before.status !== "pending");
    const becameApproved = after.status === "approved" && (!before || before.status !== "approved");
    const becameRejected = after.status === "rejected" && (!before || before.status !== "rejected");
    if (!becamePending && !becameApproved && !becameRejected) return;

    const db = admin.firestore();
    const requester = after.email || event.params.email;
    const name = after.name || requester;

    try {
      if (becamePending) {
        const adminEmails = await getBudgetAdminEmails(db);
        const reason = (after.message || "").trim() || "（理由の記載なし）";
        const subject = `【予実管理】アクセス申請：${name} さん`;
        const text =
`予実管理ボードへのアクセス申請が届きました。

■ 申請者：${name}
■ メール：${requester}
■ 理由　：${reason}

▼ 承認はこちらから
予実管理ボードを開き、右上の「👥 ユーザー管理」→ 一覧上部の申請を承認してください。
${BUDGET_URL}
`;
        await sendMail(requester, adminEmails, subject, text); // 申請者本人として admin へ
        console.log(`[budgetAccess] request from ${requester} → notified ${adminEmails.length} admins`);
      } else if (becameApproved) {
        const roleLabel = after.approvedAs || "viewer";
        await sendMail(BOOTSTRAP_ADMIN_EMAIL, requester, "【予実管理】アクセスが承認されました",
`${name} さん

予実管理ボードへのアクセスが承認されました（権限：${roleLabel}）。
下記URLからご利用いただけます。ページを開いて再読込してください。

${BUDGET_URL}
`);
        console.log(`[budgetAccess] approved ${requester} (${roleLabel}) → notified requester`);
      } else if (becameRejected) {
        await sendMail(BOOTSTRAP_ADMIN_EMAIL, requester, "【予実管理】アクセス申請の結果",
`${name} さん

予実管理ボードへのアクセス申請は今回見送りとなりました。
ご不明な点は管理者までお問い合わせください。
`);
        console.log(`[budgetAccess] rejected ${requester} → notified requester`);
      }
    } catch (e) {
      console.error("[budgetAccess] mail send failed:", e.message);
    }
  }
);

// ============================================================
// リマインド（10分前）：5分毎・当日分のタスクのみを読む
//   collectionGroup("tasks").where("startD","==",今日) で「当日のタスク」だけ取得し、
//   全タスクを毎分読む方式に比べ Firestore 読み取りを ~99% 削減。
//   送信元は担当者本人（sendMail）。重複防止は sentReminders。
//   ※ クライアント側（ブラウザ）のリマインド送信は無効化済み（二重送信防止）。
// ============================================================
async function getGoalName(db, wsId, goalId) {
  try {
    const g = await db.doc(`workspaces/${wsId}/goals/${goalId}`).get();
    return g.exists ? (g.data().name || goalId) : goalId;
  } catch { return goalId; }
}

exports.sendReminders = onSchedule(
  {
    // B：5分→10分間隔（リマインド窓は 8〜17分前に拡張して取りこぼし防止）
    schedule: "every 10 minutes",
    timeZone: "Asia/Tokyo",
    secrets: [GMAIL_SA_KEY],
  },
  async () => {
    const db = admin.firestore();
    const messaging = admin.messaging();

    // 今日（JST）と現在分
    const jst = new Date(Date.now() + 9 * 60 * 60 * 1000);
    const today = jst.toISOString().slice(0, 10);
    const nowMin = jst.getUTCHours() * 60 + jst.getUTCMinutes();
    const dow = jst.getUTCDay(); // 0=日 .. 6=土（JST基準）
    const hour = jst.getUTCHours();

    // A：実働時間帯（平日 6:00–22:00 JST）のみ実行。
    //   それ以外は当日タスクの読み取り（collectionGroup）自体を行わず、読み取りを節約する。
    if (dow === 0 || dow === 6 || hour < 6 || hour >= 22) {
      console.log(`[reminder] skip (outside business hours) ${today} dow=${dow} ${hour}h JST`);
      return;
    }
    console.log(`[reminder] check ${today} ${hour}:${String(jst.getUTCMinutes()).padStart(2,"0")} JST`);

    // ★ 当日分のタスクだけを collectionGroup で取得（全タスク読みを回避）
    const tasksSnap = await db.collectionGroup("tasks").where("startD", "==", today).get();
    const wsCache = {}; // wsId -> workspace data（authMembers 等）
    let totalEmails = 0, totalPushes = 0;

    for (const tDoc of tasksSnap.docs) {
      const t = tDoc.data() || {};
      if (t.status === "完了" || t.status === "中止") continue;
      if (!t.time || !t.owner) continue;
      const m = String(t.time).match(/^(\d{1,2}):(\d{2})/);
      if (!m) continue;
      const taskMin = Number(m[1]) * 60 + Number(m[2]);
      const diff = taskMin - nowMin;
      // 10分間隔に合わせ 8〜17分前（幅10分・半開区間）で各タスクをちょうど1回拾う
      if (diff < 8 || diff >= 18) continue;

      const wsRef = tDoc.ref.parent.parent; // workspaces/{wsId}
      if (!wsRef) continue;
      const wsId = wsRef.id;

      // 重複防止＆同時実行ガード：create() で原子的に予約する。
      //   既に同じキーが存在すれば create が失敗 → skip。
      //   （スケジューラの at-least-once 配信で同一トリガーが二重起動しても二重送信しない）
      const reminderRef = db.collection("sentReminders").doc(`${today}_${wsId}_${t.id}`);
      try {
        await reminderRef.create({
          reservedAt: admin.firestore.FieldValue.serverTimestamp(),
          taskId: t.id, wsId,
        });
      } catch (e) {
        continue; // 既に他の実行が予約済み → 二重送信防止のためスキップ
      }

      // workspace 情報をキャッシュ（同一WSの複数タスクで使い回し）
      if (!wsCache[wsId]) {
        const wsSnap = await wsRef.get();
        wsCache[wsId] = wsSnap.exists ? (wsSnap.data() || {}) : {};
      }
      const wsData = wsCache[wsId];
      const authMembers = Array.isArray(wsData.authMembers) ? wsData.authMembers : [];
      const owner = authMembers.find(a => a && a.name === t.owner);
      if (!owner || !owner.email) {
        console.warn(`[reminder] no email for owner=${t.owner} in ws=${wsId}`);
        try { await reminderRef.delete(); } catch {} // 送信対象外 → 予約を解除
        continue;
      }

      const taskName = t.act || t.mid || "(無題)";
      const wsName = wsData.wsName || wsId;
      const goalName = t.goal ? await getGoalName(db, wsId, t.goal) : "";
      const subject = `⚠️10分前リマインド⚠️‐${taskName}`;
      const textBody = [
        `「${taskName}」開始の 10分前リマインドです。`,
        "",
        `■ ワークスペース：${wsName}`,
        `■ 紐付プロジェクト：${goalName || "(未紐付)"}`,
        `■ タスク：${taskName}`,
        `■ 開始時刻：${t.time}`,
        `■ 所要時間：${t.est ? t.est + "分" : "(未設定)"}`,
        "",
        "▼ アプリでこのタスクを開く",
        `${APP_BASE_URL}project.html?ws=${encodeURIComponent(wsId)}&task=${encodeURIComponent(t.id)}`,
        `— Hittatsu | ${wsName} より自動送信`,
      ].join("\n");
      // プッシュ通知のリンクもタスク直行にする
      const taskUrl = `${APP_BASE_URL}project.html?ws=${encodeURIComponent(wsId)}&task=${encodeURIComponent(t.id)}`;

      // メール（担当者本人として送信）
      let emailOk = false;
      try {
        await sendMail(owner.email, owner.email, subject, textBody);
        totalEmails++; emailOk = true;
        console.log(`[reminder][email] ${t.id} from/to ${owner.email}`);
      } catch (err) {
        console.error(`[reminder][email] failed ${t.id}:`, err.message);
      }

      // プッシュ（FCM）
      let pushOk = false;
      try {
        const tokensSnap = await db.collection(`workspaces/${wsId}/pushTokens`)
          .where("email", "==", owner.email).get();
        if (!tokensSnap.empty) {
          const tokenDocs = [];
          tokensSnap.forEach(d => tokenDocs.push({ ref: d.ref, token: d.data().token }));
          const tokens = tokenDocs.map(td => td.token).filter(Boolean);
          if (tokens.length > 0) {
            const result = await messaging.sendEachForMulticast({
              tokens,
              notification: {
                title: `⏰ 10分後: ${taskName}`,
                body: `${t.time} 開始 / ${goalName || "(未紐付)"}`,
              },
              data: { taskId: t.id, wsId, url: taskUrl },
              webpush: { fcmOptions: { link: taskUrl } },
            });
            totalPushes += result.successCount;
            pushOk = result.successCount > 0;
            await Promise.all(result.responses.map(async (resp, idx) => {
              if (!resp.success) {
                const code = resp.error && resp.error.code;
                if (code === "messaging/invalid-registration-token" ||
                    code === "messaging/registration-token-not-registered") {
                  try { await tokenDocs[idx].ref.delete(); } catch {}
                }
              }
            }));
          }
        }
      } catch (err) {
        console.error(`[reminder][push] failed ${t.id}:`, err.message);
      }

      if (emailOk || pushOk) {
        await reminderRef.set({
          sentAt: admin.firestore.FieldValue.serverTimestamp(),
          taskId: t.id, wsId, ownerEmail: owner.email, taskName,
          emailSent: emailOk, pushSent: pushOk,
        }, { merge: true });
      } else {
        // 送信に失敗 → 予約を解除して次回の実行で再試行できるようにする
        try { await reminderRef.delete(); } catch {}
      }
    }
    console.log(`[reminder] done. tasks(today)=${tasksSnap.size}, emails=${totalEmails}, pushes=${totalPushes}`);
  }
);

// 古い sentReminders を毎日掃除（3日経過分削除）
exports.cleanupSentReminders = onSchedule(
  { schedule: "every day 03:00", timeZone: "Asia/Tokyo" },
  async () => {
    const db = admin.firestore();
    const threshold = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const snap = await db.collection("sentReminders").where("sentAt", "<", threshold).get();
    const batch = db.batch();
    snap.forEach(d => batch.delete(d.ref));
    await batch.commit();
    console.log(`[cleanup] deleted ${snap.size} old sentReminders`);
  }
);


// ============================================================
// 期日の前営業日のお知らせ(2026-12-01 追加)
//   プロジェクト管理のタスクの期日(due)の1営業日前の朝9時(日本時間)に、担当へ知らせる。
//   営業日 = 土日・祝日・会社の休業日(ポータルのカレンダーの「休業日」)を除く日。
//   今日が営業日なら「明日〜次の営業日」が期日のタスクを拾う(金曜は土・日・月の分)。
//   送り方は個人の「通知の受け取り方」(メールだけ/両方/Chatだけ)に従い、アプリのプッシュ通知も送る。
//   同じ人の分は1通にまとめる。重複防止は sentReminders(due_日付_メール。3日後に cleanupSentReminders が掃除)。
//   判定と文面は元ソースの server/dueReminder.ts(masterSync.bundle.js に同梱)。
// ============================================================
async function postChatTo(url, text) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json; charset=UTF-8" }, body: JSON.stringify({ text }) });
  if (!r.ok) throw new Error(`Googleチャットへの送信に失敗しました(${r.status})`);
}

exports.sendDueReminders = onSchedule(
  { schedule: "0 9 * * 1-5", timeZone: "Asia/Tokyo", secrets: [GMAIL_SA_KEY] },
  async () => {
    const db = admin.firestore();
    const today = masterSync.jstDay(Date.now());
    let calendar = null;
    try {
      const p = await db.doc("sync3/portal").get();
      calendar = p.exists ? ((p.data() || {}).m || {}).calendar : null;
    } catch (e) {
      console.warn("[due] portal calendar unreadable:", e.message);
    }
    const extra = masterSync.companyHolidays(calendar);
    const dates = masterSync.dueTargetDates(today, extra);
    if (!dates.length) {
      console.log(`[due] skip ${today} (not a business day)`);
      return;
    }
    console.log(`[due] ${today} → due ${dates.join(",")}`);

    // 担当(メール)ごとにまとめる
    const byEmail = new Map(); // email -> { name, items: [], wsIds: Set }
    const wsSnap = await db.collection("workspaces").get();
    for (const ws of wsSnap.docs) {
      const wsData = ws.data() || {};
      const wsName = wsData.wsName || ws.id;
      const members = Array.isArray(wsData.authMembers) ? wsData.authMembers : [];
      let tSnap;
      try {
        tSnap = await db.collection(`sync3/pm-${ws.id}/tasks`).where("due", "in", dates).get();
      } catch (e) {
        console.error(`[due] tasks unreadable ws=${ws.id}:`, e.message);
        continue;
      }
      const goalNames = {};
      for (const d of tSnap.docs) {
        const t = masterSync.dueTaskOf(d.id, d.data(), dates);
        if (!t) continue;
        const m = members.find((a) => a && a.name === t.owner && a.email);
        if (!m) {
          console.warn(`[due] no email for owner=${t.owner} ws=${ws.id} task=${t.id}`);
          continue;
        }
        if (t.goal && !(t.goal in goalNames)) {
          try {
            const g = await db.doc(`sync3/pm-${ws.id}/goals/${t.goal}`).get();
            goalNames[t.goal] = g.exists && !(g.data() || {})._deleted ? (g.data() || {}).name || "" : "";
          } catch {
            goalNames[t.goal] = "";
          }
        }
        const email = String(m.email).trim().toLowerCase();
        if (!byEmail.has(email)) byEmail.set(email, { name: m.name, items: [], wsIds: new Set() });
        const box = byEmail.get(email);
        box.items.push({ ...t, wsId: ws.id, wsName, goalName: t.goal ? goalNames[t.goal] : "" });
        box.wsIds.add(ws.id);
      }
    }

    let hooks = {};
    try {
      const h = await db.doc("globalBudget/userChatHooks").get();
      hooks = h.exists ? h.data() || {} : {};
    } catch {}

    let sent = 0;
    for (const [email, box] of byEmail) {
      const ref = db.collection("sentReminders").doc(`due_${today}_${email}`);
      try {
        await ref.create({ reservedAt: admin.firestore.FieldValue.serverTimestamp(), kind: "due", email });
      } catch {
        continue; // 既に送った(または他の実行が送っている)
      }
      const msg = masterSync.dueReminderMessage(box.name, box.items, APP_BASE_URL);
      const how = masterSync.deliveryOf(email, hooks);
      let chatOk = false, mailOk = false, pushOk = false;
      if (how.chat) {
        try { await postChatTo(how.chat, msg.chat); chatOk = true; } catch (e) { console.error(`[due][chat] ${email}:`, e.message); }
      }
      if (how.mail || !chatOk) {
        try { mailOk = await sendMail(email, email, msg.subject, msg.text); } catch (e) { console.error(`[due][email] ${email}:`, e.message); }
      }
      // プッシュ通知(アプリを入れている端末)
      try {
        const first = box.items[0];
        const url = `${APP_BASE_URL}project.html?ws=${encodeURIComponent(first.wsId)}&task=${encodeURIComponent(first.id)}`;
        for (const wsId of box.wsIds) {
          const tk = await db.collection(`workspaces/${wsId}/pushTokens`).where("email", "==", email).get();
          const tokens = tk.docs.map((d) => d.data().token).filter(Boolean);
          if (!tokens.length) continue;
          const r = await admin.messaging().sendEachForMulticast({
            tokens,
            notification: { title: `📅 期日前日: ${first.name}${box.items.length > 1 ? ` ほか${box.items.length - 1}件` : ""}`, body: `期日 ${masterSync.dayLabel(first.due)}` },
            data: { taskId: first.id, wsId: first.wsId, url },
            webpush: { fcmOptions: { link: url } },
          });
          if (r.successCount > 0) pushOk = true;
        }
      } catch (e) {
        console.error(`[due][push] ${email}:`, e.message);
      }
      if (chatOk || mailOk || pushOk) {
        sent++;
        await ref.set({ sentAt: admin.firestore.FieldValue.serverTimestamp(), tasks: box.items.map((i) => `${i.wsId}/${i.id}`), chat: chatOk, mail: mailOk, push: pushOk }, { merge: true });
      } else {
        try { await ref.delete(); } catch {}
      }
    }
    console.log(`[due] done. people=${byEmail.size}, sent=${sent}`);
  }
);

// 古い変更履歴(workspaces/*/history)を毎日掃除（90日経過分削除）。
// 画面は最新500件しか表示しない(limit(500))ため、古い履歴はUIから到達できない。
// 放置するとDB全体の大半を履歴が占め、バックアップやコールドロードの読み取りが
// 履歴の蓄積に比例して増え続けるので、保持期間で頭打ちにする。
exports.cleanupOldHistory = onSchedule(
  { schedule: "every day 03:30", timeZone: "Asia/Tokyo" },
  async () => {
    const db = admin.firestore();
    // history.ts は ISO文字列(例 2026-08-12T…)。文字列比較で日時順になる
    const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    let total = 0;
    const wsSnap = await db.collection("workspaces").get();
    for (const ws of wsSnap.docs) {
      // 1回500件ずつ、無くなるまで削除(初回の溜まり分にも対応)
      for (;;) {
        const snap = await db.collection(`workspaces/${ws.id}/history`)
          .where("ts", "<", cutoff).limit(500).get();
        if (snap.empty) break;
        const batch = db.batch();
        snap.forEach(d => batch.delete(d.ref));
        await batch.commit();
        total += snap.size;
        if (snap.size < 500) break;
      }
    }
    console.log(`[cleanup] deleted ${total} old history entries (before ${cutoff})`);
  }
);

// ============================================================
// 展示会リード：返信の自動検知 → 案件を自動生成
//   各会社の「担当メンバー各自のメールボックス」を定期的に読み、リードの
//   メールアドレスからの返信があれば案件化する（専用の検知用アドレスは不要）。
//
//   ※ 事前設定（Google Workspace 管理コンソール → ドメイン全体の委任）:
//      送信用サービスアカウントの クライアントID に、送信スコープに加えて
//      https://www.googleapis.com/auth/gmail.readonly を追加すること。
//      これで各メンバー（＝そのドメインのユーザー）のメールボックスを読める。
//   ※ メンバーが複数の Workspace ドメインにまたがる場合は、各ドメインの管理
//      コンソールで同じ委任を登録すること（未登録ドメインのユーザーは読めない）。
// ============================================================
const _gmailReaders = {};
async function getGmailReader(mailbox) {
  if (_gmailReaders[mailbox]) return _gmailReaders[mailbox];
  const key = JSON.parse(GMAIL_SA_KEY.value());
  const jwt = new google.auth.JWT({
    email: key.client_email,
    key: key.private_key,
    scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
    subject: mailbox, // このメールボックスを読む
  });
  await jwt.authorize();
  _gmailReaders[mailbox] = google.gmail({ version: "v1", auth: jwt });
  return _gmailReaders[mailbox];
}

// "山田 太郎 <taro@example.com>" → "taro@example.com"（小文字）
function parseEmail(headerValue) {
  const s = String(headerValue || "");
  const m = s.match(/<([^>]+)>/);
  return (m ? m[1] : s).trim().toLowerCase();
}

function jstYm(monthsAhead) {
  const j = new Date(Date.now() + 9 * 60 * 60 * 1000);
  let y = j.getUTCFullYear();
  let mo = j.getUTCMonth() + 1 + (monthsAhead || 0);
  while (mo > 12) { mo -= 12; y += 1; }
  return `${y}-${String(mo).padStart(2, "0")}`;
}
function jstToday() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
// リードの担当名（フロントの leadRep と同じ優先順: rep → bookName）
function leadRepName(lead) {
  return String(lead.rep || lead.bookName || "").trim();
}

exports.watchLeadReplies = onSchedule(
  {
    // 30分ごと。営業時間外(夜間・土日)は下でスキップして読み取り・API呼び出しを節約。
    schedule: "every 30 minutes",
    timeZone: "Asia/Tokyo",
    secrets: [GMAIL_SA_KEY],
  },
  async () => {
    // 実働時間帯（平日 7:00–20:00 JST）のみ実行。返信は次の営業時間内に処理される。
    const jst = new Date(Date.now() + 9 * 60 * 60 * 1000);
    const dow = jst.getUTCDay(); // 0=日 .. 6=土（JST基準）
    const hour = jst.getUTCHours();
    if (dow === 0 || dow === 6 || hour < 7 || hour >= 20) {
      console.log(`[leadReply] skip (outside business hours) dow=${dow} ${hour}h JST`);
      return;
    }
    const db = admin.firestore();
    // 会社（ワークスペース）ごとに検知用メールボックスを読む
    // ★ 商談管理は sales3(欄ごとの保存)へ移行済み。案件・商談記録・リード・得意先はそちらを読み書きする
    //   (1件=1ドキュメント、削除は _deleted の印。書き込みには _schema:3 が必要)
    const wsSnap = await db.collection("sales3").get();
    const live = (snap) => snap.docs.map(d => ({ ...d.data(), id: d.id })).filter(x => x && !x._deleted);
    const stamp = () => ({ _schema: 3, _at: Date.now(), _by: "watchLeadReplies", _wt: admin.firestore.FieldValue.serverTimestamp() });
    let totalConverted = 0;

    for (const wsDoc of wsSnap.docs) {
      const wsId = wsDoc.id;
      // 1つにまとまった後: 一覧(リード・メンバー・得意先・案件・商談記録)は sales3/shared、監視用の設定(leadWatch)は会社の文書
      const listWs = (wsDoc.data() || {}).sharedAt ? "shared" : wsId;
      if (wsId === "shared") continue; // 共有の置き場所そのものには監視用の設定が無い
      const norm = (s) => String(s || "").trim().toLowerCase();

      // 1) 監視対象(未案件化リードのメール・メンバーのメールボックス)を決める。
      //    クライアント(salesSync)が親ドキュメントに leadWatch インデックスを保守して
      //    いるので、通常は上の wsSnap の読み取りだけで済む。leads/members の全件読みは
      //    「実際に返信が見つかった会社」だけに遅延させる(読み取り削減の本体)。
      const lw = ((wsDoc.data() || {}).m || {}).leadWatch;
      let leadEmails, mailboxes;
      let openLeads = null; // 遅延読込(インデックスがある間は null のまま)
      let members = null;
      if (lw && Array.isArray(lw.emails)) {
        leadEmails = [...new Set(lw.emails.map(norm).filter(Boolean))];
        mailboxes = [...new Set((lw.mailboxes || []).map(norm).filter(Boolean))];
      } else {
        // 旧形式(インデックス未整備)の互換: 従来どおり全件読んで組み立てる
        const leadsSnap = await db.collection(`sales3/${listWs}/leads`).get();
        openLeads = live(leadsSnap)
          .filter(l => l && l.status !== "dealt" && l.email);
        leadEmails = [...new Set(openLeads.map(l => norm(l.email)))];
        const membersSnap = await db.collection(`sales3/${listWs}/members`).get();
        members = live(membersSnap);
        mailboxes = [...new Set(members.map(m => norm(m && m.email)).filter(Boolean))];
      }
      if (!leadEmails.length || !mailboxes.length) continue;

      // 2) 各メールボックスを、リードのメールアドレスからの受信に絞って検索する
      //    from:(...) で絞るので、返ってくるのは実際のリード返信だけ（読み取り最小）。
      //    二重案件化はリードの「案件化済」で防ぐ（同じ返信を再取得しても対象外になる）。
      //    senders: 返信元アドレス → それを受信したメールボックス(メールアドレス)
      const senders = new Map();
      for (const mb of mailboxes) {
        try {
          const gmail = await getGmailReader(mb);
          for (let i = 0; i < leadEmails.length; i += 25) {
            const chunk = leadEmails.slice(i, i + 25);
            const q = `newer_than:3d -in:chats from:(${chunk.join(" OR ")})`;
            const list = await gmail.users.messages.list({ userId: "me", q, maxResults: 50 });
            for (const ref of (list.data.messages || [])) {
              const meta = await gmail.users.messages.get({
                userId: "me", id: ref.id, format: "metadata", metadataHeaders: ["From"],
              });
              const from = (meta.data.payload?.headers || []).find(h => h.name === "From");
              if (from) {
                const addr = parseEmail(from.value);
                if (!senders.has(addr)) senders.set(addr, mb);
              }
            }
          }
        } catch (err) {
          // そのメールボックスを読めない（委任未設定のドメイン等）→ 記録して次へ
          console.error(`[leadReply] read failed for mailbox ${mb} (ws=${wsId}):`, err.message);
        }
      }
      if (!senders.size) continue;

      // 3) 返信があった時だけ leads / members を読む(通常の巡回では届かない)
      if (!openLeads) {
        const leadsSnap = await db.collection(`sales3/${listWs}/leads`).get();
        openLeads = live(leadsSnap)
          .filter(l => l && l.status !== "dealt" && l.email);
      }
      if (!members) {
        const membersSnap = await db.collection(`sales3/${listWs}/members`).get();
        members = live(membersSnap);
      }
      // メールボックス(メールアドレス) → 持ち主のメンバーID。担当が名前で
      // 特定できないときのフォールバックに使う(返信を受け取った本人＝送信した担当)。
      const mailboxOwner = {};
      members.forEach(m => { const e = norm(m && m.email); if (e) mailboxOwner[e] = m.id; });

      // 返信元アドレスに一致する未案件化リードを案件化する
      const targets = openLeads.filter(l => senders.has(norm(l.email)));
      if (!targets.length) continue;

      // リードの担当者名 → Hittatsuのアカウント(メンバー)を照合(空白差・姓のみ↔姓名を吸収)
      const normName = (s) => String(s || "").replace(/[\s　]/g, "");
      const memberIdForLead = (lead) => {
        const repN = normName(leadRepName(lead));
        if (repN) {
          const hit = members.find(m => {
            const mn = normName(m && m.name);
            return mn && (mn === repN || mn.includes(repN) || repN.includes(mn));
          });
          if (hit) return hit.id;
        }
        // 名前で特定できなければ、返信を受け取ったメールボックスの持ち主を担当にする
        return mailboxOwner[senders.get(norm(lead.email))] || "";
      };

      // 得意先マスタ（sales3/{会社}/customers、1件=1ドキュメント）
      const customers = live(await db.collection(`sales3/${listWs}/customers`).get());

      const batch = db.batch();
      const today = jstToday();

      for (const lead of targets) {
        const memberId = memberIdForLead(lead); // 先頭メンバーを機械割当しない
        // 得意先：会社名で照合、なければ新規作成（マスタへ追記）
        let customer = customers.find(c => c && c.name === lead.company);
        if (!customer) {
          customer = {
            id: newId("cus"), name: lead.company || "(不明)", contact: lead.name || "",
            address: lead.address || "", tel: lead.tel || "", memberId: memberId || null,
          };
          customers.push(customer);
          batch.set(db.doc(`sales3/${listWs}/customers/${customer.id}`), { ...customer, ...stamp() });
        }
        const dealId = newId("deal");
        // 案件を作成
        batch.set(db.doc(`sales3/${listWs}/deals/${dealId}`), {
          ...stamp(),
          id: dealId,
          title: [lead.group, lead.company].filter(Boolean).join("・") || (lead.company || "展示会リード"),
          customerId: customer.id,
          endUser: [lead.company, lead.dept, lead.title, lead.name].filter(Boolean).join(" "),
          memberId,
          stage: "ATK",
          expectedMonth: jstYm(2),
          items: [], amount: 0, nas: [], attachments: [],
          createdAt: today,
        });
        // 商談記録（展示会）
        const actId = newId("act");
        batch.set(db.doc(`sales3/${listWs}/activities/${actId}`), {
          ...stamp(),
          id: actId, dealId, memberId,
          date: lead.exchangeDate || today,
          type: "expo",
          summary: lead.memo || "展示会リードの返信を受信（自動案件化）",
        });
        // リードを案件化済みに
        batch.update(db.doc(`sales3/${listWs}/leads/${lead.id}`), { status: "dealt", dealId, ...stamp() });
        totalConverted++;
      }

      await batch.commit();
      console.log(`[leadReply] ws=${wsId} converted ${targets.length} lead(s) from ${mailboxes.length} mailbox(es)`);
    }

    console.log(`[leadReply] done. converted=${totalConverted}`);
  }
);


// ============================================================
// スプレッドシートの読み取り(売上・得意先・商品・在庫の「データを更新」用)
//   通常はアプリが「ログインした本人のGoogleアカウント」でシートを読むが、
//   本人にシートの閲覧権限が無いと失敗する(別ドメインのユーザーなど)。
//   そのときはこの関数が「サービスアカウント」でシートを読んで返す。
//   ※ 事前設定: 読むスプレッドシートを、サービスアカウントのメールアドレス
//     (GMAIL_SA_KEY の client_email。エラー時に返す saEmail)に「閲覧者」で共有する。
//   呼べるのはログイン済み・許可ドメインのユーザーのみ(Firestoreルールと同じ判定)。
//   値は大きくなるため gzip+base64 で返す(Callableの応答サイズ上限対策)。
// ============================================================
const zlib = require("zlib");
const FIXED_DOMAIN_RE = /@(nimomakezu\.com|leaklab-japan\.com|n-mobily\.com|n-airmore\.com|dustlabo\.com)$/i;

async function isAllowedEmail(email) {
  const e = String(email || "").toLowerCase();
  if (!e) return false;
  if (FIXED_DOMAIN_RE.test(e)) return true;
  try {
    const snap = await admin.firestore().doc("appConfig/authDomains").get();
    const domains = (snap.exists && snap.data().domains) || [];
    return domains.map((d) => String(d).toLowerCase()).includes(e.split("@")[1]);
  } catch (err) {
    return false;
  }
}

let _sheetsAuth = null;
function sheetsAuth() {
  if (_sheetsAuth) return _sheetsAuth;
  const key = JSON.parse(GMAIL_SA_KEY.value());
  _sheetsAuth = {
    email: key.client_email,
    jwt: new google.auth.JWT({
      email: key.client_email,
      key: key.private_key,
      // サービスアカウント自身として読む(ドメイン全体の委任は使わない)
      scopes: [
        "https://www.googleapis.com/auth/spreadsheets.readonly",
        "https://www.googleapis.com/auth/drive.metadata.readonly",
      ],
    }),
  };
  return _sheetsAuth;
}

exports.readSheet = onCall(
  { secrets: [GMAIL_SA_KEY], memory: "1GiB", timeoutSeconds: 120 },
  async (req) => {
    if (!req.auth) throw new HttpsError("unauthenticated", "ログインが必要です");
    if (!(await isAllowedEmail(req.auth.token.email))) throw new HttpsError("permission-denied", "許可されていないアカウントです");
    const { id, gid, mode, match } = req.data || {};
    if (!id || !/^[a-zA-Z0-9-_]+$/.test(String(id))) throw new HttpsError("invalid-argument", "スプレッドシートIDが不正です");
    const { email: saEmail, jwt } = sheetsAuth();
    const sheets = google.sheets({ version: "v4", auth: jwt });
    const quote = (t) => "'" + String(t).replace(/'/g, "''") + "'";
    try {
      // 最終更新日時だけ
      if (mode === "modified") {
        const drive = google.drive({ version: "v3", auth: jwt });
        const r = await drive.files.get({ fileId: id, fields: "modifiedTime,lastModifyingUser(displayName)", supportsAllDrives: true });
        return { modifiedTime: r.data.modifiedTime || null, by: (r.data.lastModifyingUser && r.data.lastModifyingUser.displayName) || "" };
      }
      const meta = await sheets.spreadsheets.get({ spreadsheetId: id, fields: "sheets(properties(sheetId,title))" });
      const tabs = (meta.data.sheets || []).map((s) => s.properties || {});
      let payload;
      if (mode === "tabs") {
        // タブ名に match を含むものをまとめて(在庫一覧など)
        const titles = tabs.map((t) => t.title).filter((t) => t && (!match || String(t).includes(String(match))));
        if (!titles.length) payload = [];
        else {
          const r = await sheets.spreadsheets.values.batchGet({
            spreadsheetId: id,
            ranges: titles.map(quote),
            majorDimension: "ROWS",
            valueRenderOption: "FORMATTED_VALUE",
          });
          payload = (r.data.valueRanges || []).map((vr, i) => ({ title: titles[i], values: vr.values || [] }));
        }
      } else {
        // gid のタブ(無ければ先頭タブ)
        let target = gid != null ? tabs.find((t) => t.sheetId === Number(gid)) : null;
        if (!target) target = tabs[0];
        if (!target) throw new HttpsError("not-found", "シート(タブ)が見つかりませんでした");
        const r = await sheets.spreadsheets.values.get({
          spreadsheetId: id,
          range: quote(target.title),
          majorDimension: "ROWS",
          valueRenderOption: "FORMATTED_VALUE",
        });
        payload = { values: r.data.values || [], sheetTitle: target.title };
      }
      return { gz: zlib.gzipSync(Buffer.from(JSON.stringify(payload), "utf8")).toString("base64") };
    } catch (e) {
      if (e instanceof HttpsError) throw e;
      const code = (e && (e.code || (e.response && e.response.status))) || 0;
      if (code === 403 || code === 404) {
        throw new HttpsError(
          "permission-denied",
          `サーバー用アカウントがこのスプレッドシートを読めません。スプレッドシートを ${saEmail} に「閲覧者」で共有してください。`,
          { saEmail }
        );
      }
      console.error("[readSheet] failed:", e && e.message);
      throw new HttpsError("internal", "スプレッドシートを読めませんでした: " + ((e && e.message) || e));
    }
  }
);

// ============================================================
// マスタ・売上明細の自動取込(画面を開いていなくても最新にする)
//   得意先・商品・在庫マスタ(会社ごとの参照シート)と、予算管理の売上(会社ごとの売上明細シート)を、
//   サービスアカウントで読んで取り込む。取込の中身は画面と共通(airmore-sales の server/masterSync.ts を
//   esbuild でまとめた masterSync.bundle.js。作り直しは airmore-sales で npm run build:functions)。
//   ・平日 7:00〜20:30(日本時間)に30分ごと。朝8時以降の最初の回で必ず1回取り込み、
//     それ以外はシートが更新されていたときだけ取り込む
//   ・画面の「今すぐ更新」は syncMasterSheetsNow を呼ぶ(スマホでもGoogleの認証画面を出さずに更新できる)
//   ※ 事前設定: 参照する各スプレッドシートを、サービスアカウント(GMAIL_SA_KEY の client_email)に「閲覧者」で共有
// ============================================================
const masterSync = require("./masterSync.bundle.js");

function _sheetId(url) {
  const m = String(url || "").match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
  if (!m) throw new Error("スプレッドシートのURLが不正です");
  const g = String(url).match(/[#?&]gid=(\d+)/);
  return { id: m[1], gid: g ? Number(g[1]) : null };
}
function _saSheetReader() {
  const { jwt } = sheetsAuth();
  const sheets = google.sheets({ version: "v4", auth: jwt });
  const drive = google.drive({ version: "v3", auth: jwt });
  const quote = (t) => "'" + String(t).replace(/'/g, "''") + "'";
  const tabsOf = async (id) => {
    const meta = await sheets.spreadsheets.get({ spreadsheetId: id, fields: "sheets(properties(sheetId,title))" });
    return (meta.data.sheets || []).map((s) => s.properties || {});
  };
  return {
    values: async (url) => {
      const { id, gid } = _sheetId(url);
      const tabs = await tabsOf(id);
      const target = (gid != null && tabs.find((t) => t.sheetId === gid)) || tabs[0];
      if (!target) throw new Error("シート(タブ)が見つかりませんでした");
      const r = await sheets.spreadsheets.values.get({ spreadsheetId: id, range: quote(target.title), majorDimension: "ROWS", valueRenderOption: "FORMATTED_VALUE" });
      return { values: r.data.values || [], sheetTitle: target.title };
    },
    tabs: async (url, match) => {
      const { id } = _sheetId(url);
      const titles = (await tabsOf(id)).map((t) => t.title).filter((t) => t && (!match || String(t).includes(String(match))));
      if (!titles.length) return [];
      const r = await sheets.spreadsheets.values.batchGet({ spreadsheetId: id, ranges: titles.map(quote), majorDimension: "ROWS", valueRenderOption: "FORMATTED_VALUE" });
      return (r.data.valueRanges || []).map((vr, i) => ({ title: titles[i], values: vr.values || [] }));
    },
    modified: async (url) => {
      const { id } = _sheetId(url);
      const r = await drive.files.get({ fileId: id, fields: "modifiedTime,lastModifyingUser(displayName)", supportsAllDrives: true });
      return { modifiedTime: r.data.modifiedTime || null, by: (r.data.lastModifyingUser && r.data.lastModifyingUser.displayName) || "" };
    },
  };
}
// 読めなかったとき(共有されていない等)の案内を付ける
function _explain(results) {
  const { email } = sheetsAuth();
  return results.map((x) =>
    x.status === "error" && /403|404|permission|not found|caller does not have/i.test(x.msg)
      ? { ...x, msg: `サーバー用アカウントがシートを読めません。スプレッドシートを ${email} に「閲覧者」で共有してください。(${x.msg})` }
      : x
  );
}

// ============================================================
// 朝の更新確認: Hittatsuお知らせスペース(Googleチャット)へ知らせる
//   送り先の URL は secrets の CHAT_WEBHOOK(firebase functions:secrets:set CHAT_WEBHOOK)。社員の画面からは読めない。
//   平日8:00の取込のあとに1通。朝に未更新・エラーだった項目は、その日のうちに取り込めたら同じスレッドで追いかける。
//   平日14:00は在庫だけを読み直し(シートの変更の有無にかかわらず)、その結果を同じスレッドに1通(チャット報告 #92)。
//   その日の記録は syncLog/morningCheck({date, pending: {項目: 名前}})。
// ============================================================
const CHAT_WEBHOOK = defineSecret("CHAT_WEBHOOK");
async function postChat(text, threadKey) {
  const url = String(CHAT_WEBHOOK.value() || "").trim();
  if (!url) return;
  const u = url + (url.includes("?") ? "&" : "?") + "threadKey=" + encodeURIComponent(threadKey) + "&messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD";
  const r = await fetch(u, { method: "POST", headers: { "Content-Type": "application/json; charset=UTF-8" }, body: JSON.stringify({ text }) });
  if (!r.ok) throw new Error(`Googleチャットへの送信に失敗しました(${r.status}) ${(await r.text()).slice(0, 200)}`);
}
async function chatMorningCheck(out) {
  const now = new Date();
  const today = masterSync.jstDay(now.getTime());
  const ref = admin.firestore().doc("syncLog/morningCheck");
  const last = (await ref.get()).data() || {};
  const thread = "hittatsu-morning-" + today;
  if (masterSync.isMorningRun(now) && last.date !== today) {
    const items = masterSync.morningItems(out, now);
    const pending = Object.fromEntries(items.filter((x) => x.state !== "ok").map((x) => [x.key, x.label]));
    // 送信に失敗しても同じ朝に二重に送らないよう、先に記録する
    await ref.set({ date: today, at: now.toISOString(), pending, items: items.map((x) => x.line) });
    await postChat(masterSync.morningText(items, now, APP_BASE_URL), thread);
    return;
  }
  // 14:00 の在庫の読み直しの結果を、朝と同じスレッドに1通(チャット報告 #92)
  let pendingNow = last.pending || {};
  if (masterSync.isAfternoonStockRun(now)) {
    const aRef = admin.firestore().doc("syncLog/afternoonStock");
    const a = (await aRef.get()).data() || {};
    const text = a.date !== today ? masterSync.afternoonStockText(out, now, APP_BASE_URL) : null;
    if (text) {
      await aRef.set({ date: today, at: now.toISOString() });
      // 在庫は 14時の知らせで伝えるので、朝の追いかけからは外す
      if (last.date === today) {
        pendingNow = Object.fromEntries(Object.entries(pendingNow).filter(([k]) => !k.endsWith("|stocks")));
        await ref.update({ pending: pendingNow });
      }
      await postChat(text, thread);
    }
  }
  if (last.date === today && Object.keys(pendingNow).length) {
    const f = masterSync.morningFollowUps(out, pendingNow, now);
    if (!f.texts.length) return;
    await ref.update({ pending: f.remaining });
    for (const t of f.texts) await postChat(t, thread);
  }
}

exports.syncMasterSheets = onSchedule(
  { schedule: "0,30 7-20 * * 1-5", timeZone: "Asia/Tokyo", secrets: [GMAIL_SA_KEY, CHAT_WEBHOOK], memory: "1GiB", timeoutSeconds: 540 },
  async () => {
    const out = _explain(
      await masterSync.runMasterSync({ db: admin.firestore(), FieldPath: admin.firestore.FieldPath, serverTs: () => admin.firestore.FieldValue.serverTimestamp(), sheets: _saSheetReader(), log: console.log })
    );
    const done = out.filter((x) => x.status !== "skip");
    if (done.length) console.log("[syncMasterSheets]", JSON.stringify(done));
    try {
      await chatMorningCheck(out);
    } catch (e) {
      console.error("[chatMorningCheck] failed:", e && e.message);
    }
    // 削除済みの印の文書を本当に消す(日本時間で1日1回、その日の最初の回)
    try {
      const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
      const ref = admin.firestore().doc("syncLog/purge");
      const last = (await ref.get()).data();
      if (!last || last.date !== today) {
        const purged = await masterSync.purgeDeleted({ db: admin.firestore(), FieldPath: admin.firestore.FieldPath, serverTs: () => admin.firestore.FieldValue.serverTimestamp(), sheets: _saSheetReader() });
        await ref.set({ date: today, at: new Date().toISOString(), purged });
        if (Object.keys(purged).length) console.log("[purgeDeleted]", JSON.stringify(purged));
      }
    } catch (e) {
      console.error("[purgeDeleted] failed:", e && e.message);
    }
    // 得意先・商品の取込で数千件が変わったときは、商談管理の一覧のまとめを作り直す
    //   (まとめ以降に変わった文書は画面が1件ずつ読むため、取込の後にまとめておくと開くときの読み込みが少ない)
    try {
      if (done.some((x) => x.status === "done" && /customers|products|dedupe|stocks/.test(x.which || ""))) {
        const snap = await masterSync.buildSnapshots(_snapCtx(), { root: "sales3", ws: "shared" });
        console.log("[buildSnapshots] after import", JSON.stringify(snap));
      }
    } catch (e) {
      console.error("[buildSnapshots] failed:", e && e.message);
    }
  }
);

// ============================================================
// 一覧のまとめ(端末に控えを持たない画面が、開くたびに少ない読み込みで一覧を受け取るため)。毎日 5:00(土日も)
// ============================================================
const _snapCtx = () => ({ db: admin.firestore(), FieldPath: admin.firestore.FieldPath, serverTs: () => admin.firestore.FieldValue.serverTimestamp(), sheets: _saSheetReader() });
exports.buildListSnapshots = onSchedule(
  { schedule: "0 5 * * *", timeZone: "Asia/Tokyo", secrets: [GMAIL_SA_KEY], memory: "1GiB", timeoutSeconds: 540 },
  async () => {
    const out = await masterSync.buildSnapshots(_snapCtx());
    await admin.firestore().doc("syncLog/snapshots").set({ at: new Date().toISOString(), lists: out });
    console.log("[buildListSnapshots]", JSON.stringify(out));
  }
);

// オーナー(最上位権限)か。Firestoreルールの _isOwner と同じ判定
async function isOwnerEmail(email) {
  const e = String(email || "").toLowerCase();
  if (!e) return false;
  if (e === "sarazawa@n-airmore.com") return true;
  const roles = (await admin.firestore().doc("globalBudget/userRoles").get()).data() || {};
  return (roles.map || {})[e] === "owner";
}

// 商談管理のデータを1つにまとめる(オーナーのみ)。dryRun=true は件数の報告だけ
exports.consolidateSales = onCall(
  { secrets: [GMAIL_SA_KEY], memory: "1GiB", timeoutSeconds: 540 },
  async (req) => {
    if (!req.auth) throw new HttpsError("unauthenticated", "ログインが必要です");
    const email = String(req.auth.token.email || "").toLowerCase();
    if (!(await isOwnerEmail(email))) throw new HttpsError("permission-denied", "オーナーだけが実行できます");
    const dryRun = !!(req.data && req.data.dryRun);
    const order = ["エアモア", "MOBILY", "ニモマケズHD"];
    const res = await masterSync.consolidateSalesData({ db: admin.firestore(), FieldPath: admin.firestore.FieldPath, serverTs: () => admin.firestore.FieldValue.serverTimestamp(), sheets: _saSheetReader() }, order, dryRun);
    if (!dryRun) console.log("[consolidateSales]", email, JSON.stringify(res.written || {}));
    return res;
  }
);

exports.syncMasterSheetsNow = onCall(
  { secrets: [GMAIL_SA_KEY], memory: "1GiB", timeoutSeconds: 300 },
  async (req) => {
    if (!req.auth) throw new HttpsError("unauthenticated", "ログインが必要です");
    if (!(await isAllowedEmail(req.auth.token.email))) throw new HttpsError("permission-denied", "許可されていないアカウントです");
    const { ws, which, cid } = req.data || {};
    // 削除済みの印の文書を今すぐ消す(オーナーの操作。2026-10-21 までオーナーの確認が抜けていた)
    if (which === "purge") {
      if (!(await isOwnerEmail(req.auth.token.email))) throw new HttpsError("permission-denied", "オーナーだけが実行できます");
      const purged = await masterSync.purgeDeleted({ db: admin.firestore(), FieldPath: admin.firestore.FieldPath, serverTs: () => admin.firestore.FieldValue.serverTimestamp(), sheets: _saSheetReader() });
      await admin.firestore().doc("syncLog/purge").set({ date: new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10), at: new Date().toISOString(), purged, by: req.auth.token.email });
      return { results: [{ ws: "*", which: "purge", status: "done", msg: Object.entries(purged).map(([k, v]) => k + " " + v + "件").join("、") || "消すものはありませんでした" }] };
    }
    // 一覧のまとめを今すぐ作り直す
    if (which === "snapshots") {
      const lists = await masterSync.buildSnapshots(_snapCtx());
      await admin.firestore().doc("syncLog/snapshots").set({ at: new Date().toISOString(), lists, by: req.auth.token.email });
      return { results: [{ ws: "*", which: "snapshots", status: "done", msg: Object.entries(lists).map(([k, v]) => k + " " + v + "件").join("、") }] };
    }
    if (!which || !["customers", "products", "stocks", "sales"].includes(which)) throw new HttpsError("invalid-argument", "取り込む項目が不正です");
    if (which !== "sales" && !ws) throw new HttpsError("invalid-argument", "会社が指定されていません");
    const out = await masterSync.runMasterSync({
      db: admin.firestore(),
      FieldPath: admin.firestore.FieldPath, serverTs: () => admin.firestore.FieldValue.serverTimestamp(),
      sheets: _saSheetReader(),
      force: { ws: which === "sales" ? undefined : String(ws), which, cid: cid ? String(cid) : undefined },
    });
    return { results: _explain(out) };
  }
);

// ============================================================
// Hittatsuボット(Googleチャット): 「Hittatsuお知らせ」スペースで @Hittatsu Bot 宛てに送られたバグ報告を受け付ける
//   受け付けた報告は非公開リポジトリ sarazawa-ui/Hittatsu に課題(issue、題名の先頭が【チャット報告】)として登録する。
//   Claude が定期的に確認して修正を用意し、本番への反映は Yuta さんの OK のあと。
//   GitHub の鍵は secrets の GITHUB_ISSUE_TOKEN(Hittatsu リポジトリの Issues 読み書きだけを許可したもの)。
//   Google からの呼び出しかどうかは Authorization ヘッダーの署名付きトークンで確かめる
//   (Chat API の構成画面の「認証対象」が HTTP エンドポイント URL・プロジェクト番号のどちらでも受け付ける)。
//   同じ投稿が再送されても課題を二重に作らないよう、受付の記録を chatBot/reports/items/{投稿ID} に残す。
// ============================================================
const GITHUB_ISSUE_TOKEN = defineSecret("GITHUB_ISSUE_TOKEN");
const BOT_URL = "https://asia-northeast1-airmore-task-management-app.cloudfunctions.net/hittatsuChatBot";
const BUG_REPO = "sarazawa-ui/Hittatsu";
const CHAT_ISSUER = "chat@system.gserviceaccount.com";
const ADDON_SA = /^service-\d+@gcp-sa-gsuiteaddons\.iam\.gserviceaccount\.com$/;
const _authClient = new google.auth.OAuth2();
let _projectNumber;
async function _numericProjectId() {
  if (_projectNumber) return _projectNumber;
  const r = await fetch("http://metadata.google.internal/computeMetadata/v1/project/numeric-project-id", { headers: { "Metadata-Flavor": "Google" } });
  _projectNumber = (await r.text()).trim();
  return _projectNumber;
}
async function verifyChatRequest(authHeader) {
  const m = /^Bearer\s+(\S+)$/.exec(authHeader || "");
  if (!m) return false;
  const token = m[1];
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1] || "", "base64url").toString());
    if (claims.iss === CHAT_ISSUER) {
      // 認証対象 = プロジェクト番号: Chat 専用の鍵で署名されたトークン
      const certs = await (await fetch("https://www.googleapis.com/service_accounts/v1/metadata/x509/" + CHAT_ISSUER)).json();
      await _authClient.verifySignedJwtWithCertsAsync(token, certs, await _numericProjectId(), [CHAT_ISSUER]);
      return true;
    }
    // 認証対象 = HTTP エンドポイント URL: Google が署名した ID トークン
    const t = (await _authClient.verifyIdToken({ idToken: token, audience: BOT_URL })).getPayload();
    return !!t.email_verified && (t.email === CHAT_ISSUER || ADDON_SA.test(t.email || ""));
  } catch (e) {
    console.warn("[hittatsuChatBot] token rejected:", e && e.message);
    return false;
  }
}

// 従来の Chat アプリ形式と、Workspace アドオン形式のどちらの呼び出しも同じ形にそろえる
function parseChatEvent(body) {
  if (body && body.chat) {
    const c = body.chat;
    const p = c.messagePayload || c.addedToSpacePayload || {};
    const kind = c.messagePayload ? "MESSAGE" : c.addedToSpacePayload ? "ADDED_TO_SPACE" : "OTHER";
    return { addon: true, kind, message: p.message || null, space: p.space || (p.message && p.message.space) || null, user: c.user || null };
  }
  return { addon: false, kind: (body && body.type) || "OTHER", message: (body && body.message) || null, space: (body && body.space) || null, user: (body && body.user) || null };
}
function chatReply(ev, text) {
  if (ev.addon) return { hostAppDataAction: { chatDataAction: { createMessageAction: { message: { text } } } } };
  return { text };
}

const BOT_HELP = [
  "Hittatsu Bot です。",
  "",
  "■ 不具合の報告",
  "このスペースで「@Hittatsu Bot」を付けて、次の形で送ってください。",
  "",
  "【バグ報告】",
  "・画面:",
  "・日時:",
  "・行った操作:",
  "・起きたこと:",
  "・本来の動き:",
  "・再現するか:",
  "・使用端末:",
  "・緊急度:",
  "",
  "スクリーンショットも添付してください。受け付けると受付番号をお返しします。",
  "緊急度に「業務が止まっている」と書いた報告は、緊急としてすぐに対応します。",
  "",
  "■ 対応状況の確認",
  "「@Hittatsu Bot 進捗 12」のように、受付番号を付けて送ってください。",
].join("\n");
const isBugReport = (t) => /バグ|不具合|エラー|おかしい|動かない/.test(t);
// 緊急の報告: テンプレートの緊急度で「業務が止まっている」を選んだもの。題名に【緊急】を付け、Claude がすぐ修正して反映する
const isUrgent = (t) => /業務が止まって/.test(t);
// 「進捗 12」「#12 の状況」「受付番号12」などから受付番号を取り出す(進捗の問い合わせでなければ null)
function progressQuery(t) {
  if (!/進捗|状況|どうなって|受付番号/.test(t)) return null;
  const m = /#?\s*([0-9０-９]{1,6})/.exec(t);
  return m ? Number(m[1].replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0))) : null;
}
const _jst = (iso) => new Date(new Date(iso).getTime() + 9 * 3600e3).toISOString().slice(5, 16).replace("-", "/").replace("T", " ");
// 課題の状態とラベル(Claude が付ける「対応中」「確認待ち」)から、報告者向けの進捗文を作る
function progressText(n, issue) {
  if (!issue || !/^【チャット報告】/.test(issue.title || "")) return `受付番号 ${n} の報告は見つかりませんでした。番号をご確認ください。`;
  const head = `受付番号 ${n}「${issue.title.replace(/^【チャット報告】/, "")}」は、`;
  const labels = (issue.labels || []).map((l) => (typeof l === "string" ? l : l.name));
  if (issue.state === "closed") {
    if (issue.state_reason === "not_planned") return head + "対応を見送りました。詳しくは管理者にお問い合わせください。";
    return head + `修正が反映済みです(${_jst(issue.closed_at)})。画面再読込で新バージョンになります。`;
  }
  if (labels.includes("確認待ち")) return head + "修正ができあがり、管理者の確認待ちです。確認がとれしだい反映します。";
  if (labels.includes("対応中")) return head + "原因を調べて修正を作っているところです。";
  if (/^【チャット報告】【緊急】/.test(issue.title)) return head + `緊急として受け付け済みで、まもなく対応を始めます(受付 ${_jst(issue.created_at)})。`;
  return head + `受け付け済みで、まだ対応前です(受付 ${_jst(issue.created_at)})。平日9〜18時に1時間ごとに確認し、順に対応します。`;
}

function chatThreadUrl(message) {
  const m = /^spaces\/([^/]+)\/threads\/([^/]+)$/.exec((message && message.thread && message.thread.name) || "");
  return m ? `https://chat.google.com/room/${m[1]}/${m[2]}` : "";
}
// 報告に添付された画像などを Chat から受け取り、非公開の Hittatsu リポジトリの chat-attachments ブランチに置く
//   (課題に画像を直接付ける API は無いため。課題の本文から開ける・修正するときに Claude が読める)
//   Chat からの受け取りはアプリとしての認証(chat.bot)、置くのは GITHUB_ISSUE_TOKEN(Contents の書き込みが必要)。
//   どちらかが使えないときは、これまでどおり「スレッドで確認」と書くだけにする
const ATTACH_BRANCH = "chat-attachments";
const ATTACH_MAX_BYTES = 8 * 1024 * 1024;
const ATTACH_MAX_COUNT = 4;
let _chatAuth = null;
async function chatAppToken() {
  if (!_chatAuth) _chatAuth = new google.auth.GoogleAuth({ scopes: ["https://www.googleapis.com/auth/chat.bot"] });
  const c = await _chatAuth.getClient();
  const t = await c.getAccessToken();
  return (t && t.token) || t;
}
async function downloadChatAttachment(a) {
  const rn = a && a.attachmentDataRef && a.attachmentDataRef.resourceName;
  if (!rn) return null; // Google ドライブのファイルなどは取り込まない
  const token = await chatAppToken();
  const r = await fetch(`https://chat.googleapis.com/v1/media/${String(rn).split("/").map(encodeURIComponent).join("/")}?alt=media`, {
    headers: { Authorization: "Bearer " + token },
  });
  if (!r.ok) throw new Error(`Chat から添付を受け取れませんでした(${r.status})`);
  const buf = Buffer.from(await r.arrayBuffer());
  return buf.length > ATTACH_MAX_BYTES ? null : buf;
}
function _ghHeaders() {
  return {
    Authorization: "Bearer " + String(GITHUB_ISSUE_TOKEN.value() || "").trim(),
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "hittatsu-chat-bot",
    "Content-Type": "application/json",
  };
}
/** 添付を置くブランチが無ければ main から作る(初回だけ) */
async function ensureAttachBranch() {
  const h = _ghHeaders();
  const has = await fetch(`https://api.github.com/repos/${BUG_REPO}/git/ref/heads/${ATTACH_BRANCH}`, { headers: h });
  if (has.ok) return;
  const main = await fetch(`https://api.github.com/repos/${BUG_REPO}/git/ref/heads/main`, { headers: h });
  if (!main.ok) throw new Error(`GitHubのブランチを確認できませんでした(${main.status})`);
  const sha = (await main.json()).object.sha;
  const r = await fetch(`https://api.github.com/repos/${BUG_REPO}/git/refs`, { method: "POST", headers: h, body: JSON.stringify({ ref: `refs/heads/${ATTACH_BRANCH}`, sha }) });
  if (!r.ok && r.status !== 422) throw new Error(`GitHubに添付用のブランチを作れませんでした(${r.status})`);
}
async function putAttachmentToGitHub(path, buf, message) {
  let r = await putContent(path, buf, message);
  if (r.status === 404 || r.status === 422) {
    await ensureAttachBranch();
    r = await putContent(path, buf, message);
  }
  if (!r.ok) throw new Error(`GitHubに添付を置けませんでした(${r.status})`);
  return `https://github.com/${BUG_REPO}/blob/${ATTACH_BRANCH}/${path.split("/").map(encodeURIComponent).join("/")}`;
}
function putContent(path, buf, message) {
  return fetch(`https://api.github.com/repos/${BUG_REPO}/contents/${path.split("/").map(encodeURIComponent).join("/")}`, {
    method: "PUT",
    headers: _ghHeaders(),
    body: JSON.stringify({ message, content: buf.toString("base64"), branch: ATTACH_BRANCH }),
  });
}
function attachmentName(a, i) {
  const raw = String((a && (a.contentName || a.name)) || `file${i + 1}`).split("/").pop();
  const ext = (/\.[A-Za-z0-9]{1,8}$/.exec(raw) || [""])[0];
  const base = raw.slice(0, raw.length - ext.length).replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "file";
  return `${i + 1}-${base}${ext.toLowerCase()}`;
}
/** 添付を置いて、{ name, url, image } の一覧を返す(置けなかったものは url なし) */
async function saveChatAttachments(msg, deps) {
  const list = (msg.attachment || []).slice(0, ATTACH_MAX_COUNT);
  if (!list.length) return [];
  const at = msg.createTime ? new Date(msg.createTime) : new Date();
  const stamp = new Date(at.getTime() + 9 * 3600e3).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  const id = String(msg.name || "").split("/").pop().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24) || "msg";
  const started = Date.now();
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    const name = (a && (a.contentName || a.name)) || `添付${i + 1}`;
    const image = /^image\//.test(String((a && a.contentType) || ""));
    // 応答の期限(30秒)に間に合うよう、15秒を過ぎたら残りはスレッドでの確認にする
    if (Date.now() - started > 15000) { out.push({ name, image }); continue; }
    try {
      const buf = await deps.downloadAttachment(a);
      if (!buf) { out.push({ name, image }); continue; }
      const url = await deps.putAttachment(`chat-reports/${stamp}-${id}/${attachmentName(a, i)}`, buf, `チャット報告の添付: ${name}`);
      out.push({ name, image, url });
    } catch (e) {
      console.warn("[hittatsuChatBot] attachment skipped:", e && e.message);
      out.push({ name, image });
    }
  }
  return out;
}
function attachmentLines(saved) {
  if (!saved.length) return ["添付: なし"];
  const ok = saved.filter((f) => f.url);
  const rest = saved.filter((f) => !f.url).map((f) => f.name);
  const lines = [`添付: ${saved.map((f) => f.name).join("、")}${rest.length ? `(${rest.join("、")}はスレッドで確認)` : ""}`];
  for (const f of ok) lines.push("", f.image ? `![${f.name}](${f.url}?raw=true)` : `[${f.name}](${f.url})`);
  return lines;
}

function bugIssue(ev, text, saved) {
  const msg = ev.message || {};
  const who = (msg.sender && msg.sender.displayName) || (ev.user && ev.user.displayName) || "不明";
  const at = msg.createTime ? new Date(msg.createTime) : new Date();
  const jst = new Date(at.getTime() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
  const lines = text.split("\n").map((s) => s.replace(/^【バグ報告】|^[・\s]+/g, "").trim()).filter((s) => s);
  // 題名は「起きたこと」の行を優先し、なければ最初の行
  const what = lines.find((s) => /^起きたこと\s*[:：]\s*\S/.test(s));
  const first = (what ? what.replace(/^起きたこと\s*[:：]\s*/, "") : lines[0]) || "(本文なし)";
  const files = saved || (msg.attachment || []).map((a) => ({ name: a.contentName || a.name })).filter((f) => f.name);
  const url = chatThreadUrl(msg);
  const urgent = isUrgent(text);
  return {
    title: "【チャット報告】" + (urgent ? "【緊急】" : "") + first.slice(0, 60),
    body: [
      `報告者: ${who}`,
      `日時: ${jst}(日本時間)`,
      ...(url ? [`スレッド: ${url}`] : []),
      ...(saved ? attachmentLines(saved) : [files.length ? `添付: ${files.map((f) => f.name).join("、")}(画像はスレッドで確認)` : "添付: なし"]),
      "",
      "### 報告内容",
      "```",
      text.replace(/```/g, "ʼʼʼ"),
      "```",
      "",
      "---",
      urgent
        ? "Googleチャット「Hittatsuお知らせ」スペースの Hittatsu Bot が自動で登録しました。緊急(業務が止まっている)のため、CI合格で本番に反映します(データ変更を伴う修正は Yuta さんの OK のあと)。"
        : "Googleチャット「Hittatsuお知らせ」スペースの Hittatsu Bot が自動で登録しました。本番への反映は Yuta さんの OK のあとです。",
    ].join("\n"),
  };
}
async function createBugIssue(issue) {
  const r = await fetch(`https://api.github.com/repos/${BUG_REPO}/issues`, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + String(GITHUB_ISSUE_TOKEN.value() || "").trim(),
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "hittatsu-chat-bot",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(issue),
  });
  if (!r.ok) throw new Error(`GitHubへの登録に失敗しました(${r.status}) ${(await r.text()).slice(0, 200)}`);
  return (await r.json()).number;
}
async function getBugIssue(n) {
  const r = await fetch(`https://api.github.com/repos/${BUG_REPO}/issues/${n}`, {
    headers: {
      Authorization: "Bearer " + String(GITHUB_ISSUE_TOKEN.value() || "").trim(),
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "hittatsu-chat-bot",
    },
  });
  if (r.status === 404 || r.status === 410) return null;
  if (!r.ok) throw new Error(`GitHubの確認に失敗しました(${r.status})`);
  const j = await r.json();
  return j.pull_request ? null : j;
}

async function handleChatEvent(ev, deps) {
  if (ev.kind === "ADDED_TO_SPACE") return chatReply(ev, BOT_HELP);
  if (ev.kind !== "MESSAGE" || !ev.message) return {};
  const text = String(ev.message.argumentText || ev.message.text || "").replace(/@Hittatsu ?Bot/gi, "").trim();
  // 長いバグ報告の本文に「状況」と数字が入っていても報告として扱う
  const asked = /【バグ報告】/.test(text) || (text.length > 40 && isBugReport(text)) ? null : progressQuery(text);
  if (asked) {
    try {
      return chatReply(ev, progressText(asked, await deps.getIssue(asked)));
    } catch (e) {
      console.error("[hittatsuChatBot] progress failed:", e && e.message);
      return chatReply(ev, "申し訳ありません。いま進捗を確認できませんでした。少し時間をおいてもう一度お試しください。");
    }
  }
  if (!isBugReport(text) || text.replace(/【バグ報告】/, "").trim().length < 8) return chatReply(ev, BOT_HELP);
  const key = String(ev.message.name || "").replace(/\//g, "_");
  const ref = key ? deps.db.doc("chatBot/reports/items/" + key) : null;
  const seen = ref ? (await ref.get()).data() : null;
  if (seen && seen.issue) return chatReply(ev, `受け付けました(受付番号 ${seen.issue})。`);
  try {
    const saved = deps.saveAttachments ? await deps.saveAttachments(ev.message) : null;
    const issue = bugIssue(ev, text, saved);
    const n = await deps.createIssue(issue);
    // 反映したときの「アプリを更新しました」で報告者にメンションできるよう、報告者の Chat ID(users/数字)も残す
    const sender = String((ev.message.sender && ev.message.sender.name) || (ev.user && ev.user.name) || "");
    if (ref) await ref.set({ issue: n, at: new Date().toISOString(), title: issue.title, ...(/^users\/\d+$/.test(sender) ? { sender } : {}) });
    if (isUrgent(text)) return chatReply(ev, `緊急として受け付けました(受付番号 ${n})。すぐに修正に取りかかり、できしだい反映します。反映したらこのスペースでお知らせします。`);
    return chatReply(ev, `受け付けました(受付番号 ${n})。内容を確認して修正を用意し、管理者の確認のあと反映します。反映したらこのスペースでお知らせします。`);
  } catch (e) {
    console.error("[hittatsuChatBot] report failed:", e && e.message);
    return chatReply(ev, "申し訳ありません。受付に失敗しました。お手数ですが、管理者に直接お知らせください。");
  }
}

exports.hittatsuChatBot = onRequest({ secrets: [GITHUB_ISSUE_TOKEN], timeoutSeconds: 30 }, async (req, res) => {
  if (req.method !== "POST" || !(await verifyChatRequest(req.get("authorization")))) {
    res.status(401).send("unauthorized");
    return;
  }
  const ev = parseChatEvent(req.body);
  res.json(await handleChatEvent(ev, {
    db: admin.firestore(),
    createIssue: createBugIssue,
    getIssue: getBugIssue,
    saveAttachments: (msg) => saveChatAttachments(msg, { downloadAttachment: downloadChatAttachment, putAttachment: putAttachmentToGitHub }),
  }));
});
