---
"@almyty/chat": patch
---

Runs started from almyty chat record where they came from: every request sends `x-almyty-source: chat_cli` and an `almyty-chat/<version>` User-Agent, so the agent's run page says "Started from: almyty chat".
