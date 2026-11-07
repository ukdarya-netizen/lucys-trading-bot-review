---
name: Reconciliation alerts
description: The owner's chosen response to discrepancies between the bot ledger and exchange state.
---

The owner authorized market-closing a BingX position that has no active bot trade, but only after three successful position snapshots and a fresh pre-order position/ledger check. The implementation is scoped to published owner REAL/VST; do not extend it to paper or subscriber accounts without separate approval. Never close on a timeout, malformed response, or uncertain snapshot. After confirming the position is absent, cancel only STOP/TAKE_PROFIT orders for the same symbol and side. Limit automatic close attempts.

**Why:** The owner changed the earlier alert-only decision and explicitly approved market closes for unmatched BingX positions, then approved canceling only that position-side's protective orders after closure.

**How to apply:** Restrict automatic exchange writes to published owner REAL/VST. Recheck the active ledger and current exchange position before every market order. After closure, verify absence before canceling matching protective orders. Keep normal trade management intact; do not close tracked trades because of unrelated errors.

Send one warning per reconciliation incident and a single “all positions match” notice only after three distinct clean passes. Any new issue resets the clean streak; deduplicate state across production instances. The bot still books an active ledger trade as closed only after BingX confirms its absence.

**Why:** Repeated timeout/recovery Telegram messages were confusing; the owner wants only a confirmed all-matching status and no repeated incident messages.

Source-side cancellations are important and must not be dropped while a trade is `opening` or `unknown`. Once BingX confirms closure, notify that the position is closed and its ledger row is no longer in the open list.

**Why:** The owner emphasized that positions can be cancelled and must be reconciled, with a clear closure notice and removal from CAB «Открытые».

**How to apply:** Keep source position sync active for all active trade states. For unresolved entries, record the pending source close and let the exchange reconciler resolve it; only notify closure after the ledger row is marked closed.
