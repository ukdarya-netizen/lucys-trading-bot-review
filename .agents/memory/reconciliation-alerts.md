---
name: Reconciliation alerts
description: The owner's chosen response to discrepancies between the bot ledger and exchange state.
---

When reconciliation cannot confirm exchange state or finds an exchange position without an active bot trade, notify the owner only. Do not block new entries or send exchange orders because of a discrepancy alert. After a successful BingX position snapshot—and a confirming follow-up check—if an active bot trade is absent from the exchange, book its trade record as closed using available exit history. Never mark a trade closed after a timeout or failed position request.

**Why:** The owner chose «Только уведомлять» for discrepancies, then explicitly asked to reconcile after BingX recovers and close only bot records that the exchange confirms are already closed.

**How to apply:** Use the existing notification channel for warnings and recovery notices. Keep mismatch handling read-only; only finalize the bot ledger after a successful exchange check confirms absence. Preserve normal trade management. Send a recovery notice only after three consecutive clean reconciliation passes; any new error resets the streak.

**Why:** The owner approved a three-pass recovery threshold after seeing a recovery notice followed immediately by another failure.
