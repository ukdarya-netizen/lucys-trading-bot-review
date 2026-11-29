-- Read-only production export scope; timestamps are UTC.
WITH selected_trades AS (
  SELECT id FROM ex_trades
  WHERE account_id = 'owner-real' AND source = 'cab' AND env = 'real'
    AND received_at >= TIMESTAMPTZ '2026-11-01 00:00:00+00'
)
SELECT id, account_id, source, source_signal_id, symbol, side, pattern, env, status,
       signal_at, received_at, entry_sent_at, opened_at, entry_price, qty, initial_qty,
       margin, margin_added, stop_price, stop_kind, take_pct, closed_at, exit_price,
       close_reason, pnl, pnl_pct, pending_close_reason, mgmt, max_hold_h,
       peak_pct, be_moved, partial_done, last_command_seq, leverage, updated_at
FROM ex_trades
WHERE id IN (SELECT id FROM selected_trades)
ORDER BY id;

WITH selected_trades AS (
  SELECT id FROM ex_trades
  WHERE account_id = 'owner-real' AND source = 'cab' AND env = 'real'
    AND received_at >= TIMESTAMPTZ '2026-11-01 00:00:00+00'
)
SELECT e.id, e.trade_id, e.source_signal_id, e.symbol, e.kind, e.detail, e.created_at
FROM ex_events e JOIN selected_trades t ON t.id = e.trade_id
ORDER BY e.id;

WITH selected_signals AS (
  SELECT DISTINCT source_signal_id FROM ex_trades
  WHERE account_id = 'owner-real' AND source = 'cab' AND env = 'real'
    AND received_at >= TIMESTAMPTZ '2026-11-01 00:00:00+00'
)
SELECT i.id, i.kind, i.message_id, i.source_signal_id, i.body, i.received_at
FROM ex_inbox i JOIN selected_signals s USING (source_signal_id)
WHERE i.kind IN ('signal', 'command')
ORDER BY i.id;
