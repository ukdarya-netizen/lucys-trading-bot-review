---
name: Trading bot migration constraints
description: Safety and source-fidelity requirements for importing the existing trading bot.
---

This project imports the user's existing Lucy's Trading Bot, not a replacement application. Preserve its code and trading rules. The user selected taking code from the old project, rather than rebuilding from the uploaded configuration files.

**Why:** Trading behavior and source fidelity must not change during migration.

**How to apply:** Use verified application source, never silently substitute a GitHub revision. Only isolated installation, builds, and executor unit tests are in scope initially. Do not copy production data, exchange or Telegram credentials, connect incoming signals, change authentication, run schema pushes or post-merge scripts, or activate trading without separate approval. Any eventual isolated runtime requires a separate empty test database and EXECUTOR_V2=1, EXECUTOR_OWNER_VST=0, EXECUTOR_SUBSCRIBERS=0, SUBSCRIBER_BOT_IN_DEV=0. EXECUTOR_V2=0 is not a safe pause.

Cross-project reading was available before this conversation moved into a project, but that callback is unavailable in the destination project. A connection made in the conversation does not guarantee continued source access after transition.

**Why:** The source project's current commit could be read before transition, but it could not be retrieved from the connected GitHub repository afterward.

**How to apply:** Confirm the source-transfer mechanism before moving a migration conversation. If source access is lost, ask for the actual source archive rather than importing a different version.
