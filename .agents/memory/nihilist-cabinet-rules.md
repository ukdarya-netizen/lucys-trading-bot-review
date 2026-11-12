---
name: Nihilist cabinet rules
description: Owner-approved scope and storage constraints for personal Nihilist trading settings.
---

Each cabinet (owner and each subscriber) chooses its own Nihilist long strategy, short strategy, and allowed sides. Defaults must retain both sides and the previously selected strategy for each side. CAB must remain unchanged.

**Why:** The user requested independent personal settings without changing existing behavior until that person makes a choice.

**How to apply:** New choices govern new entries only; preserve the strategy of positions already opened. Notify the owner when a cabinet changes these choices.

Do not add columns or change the schema for these settings. Use an existing JSON field if available, otherwise a clearly named service row in an existing table.

**Why:** The user explicitly chose storage without production schema changes instead of adding columns via Publish.

**How to apply:** Preserve this storage constraint when extending the Nihilist side/strategy preferences; do not introduce startup DDL or db push for them.
