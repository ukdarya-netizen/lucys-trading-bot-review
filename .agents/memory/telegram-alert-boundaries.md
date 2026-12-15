---
name: Telegram alert boundaries
description: Owner policy separating trade updates from security and Bot Health alerts.
---

Send Telegram notifications for verified trade openings, material trade progress, and trade outcomes. Do not send Telegram messages for security findings or Bot Health; show those only as the red exclamation mark on the Bot Health tab.

**Why:** The owner explicitly said security and Bot Health notifications must stay in the app and must not reach Telegram.

**How to apply:** Keep trade lifecycle messages in the subscriber/owner Telegram flow, but exclude security alerts, health warnings, and technical diagnostics from Telegram.
