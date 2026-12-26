// 借款的狀態操作（第 7 階段）：同意、全部同意、否定、撤回、修改重送、刪除、查看紀錄
//
// 規則（誰能做什麼）：
//   待確認 pending  ：對方（不是記帳的人）可以「同意」或「否定」；記帳的人可以「撤回」
//   被否定 rejected ：記帳的人可以「修改重送」或「刪除」
// 每個操作都用「條件式更新」：只有狀態正確、身分正確時才會成功，避免兩個人同時按造成錯亂。

import { requireUser } from './auth.js';
import { loadLedgerContext, getLoan, fieldName } from './loans.js';
import { missingFields, sanitizeDraft } from './parse/index.js';
import { todayIn } from './parse/dates.js';
import { notify } from './notify.js';
import { HttpError, json, readJson, nowIso, cleanText } from './util.js';
import { resolveCategory } from './categories.js';
import { requireMyLedger } from './ledgers.js';

/** 讀取一筆借款（只限自己的帳本），找不到就 404 */
async function loadLoanRow(env, lc, loanId) {
  const row = await env.DB.prepare('SELECT * FROM loans WHERE id = ? AND ledger_id = ?').bind(loanId, lc.ledgerId).first();
  if (!row) throw new HttpError(404, '找不到這筆紀錄，可能已被刪除', 'not_found');
  return row;
}

function snapshot(row) {
  return JSON.stringify({ amount: row.amount, item: row.item, date: row.loan_date, lenderId: row.lender_id, borrowerId: row.borrower_id });
}

function logEvent(env, row, actorId, action, fromStatus, toStatus, note = null, snap = snapshot(row)) {
  return env.DB.prepare(
    `INSERT INTO loan_events (loan_id, ledger_id, actor_id, action, from_status, to_status, note, snapshot)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(row.id, row.ledger_id, actorId, action, fromStatus, toStatus, note, snap);
}

/** 狀態不符時的白話錯誤 */
function stateError(row, expected) {
  const names = { pending: '待確認', unpaid: '未還', repay_pending: '已還待確認', paid: '已還', rejected: '被否定' };
  return new HttpError(409, `這筆目前是「${names[row.status] || row.status}」，不能${expected}（可能對方剛剛已處理，請重新整理）`, 'bad_state');
}

// ───────── API ─────────

/** POST /api/loans/:id/approve：同意一筆 */
export async function approveLoan(request, env, { id }) {
  const user = await requireUser(request, env);
  const lc = await loadLedgerContext(env, user);
  return json(request, env, { ok: true, loan: await approveCore(env, user, lc, id) });
}

/** 同意的核心邏輯（網頁和 LINE 共用） */
export async function approveCore(env, user, lc, id) {
  const row = await loadLoanRow(env, lc, id);
  if (row.created_by === user.id) throw new HttpError(403, '自己記的帳要由對方同意喔', 'not_allowed');
  if (row.status !== 'pending') throw stateError(row, '同意');

  const now = nowIso();
  const res = await env.DB.prepare(
    "UPDATE loans SET status = 'unpaid', approved_at = ?, updated_at = ? WHERE id = ? AND ledger_id = ? AND status = 'pending' AND created_by <> ?",
  ).bind(now, now, id, lc.ledgerId, user.id).run();
  if (!res.meta.changes) throw stateError(await loadLoanRow(env, lc, id), '同意');
  await logEvent(env, row, user.id, 'approve', 'pending', 'unpaid').run();
  return getLoan(env, lc, id, user.id);
}

/** POST /api/loans/approve-all：一次同意所有「對方記的、待確認」的帳 */
export async function approveAll(request, env) {
  const user = await requireUser(request, env);
  const lc = await loadLedgerContext(env, user);
  const { results: rows } = await env.DB.prepare(
    "SELECT * FROM loans WHERE ledger_id = ? AND status = 'pending' AND created_by <> ?",
  ).bind(lc.ledgerId, user.id).all();
  if (!rows.length) return json(request, env, { ok: true, approved: 0 });

  const now = nowIso();
  const statements = [];
  for (const row of rows) {
    statements.push(
      env.DB.prepare(
        "UPDATE loans SET status = 'unpaid', approved_at = ?, updated_at = ? WHERE id = ? AND ledger_id = ? AND status = 'pending'",
      ).bind(now, now, row.id, lc.ledgerId),
      logEvent(env, row, user.id, 'approve', 'pending', 'unpaid', '全部同意'),
    );
  }
  await env.DB.batch(statements); // 全部一起成功或一起失敗
  return json(request, env, { ok: true, approved: rows.length });
}

/** POST /api/loans/:id/reject：否定一筆（可附原因），並通知記帳的人 */
export async function rejectLoan(request, env, { id }) {
  const user = await requireUser(request, env);
  const lc = await loadLedgerContext(env, user);
  const body = await readJson(request).catch(() => ({}));
  const reason = cleanText(body.reason, 100) || null;
  return json(request, env, { ok: true, loan: await rejectCore(env, user, lc, id, reason) });
}

/** 否定的核心邏輯（網頁和 LINE 共用） */
export async function rejectCore(env, user, lc, id, reason = null) {
  const row = await loadLoanRow(env, lc, id);
  if (row.created_by === user.id) throw new HttpError(403, '自己記的帳不能否定，可以用「撤回」', 'not_allowed');
  if (row.status !== 'pending') throw stateError(row, '否定');

  const res = await env.DB.prepare(
    "UPDATE loans SET status = 'rejected', reject_reason = ?, updated_at = ? WHERE id = ? AND ledger_id = ? AND status = 'pending' AND created_by <> ?",
  ).bind(reason, nowIso(), id, lc.ledgerId, user.id).run();
  if (!res.meta.changes) throw stateError(await loadLoanRow(env, lc, id), '否定');
  await logEvent(env, row, user.id, 'reject', 'pending', 'rejected', reason).run();
  notify(env, { type: 'rejected', toUserId: row.created_by, loanId: id, actorId: user.id, note: reason });
  return getLoan(env, lc, id, user.id);
}

/** POST /api/loans/:id/withdraw：對方同意前，記帳的人撤回（直接移除） */
export async function withdrawLoan(request, env, { id }) {
  const user = await requireUser(request, env);
  const lc = await loadLedgerContext(env, user);
  const row = await loadLoanRow(env, lc, id);
  if (row.created_by !== user.id) throw new HttpError(403, '只有記帳的人可以撤回', 'not_allowed');
  if (row.status !== 'pending') throw stateError(row, '撤回');

  const res = await env.DB.prepare(
    "DELETE FROM loans WHERE id = ? AND ledger_id = ? AND status = 'pending' AND created_by = ?",
  ).bind(id, lc.ledgerId, user.id).run();
  if (!res.meta.changes) throw stateError(await loadLoanRow(env, lc, id), '撤回');
  await logEvent(env, row, user.id, 'withdraw', 'pending', null).run();
  return json(request, env, { ok: true });
}

/** PUT /api/loans/:id：被否定後，記帳的人修改並重送（回到待確認） */
export async function resubmitLoan(request, env, { id }) {
  const user = await requireUser(request, env);
  const lc = await loadLedgerContext(env, user);
  const row = await loadLoanRow(env, lc, id);
  if (row.created_by !== user.id) throw new HttpError(403, '只有記帳的人可以修改', 'not_allowed');
  if (row.status !== 'rejected') throw stateError(row, '修改重送');

  const resubmitBody = await readJson(request);
  const fields = sanitizeDraft(resubmitBody);
  const missing = missingFields(fields);
  if (missing.length) throw new HttpError(400, `還有欄位沒填好：${missing.map(fieldName).join('、')}`, 'missing_fields');
  if (fields.date > todayIn(env.APP_TIMEZONE || 'Asia/Taipei')) throw new HttpError(400, '日期不能是未來的日子喔', 'future_date');

  const lenderId = fields.direction === 'me_lent' ? user.id : lc.partner.id;
  const borrowerId = fields.direction === 'me_lent' ? lc.partner.id : user.id;
  const category = await resolveCategory(env, lc.ledgerId, fields.item, resubmitBody && resubmitBody.category); // 有指定就用指定的，否則依目前規則分類
  const res = await env.DB.prepare(
    `UPDATE loans SET amount = ?, item = ?, loan_date = ?, lender_id = ?, borrower_id = ?, category = ?,
            status = 'pending', reject_reason = NULL, updated_at = ?
      WHERE id = ? AND ledger_id = ? AND status = 'rejected' AND created_by = ?`,
  ).bind(fields.amount, fields.item, fields.date, lenderId, borrowerId, category, nowIso(), id, lc.ledgerId, user.id).run();
  if (!res.meta.changes) throw stateError(await loadLoanRow(env, lc, id), '修改重送');

  const snap = JSON.stringify({ amount: fields.amount, item: fields.item, date: fields.date, lenderId, borrowerId });
  await logEvent(env, row, user.id, 'resubmit', 'rejected', 'pending', null, snap).run();
  notify(env, { type: 'resubmitted', toUserId: lc.partner.id, loanId: id, actorId: user.id });
  return json(request, env, { ok: true, loan: await getLoan(env, lc, id, user.id) });
}

// ───────── 第 8 階段：還款 ─────────

/** POST /api/loans/:id/repay：任一方標記「已還款」→ 已還待確認，並通知另一方 */
export async function requestRepay(request, env, { id }) {
  const user = await requireUser(request, env);
  const lc = await loadLedgerContext(env, user);
  const row = await loadLoanRow(env, lc, id);
  if (row.status !== 'unpaid') throw stateError(row, '標記還款');
  if (row.withdraw_requested_by) throw new HttpError(409, '這筆正在申請撤回，請先等對方回覆或取消撤回', 'withdraw_pending');
  // 實際還款人（歷史紀錄的花費歸屬）：只能是這筆的借出人或欠款人；沒指定就是欠錢的人
  const body = await readJson(request).catch(() => ({}));
  const repaidBy = body && body.repaidBy ? String(body.repaidBy) : row.borrower_id;
  if (![row.lender_id, row.borrower_id].includes(repaidBy)) throw new HttpError(400, '還款人只能是這筆帳的兩個人之一', 'bad_repayer');

  const res = await env.DB.prepare(
    "UPDATE loans SET status = 'repay_pending', repay_requested_by = ?, repaid_by = ?, updated_at = ? WHERE id = ? AND ledger_id = ? AND status = 'unpaid' AND withdraw_requested_by IS NULL",
  ).bind(user.id, repaidBy, nowIso(), id, lc.ledgerId).run();
  if (!res.meta.changes) throw stateError(await loadLoanRow(env, lc, id), '標記還款');
  const note = repaidBy === row.borrower_id ? null : '由借出的人自己負擔';
  await logEvent(env, row, user.id, 'request_repay', 'unpaid', 'repay_pending', note).run();
  notify(env, { type: 'repay_pending', toUserId: lc.partner.id, loanId: id, actorId: user.id });
  return json(request, env, { ok: true, loan: await getLoan(env, lc, id, user.id) });
}

/** 批次操作（全部已還／全部確認）一次最多幾筆；超過就直接拒絕，不靜默只處理一部分 */
const MAX_BATCH = 200;

/**
 * POST /api/loans/repay-all：一次把多筆「未還」標記為已還款 → 全部變成「已還待確認」
 *  body.ids   ：確認畫面上列出的那幾筆（只處理這些，避免確認後才冒出來的新帳也被一起標記）
 *  body.payer ：'borrower'＝各筆由欠錢的人還（預設）；'lender'＝借出的人自己負擔
 *  只會通知對方一次（不會一筆一則）
 */
export async function repayAll(request, env) {
  const user = await requireUser(request, env);
  const lc = await loadLedgerContext(env, user);
  const body = await readJson(request).catch(() => ({}));
  const ids = Array.isArray(body && body.ids) ? [...new Set(body.ids.map(String))] : [];
  const payer = body && body.payer === 'lender' ? 'lender' : 'borrower';
  if (!ids.length) throw new HttpError(400, '沒有要標記的紀錄', 'no_ids');
  if (ids.length > MAX_BATCH) throw new HttpError(400, `一次最多只能處理 ${MAX_BATCH} 筆，請分批處理`, 'too_many');

  const marks = ids.map(() => '?').join(',');
  const { results: rows } = await env.DB.prepare(
    `SELECT * FROM loans WHERE ledger_id = ? AND status = 'unpaid' AND withdraw_requested_by IS NULL AND id IN (${marks})`,
  ).bind(lc.ledgerId, ...ids).all();
  if (rows.length !== ids.length) {
    throw new HttpError(409, '有幾筆的狀態剛剛變了（可能對方已處理），請重新整理後再試', 'bad_state');
  }

  const now = nowIso();
  const note = payer === 'lender' ? '全部已還（由借出的人自己負擔）' : '全部已還';
  const statements = [];
  for (const row of rows) {
    const repaidBy = payer === 'lender' ? row.lender_id : row.borrower_id;
    statements.push(
      env.DB.prepare(
        "UPDATE loans SET status = 'repay_pending', repay_requested_by = ?, repaid_by = ?, updated_at = ? WHERE id = ? AND ledger_id = ? AND status = 'unpaid' AND withdraw_requested_by IS NULL",
      ).bind(user.id, repaidBy, now, row.id, lc.ledgerId),
      // 紀錄只在上一句真的改到這筆時才寫入：沒改到（例如剛被申請撤回）時 action 會變成 NULL，
      // 觸發 NOT NULL 錯誤，讓整批一起復原（D1 的 batch 出錯就全部不套用）
      env.DB.prepare(
        `INSERT INTO loan_events (loan_id, ledger_id, actor_id, action, from_status, to_status, note, snapshot)
         SELECT ?, ?, ?,
                CASE WHEN EXISTS (SELECT 1 FROM loans WHERE id = ? AND status = 'repay_pending' AND repay_requested_by = ? AND updated_at = ?)
                     THEN 'request_repay' ELSE NULL END,
                'unpaid', 'repay_pending', ?, ?`,
      ).bind(row.id, row.ledger_id, user.id, row.id, user.id, now, note, snapshot(row)),
    );
  }
  try {
    await env.DB.batch(statements); // 全部一起成功或一起失敗
  } catch (err) {
    if (/NOT NULL/i.test(String(err && err.message))) {
      throw new HttpError(409, '有幾筆的狀態剛剛變了（可能對方已處理或正在申請撤回），請重新整理後再試', 'bad_state');
    }
    throw err;
  }

  const total = rows.reduce((s, r) => s + Number(r.amount), 0);
  if (rows.length === 1) {
    notify(env, { type: 'repay_pending', toUserId: lc.partner.id, loanId: rows[0].id, actorId: user.id });
  } else {
    notify(env, {
      type: 'repay_pending_many', toUserId: lc.partner.id, loanId: rows[0].id, actorId: user.id,
      note: `${rows.length} 筆，合計 $${total.toLocaleString('en-US')}`,
    });
  }
  return json(request, env, { ok: true, marked: rows.length, total });
}

/** POST /api/loans/:id/confirm-repay：另一方確認 → 已還，並通知標記的人 */
export async function confirmRepay(request, env, { id }) {
  const user = await requireUser(request, env);
  const lc = await loadLedgerContext(env, user);
  const row = await loadLoanRow(env, lc, id);
  if (row.status !== 'repay_pending') throw stateError(row, '確認還款');
  if (row.repay_requested_by === user.id) throw new HttpError(403, '自己標記的還款要由對方確認喔', 'not_allowed');

  const now = nowIso();
  const res = await env.DB.prepare(
    "UPDATE loans SET status = 'paid', paid_at = ?, updated_at = ? WHERE id = ? AND ledger_id = ? AND status = 'repay_pending' AND repay_requested_by <> ?",
  ).bind(now, now, id, lc.ledgerId, user.id).run();
  if (!res.meta.changes) throw stateError(await loadLoanRow(env, lc, id), '確認還款');
  await logEvent(env, row, user.id, 'confirm_repay', 'repay_pending', 'paid').run();
  notify(env, { type: 'repay_confirmed', toUserId: row.repay_requested_by, loanId: id, actorId: user.id });
  return json(request, env, { ok: true, loan: await getLoan(env, lc, id, user.id) });
}

/**
 * POST /api/loans/confirm-repay-all：一次確認多筆「對方標記的已還款」→ 全部變成已還
 *  body.ids ：確認畫面上列出的那幾筆（只處理這些，避免確認後才冒出來的新標記被一起確認）
 *  只通知對方一次
 */
export async function confirmRepayAll(request, env) {
  const user = await requireUser(request, env);
  const lc = await loadLedgerContext(env, user);
  const body = await readJson(request).catch(() => ({}));
  const ids = Array.isArray(body && body.ids) ? [...new Set(body.ids.map(String))] : [];
  if (!ids.length) throw new HttpError(400, '沒有要確認的紀錄', 'no_ids');
  if (ids.length > MAX_BATCH) throw new HttpError(400, `一次最多只能處理 ${MAX_BATCH} 筆，請分批處理`, 'too_many');

  const marks = ids.map(() => '?').join(',');
  const { results: rows } = await env.DB.prepare(
    `SELECT * FROM loans WHERE ledger_id = ? AND status = 'repay_pending' AND repay_requested_by <> ? AND id IN (${marks})`,
  ).bind(lc.ledgerId, user.id, ...ids).all();
  if (rows.length !== ids.length) {
    throw new HttpError(409, '有幾筆的狀態剛剛變了（可能對方已取消標記），請重新整理後再試', 'bad_state');
  }

  const now = nowIso();
  const statements = [];
  for (const row of rows) {
    statements.push(
      env.DB.prepare(
        "UPDATE loans SET status = 'paid', paid_at = ?, updated_at = ? WHERE id = ? AND ledger_id = ? AND status = 'repay_pending' AND repay_requested_by <> ?",
      ).bind(now, now, row.id, lc.ledgerId, user.id),
      logEvent(env, row, user.id, 'confirm_repay', 'repay_pending', 'paid', '全部確認已還'),
    );
  }
  await env.DB.batch(statements); // 全部一起成功或一起失敗

  const total = rows.reduce((s, r) => s + Number(r.amount), 0);
  const toUserId = rows[0].repay_requested_by;
  if (rows.length === 1) {
    notify(env, { type: 'repay_confirmed', toUserId, loanId: rows[0].id, actorId: user.id });
  } else {
    notify(env, {
      type: 'repay_confirmed_many', toUserId, loanId: rows[0].id, actorId: user.id,
      note: `${rows.length} 筆，合計 $${total.toLocaleString('en-US')}`,
    });
  }
  return json(request, env, { ok: true, confirmed: rows.length, total });
}

/** POST /api/loans/:id/cancel-repay：標記的人按錯了，取消還款標記 → 回到未還 */
export async function cancelRepay(request, env, { id }) {
  const user = await requireUser(request, env);
  const lc = await loadLedgerContext(env, user);
  const row = await loadLoanRow(env, lc, id);
  if (row.status !== 'repay_pending') throw stateError(row, '取消還款標記');
  if (row.repay_requested_by !== user.id) throw new HttpError(403, '只有標記還款的人可以取消；你可以按「還沒收到」', 'not_allowed');

  const res = await env.DB.prepare(
    "UPDATE loans SET status = 'unpaid', repay_requested_by = NULL, repaid_by = NULL, updated_at = ? WHERE id = ? AND ledger_id = ? AND status = 'repay_pending' AND repay_requested_by = ?",
  ).bind(nowIso(), id, lc.ledgerId, user.id).run();
  if (!res.meta.changes) throw stateError(await loadLoanRow(env, lc, id), '取消還款標記');
  await logEvent(env, row, user.id, 'cancel_repay', 'repay_pending', 'unpaid').run();
  return json(request, env, { ok: true, loan: await getLoan(env, lc, id, user.id) });
}

/** POST /api/loans/:id/decline-repay：對方說「還沒收到」→ 退回未還（可附原因），並通知標記的人 */
export async function declineRepay(request, env, { id }) {
  const user = await requireUser(request, env);
  const lc = await loadLedgerContext(env, user);
  const body = await readJson(request).catch(() => ({}));
  const reason = cleanText(body.reason, 100) || null;
  const row = await loadLoanRow(env, lc, id);
  if (row.status !== 'repay_pending') throw stateError(row, '退回還款');
  if (row.repay_requested_by === user.id) throw new HttpError(403, '自己標記的還款請用「取消標記」', 'not_allowed');

  const res = await env.DB.prepare(
    "UPDATE loans SET status = 'unpaid', repay_requested_by = NULL, repaid_by = NULL, updated_at = ? WHERE id = ? AND ledger_id = ? AND status = 'repay_pending' AND repay_requested_by <> ?",
  ).bind(nowIso(), id, lc.ledgerId, user.id).run();
  if (!res.meta.changes) throw stateError(await loadLoanRow(env, lc, id), '退回還款');
  await logEvent(env, row, user.id, 'decline_repay', 'repay_pending', 'unpaid', reason).run();
  notify(env, { type: 'repay_declined', toUserId: row.repay_requested_by, loanId: id, actorId: user.id, note: reason });
  return json(request, env, { ok: true, loan: await getLoan(env, lc, id, user.id) });
}

// ───────── 未還的帳申請撤回（要對方同意）─────────

/** POST /api/loans/:id/request-withdraw：任一方對「未還」的帳申請撤回，並通知對方 */
export async function requestWithdraw(request, env, { id }) {
  const user = await requireUser(request, env);
  const lc = await loadLedgerContext(env, user);
  const row = await loadLoanRow(env, lc, id);
  if (row.status !== 'unpaid') throw stateError(row, '申請撤回');
  if (row.withdraw_requested_by) throw new HttpError(409, '這筆已經在申請撤回了，請重新整理', 'bad_state');
  const res = await env.DB.prepare(
    "UPDATE loans SET withdraw_requested_by = ?, updated_at = ? WHERE id = ? AND ledger_id = ? AND status = 'unpaid' AND withdraw_requested_by IS NULL",
  ).bind(user.id, nowIso(), id, lc.ledgerId).run();
  if (!res.meta.changes) throw stateError(await loadLoanRow(env, lc, id), '申請撤回');
  await logEvent(env, row, user.id, 'request_withdraw', 'unpaid', 'unpaid').run();
  notify(env, { type: 'withdraw_requested', toUserId: lc.partner.id, loanId: id, actorId: user.id });
  return json(request, env, { ok: true, loan: await getLoan(env, lc, id, user.id) });
}

/** POST /api/loans/:id/cancel-withdraw：申請的人改變主意，取消申請 */
export async function cancelWithdraw(request, env, { id }) {
  const user = await requireUser(request, env);
  const lc = await loadLedgerContext(env, user);
  const row = await loadLoanRow(env, lc, id);
  if (!row.withdraw_requested_by) throw stateError(row, '取消撤回申請');
  if (row.withdraw_requested_by !== user.id) throw new HttpError(403, '只有申請撤回的人可以取消；你可以按「不同意」', 'not_allowed');
  const res = await env.DB.prepare(
    "UPDATE loans SET withdraw_requested_by = NULL, updated_at = ? WHERE id = ? AND ledger_id = ? AND withdraw_requested_by = ?",
  ).bind(nowIso(), id, lc.ledgerId, user.id).run();
  if (!res.meta.changes) throw stateError(await loadLoanRow(env, lc, id), '取消撤回申請');
  await logEvent(env, row, user.id, 'cancel_withdraw', row.status, row.status).run();
  return json(request, env, { ok: true, loan: await getLoan(env, lc, id, user.id) });
}

/** POST /api/loans/:id/approve-withdraw：對方同意撤回 → 整筆移除，並通知申請的人 */
export async function approveWithdraw(request, env, { id }) {
  const user = await requireUser(request, env);
  const lc = await loadLedgerContext(env, user);
  const row = await loadLoanRow(env, lc, id);
  if (!row.withdraw_requested_by) throw stateError(row, '同意撤回');
  if (row.withdraw_requested_by === user.id) throw new HttpError(403, '自己申請的撤回要由對方同意喔', 'not_allowed');
  const res = await env.DB.prepare(
    "DELETE FROM loans WHERE id = ? AND ledger_id = ? AND status = 'unpaid' AND withdraw_requested_by = ?",
  ).bind(id, lc.ledgerId, row.withdraw_requested_by).run();
  if (!res.meta.changes) throw stateError(await loadLoanRow(env, lc, id), '同意撤回');
  await logEvent(env, row, user.id, 'withdraw', 'unpaid', null, '雙方同意撤回').run();
  notify(env, { type: 'withdraw_approved', toUserId: row.withdraw_requested_by, loanId: id, actorId: user.id, loanText: `${row.item} $${Number(row.amount).toLocaleString('en-US')}` });
  return json(request, env, { ok: true });
}

/** POST /api/loans/:id/decline-withdraw：對方不同意撤回 → 這筆維持未還，並通知申請的人 */
export async function declineWithdraw(request, env, { id }) {
  const user = await requireUser(request, env);
  const lc = await loadLedgerContext(env, user);
  const body = await readJson(request).catch(() => ({}));
  const reason = cleanText(body.reason, 100) || null;
  const row = await loadLoanRow(env, lc, id);
  if (!row.withdraw_requested_by) throw stateError(row, '拒絕撤回');
  if (row.withdraw_requested_by === user.id) throw new HttpError(403, '自己申請的撤回請用「取消申請」', 'not_allowed');
  const res = await env.DB.prepare(
    "UPDATE loans SET withdraw_requested_by = NULL, updated_at = ? WHERE id = ? AND ledger_id = ? AND withdraw_requested_by <> ?",
  ).bind(nowIso(), id, lc.ledgerId, user.id).run();
  if (!res.meta.changes) throw stateError(await loadLoanRow(env, lc, id), '拒絕撤回');
  await logEvent(env, row, user.id, 'decline_withdraw', row.status, row.status, reason).run();
  notify(env, { type: 'withdraw_declined', toUserId: row.withdraw_requested_by, loanId: id, actorId: user.id, note: reason });
  return json(request, env, { ok: true, loan: await getLoan(env, lc, id, user.id) });
}

/**
 * DELETE /api/loans/:id：刪除紀錄
 *  被否定 rejected：記帳的人可以刪除
 *  已還 paid：任一方都可以刪除
 */
export async function deleteLoan(request, env, { id }) {
  const user = await requireUser(request, env);
  const lc = await loadLedgerContext(env, user);
  const row = await loadLoanRow(env, lc, id);
  const allowed = (row.status === 'rejected' && row.created_by === user.id) || row.status === 'paid';
  if (!allowed) {
    if (row.status === 'rejected') throw new HttpError(403, '被否定的紀錄只有記帳的人可以刪除', 'not_allowed');
    throw stateError(row, '刪除');
  }
  const res = await env.DB.prepare('DELETE FROM loans WHERE id = ? AND ledger_id = ? AND status = ?')
    .bind(id, lc.ledgerId, row.status).run();
  if (!res.meta.changes) throw stateError(await loadLoanRow(env, lc, id), '刪除');
  await logEvent(env, row, user.id, 'delete', row.status, null).run();
  return json(request, env, { ok: true });
}

/** GET /api/loans/:id/events：這筆紀錄的狀態變更歷史 */
export async function loanEvents(request, env, { id }) {
  const user = await requireUser(request, env);
  const lc = await loadLedgerContext(env, user);
  const { results } = await env.DB.prepare(
    `SELECT e.action, e.from_status, e.to_status, e.note, e.snapshot, e.created_at, e.actor_id,
            COALESCE(m.nickname, f.nickname, '已離開的成員') AS actor_name
       FROM loan_events e
       LEFT JOIN ledger_members m ON m.ledger_id = e.ledger_id AND m.user_id = e.actor_id
       LEFT JOIN ledger_former_members f ON f.ledger_id = e.ledger_id AND f.user_id = e.actor_id
      WHERE e.loan_id = ? AND e.ledger_id = ? ORDER BY e.id`,
  ).bind(id, lc.ledgerId).all();
  if (!results.length) throw new HttpError(404, '找不到這筆紀錄', 'not_found');
  return json(request, env, {
    ok: true,
    events: results.map((e) => ({
      action: e.action,
      fromStatus: e.from_status,
      toStatus: e.to_status,
      note: e.note,
      snapshot: e.snapshot ? JSON.parse(e.snapshot) : null,
      at: e.created_at,
      actorName: e.actor_name,
      byMe: e.actor_id === user.id,
    })),
  });
}

/**
 * POST /api/loans/:id/repayer：補填（或修改）已還紀錄的實際還款人（歷史紀錄 F11）
 *  ・只限「已還」的紀錄；還款人只能是這筆的借出人或欠款人
 *  ・只剩一個人的小窩也能補填（不需要另一半在）
 *  ・前端會先跳出確認畫面（F12）
 */
export async function setRepayer(request, env, { id }) {
  const user = await requireUser(request, env);
  const ledgerId = await requireMyLedger(env, user.id);
  const body = await readJson(request);
  const repaidBy = String((body && body.userId) || '');
  const row = await env.DB.prepare('SELECT * FROM loans WHERE id = ? AND ledger_id = ?').bind(id, ledgerId).first();
  if (!row) throw new HttpError(404, '找不到這筆紀錄，可能已被刪除', 'not_found');
  if (row.status !== 'paid') throw new HttpError(409, '只有「已還」的紀錄可以補填還款人', 'bad_state');
  if (![row.lender_id, row.borrower_id].includes(repaidBy)) throw new HttpError(400, '還款人只能是這筆帳的兩個人之一', 'bad_repayer');

  await env.DB.batch([
    env.DB.prepare("UPDATE loans SET repaid_by = ?, updated_at = ? WHERE id = ? AND ledger_id = ? AND status = 'paid'")
      .bind(repaidBy, nowIso(), id, ledgerId),
    logEvent(env, row, user.id, 'set_repayer', 'paid', 'paid', row.repaid_by ? '修改還款人' : '補填還款人'),
  ]);
  return json(request, env, { ok: true, loan: await getLoan(env, { ledgerId }, id, user.id) });
}
