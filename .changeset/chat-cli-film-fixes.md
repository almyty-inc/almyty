---
"@almyty/chat": patch
"@almyty/client": patch
---

The run summary's step count is the run page's: every step on the run's list, read from the run's `stepCount`, no longer the loop's turn counter. While a hosted workspace wakes up, the chat says "Waking the machine…" once instead of a red "failed" line per call. The banner wraps a long agent description onto a second line, ending at a word with an ellipsis, and the status line says "1 tool".
