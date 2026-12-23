---
"@almyty/acp-server": patch
---

Secret redaction no longer rewrites source code: in `password: String(input.password ?? '')`, `token = process.env.TOKEN` or a test fixture's `password: 'test-password'` the value is code or a placeholder and comes through as written. Env lines named like secrets, bearer tokens, JWTs, provider token prefixes, passwords in URLs and quoted or `key=value` literals that hold real values are still redacted. A plan identical to the one last sent is not sent again.
