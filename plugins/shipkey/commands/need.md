---
description: Ask for a capability the shipkey grant leaves out (sending mail, writing DNS, …), with the reason the owner reads first
argument-hint: <capability> <why this task needs it>
---

Use the shipkey skill. The first word of "$ARGUMENTS" is the capability, the rest is why. If no reason is given, ask me
for one. Run `node "${CLAUDE_PLUGIN_ROOT}/skills/shipkey/shipkey-agent.mjs" need <capability> --why "<why>"`.

- Exit 0: tell me in one line that it is held and how long.
- Exit 2: show me the check code, the link and the QR code exactly as printed, then run `wait <capability> --timeout 86400` in the
  background and go on when it ends; do not ask me to tell you that I approved.
- If it says there is no live grant, run `ensure` first and do what the skill says for a grant.
