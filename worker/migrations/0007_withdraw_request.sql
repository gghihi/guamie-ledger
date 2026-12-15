-- 「未還」的帳也可以撤回，但要對方同意：
--   loans.withdraw_requested_by ＝ 申請撤回的人（NULL ＝ 沒有申請中的撤回）
--   狀態紀錄加入 request_withdraw / cancel_withdraw / decline_withdraw 三種動作
--   （對方同意後整筆刪除，沿用原本的 withdraw 動作留下紀錄）
ALTER TABLE loans ADD COLUMN withdraw_requested_by TEXT REFERENCES users(id);

CREATE TABLE loan_events_new (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  loan_id       TEXT NOT NULL,
  ledger_id     TEXT NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,
  actor_id      TEXT NOT NULL REFERENCES users(id),
  action        TEXT NOT NULL CHECK (action IN (
                  'create', 'approve', 'reject', 'resubmit', 'withdraw',
                  'request_repay', 'confirm_repay', 'cancel_repay', 'decline_repay',
                  'set_repayer', 'request_withdraw', 'cancel_withdraw', 'decline_withdraw', 'delete')),
  from_status   TEXT,
  to_status     TEXT,
  note          TEXT,
  snapshot      TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO loan_events_new (id, loan_id, ledger_id, actor_id, action, from_status, to_status, note, snapshot, created_at)
  SELECT id, loan_id, ledger_id, actor_id, action, from_status, to_status, note, snapshot, created_at FROM loan_events;
DROP TABLE loan_events;
ALTER TABLE loan_events_new RENAME TO loan_events;
CREATE INDEX idx_events_loan   ON loan_events(loan_id);
CREATE INDEX idx_events_ledger ON loan_events(ledger_id, created_at);
