---
description: Add shipkey to a cloud environment's setup script (Claude Code on the web, Codex cloud, Cursor, Copilot), so every new container has it
argument-hint: [claude|codex|cursor|copilot|generic]
---

Use the shipkey skill. Run `node "${CLAUDE_PLUGIN_ROOT}/skills/shipkey/shipkey-agent.mjs" cloud-setup --platform <platform>`,
with the platform from "$ARGUMENTS", or the one we run on (Claude Code on the web when CLAUDE_CODE_REMOTE is true), or
ask me. If no deployment is set up here, ask me for my issuer's address and run `setup --issuer <address>` first.

Then show me each step it prints, in order, with the text to paste. Change an environment setting only with a tool
that shows me the change first. Never ask me for the environment key in the chat: I type it into the secret field.
