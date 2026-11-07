---
name: Reconciliation alerts
description: The owner's chosen response to discrepancies between the bot ledger and exchange state.
---

When reconciliation cannot confirm exchange state or finds an exchange position without an active bot trade, notify the owner only. Do not block new entries or automatically close, cancel, or modify a position as a consequence of the discrepancy alert.

**Why:** The owner chose «Только уведомлять» for recurring bot and exchange discrepancies.

**How to apply:** Use the existing notification channel for warnings and recovery notices. Keep the alert handling itself read-only and preserve normal trade management.
