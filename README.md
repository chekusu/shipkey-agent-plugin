<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/chekusu/shipkey/main/brand/logo/shipkey/shipkey-lockup-white.svg">
    <img src="https://raw.githubusercontent.com/chekusu/shipkey/main/brand/logo/shipkey/shipkey-lockup.svg" alt="shipkey" width="260">
  </picture>
</p>

# shipkey for coding agents

The [shipkey](https://github.com/chekusu/shipkey) plugin for Claude Code, Codex, Cursor and Gemini CLI. Your agent
asks **your own** shipkey deployment for a short-lived grant, you approve it on your phone with a passkey, and the
agent calls model APIs through your gateway. It never holds your keys.

| Host | Install |
| --- | --- |
| Claude Code | `/plugin install shipkey --marketplace chekusu/shipkey-agent-plugin` (2.1.275 or later), or `/plugin marketplace add chekusu/shipkey-agent-plugin`, then `/plugin install shipkey@shipkey` |
| Codex | `codex plugin marketplace add chekusu/shipkey-agent-plugin`, then `codex plugin add shipkey@shipkey` |
| Cursor | Copy `plugins/shipkey` to `~/.cursor/plugins/local/` |
| Gemini CLI | `gemini extensions install https://github.com/chekusu/shipkey-agent-plugin` |
| Anything else | Give the agent [`plugins/shipkey/skills/shipkey/SKILL.md`](plugins/shipkey/skills/shipkey/SKILL.md); it runs the script next to it |

What it does, the commands and the settings: [plugins/shipkey/README.md](plugins/shipkey/README.md).

The plugin knows no deployment. You tell the agent your issuer's address once. To run an issuer and a gateway of your
own, see [shipkey: self-hosting](https://github.com/chekusu/shipkey#self-hosting).

## Working on it

The plugin is one Node script with no dependencies. The tests run it against shipkey's own issuer and gateway code:

```bash
bun install
bun run vendor      # fetches chekusu/shipkey into vendor/shipkey
bun test ./plugins
```

MIT.
