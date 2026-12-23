---
"@almyty/acp-server": patch
---

Editor commands run whole in the VS Code ACP Client extension, which spawns them through its own shell: such clients get the command line as the command instead of `sh -c` with a separate argument, which ran only the first word. Tool call statuses only move forward (pending, in progress, then completed or failed). Runs say where they came from (`x-almyty-source: acp` and the editor's `clientInfo`), so the run page reads "Started from: VS Code (ACP)", and the workspace goes beside the message by its folder's name: the run's input is what you typed, with no local path in it. Secret-looking values (tokens, keys, passwords, env lines named like them) are redacted from file and command results before they leave your machine, and commands that would print the environment or a secret file (`env`, `printenv`, `cat .env`, `cat ~/.ssh/id_rsa`) are refused with a message the agent reads. Explore, extract, patch and cascade runs show their phases as a plan.
