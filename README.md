<div align="center">

<a href="https://shipkey.dev">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/chekusu/shipkey/main/brand/logo/shipkey/shipkey-lockup-white.svg">
    <img src="https://raw.githubusercontent.com/chekusu/shipkey/main/brand/logo/shipkey/shipkey-lockup.svg" alt="shipkey" width="300">
  </picture>
</a>

### shipkey for coding agents

Your agent asks **your own** shipkey deployment for a short-lived grant, you approve it on your phone with a passkey,<br>
and the agent calls model APIs through your gateway. It never holds your keys.

<p>
  <img src="https://img.shields.io/badge/Claude%20Code-plugin-00ff41?style=flat-square&labelColor=0d0d0d" alt="Claude Code">
  <img src="https://img.shields.io/badge/Codex-plugin-00ff41?style=flat-square&labelColor=0d0d0d" alt="Codex">
  <img src="https://img.shields.io/badge/Cursor-plugin-00ff41?style=flat-square&labelColor=0d0d0d" alt="Cursor">
  <img src="https://img.shields.io/badge/Gemini%20CLI-extension-00ff41?style=flat-square&labelColor=0d0d0d" alt="Gemini CLI">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-00ff41?style=flat-square&labelColor=0d0d0d" alt="MIT"></a>
</p>

<p>
  <a href="https://shipkey.dev"><b>Website</b></a> ·
  <a href="#install"><b>Install</b></a> ·
  <a href="plugins/shipkey/README.md"><b>Commands and settings</b></a> ·
  <a href="https://github.com/chekusu/shipkey"><b>shipkey</b></a> ·
  <a href="https://github.com/chekusu/shipkey-ios"><b>iOS app</b></a>
</p>

<a href="https://shipkey.dev"><img src="https://raw.githubusercontent.com/chekusu/shipkey/main/.github/assets/hero-en.jpg" alt="Each agent asks for what it needs; you approve it with Face ID" width="100%"></a>

</div>

<br>

## Why

Cloud coding agents need model APIs, deploy tokens and private packages, but anything in their sandbox can leak: a
prompt injection, a malicious dependency, a shared log. With this plugin the agent never gets a real key:

- **It asks for a grant.** The agent asks your issuer and shows you a check code, an approval link and a QR code.
- **You approve on your phone.** The link opens the [shipkey app](https://github.com/chekusu/shipkey-ios) (or your
  issuer's approval page). One Face ID, a passkey signature over exactly that request.
- **It calls models through your gateway.** Its commands run with the SDKs pointed at your gateway and a token that
  lasts hours. No code changes.
- **Deploys wait for you.** When a deploy prints "Waiting for a passkey approval", the agent hands you the link and
  waits; it does not look for a way around it.
- **It says why, and asks for more only when it needs it.** Every request carries the agent's reason, shown to you
  first. Sending mail or writing DNS is a capability of its own, asked for and approved separately.
- **It comes with an MCP server.** Your issuer answers MCP at `<issuer>/mcp`, and the plugin declares it: hosts that
  call tools ask, explain and wait with them. Tools never return a key; every request still waits for your passkey.
- **It joins your cloud environment.** In Claude Code on the web, Codex cloud, Cursor or the Copilot coding agent, the
  agent prints the setup script, variables and secret to add, so every new container has shipkey and renews by itself
  while your approval lasts.

The plugin knows no deployment. You tell the agent your issuer's address once; it reads everything else from the
issuer. To run your own issuer and gateway, see
[shipkey: self-hosting](https://github.com/chekusu/shipkey/blob/main/docs/gateway.md#self-hosting).

## Install

| Host | Install |
| --- | --- |
| Claude Code | `/plugin install shipkey --marketplace chekusu/shipkey-agent-plugin` (2.1.275 or later), or `/plugin marketplace add chekusu/shipkey-agent-plugin`, then `/plugin install shipkey@shipkey` |
| Codex | `codex plugin marketplace add chekusu/shipkey-agent-plugin`, then `codex plugin add shipkey@shipkey` |
| Cursor | Copy `plugins/shipkey` to `~/.cursor/plugins/local/` |
| Gemini CLI | `gemini extensions install https://github.com/chekusu/shipkey-agent-plugin` |
| Anything else | Give the agent [`plugins/shipkey/skills/shipkey/SKILL.md`](plugins/shipkey/skills/shipkey/SKILL.md); it runs the script next to it |

Then tell it your issuer:

```text
/shipkey:gateway https://keys.example.com
```

## Commands

| Command (Claude Code) | |
| --- | --- |
| `/shipkey:keys` | A live grant for this session; the approval link when you have to approve |
| `/shipkey:approve-link <link, code or log line>` | A link and QR code that open the app |
| `/shipkey:app` | How to get the phone app, and whether your issuer's links open in it |
| `/shipkey:pair` | Pair the app with your issuer, so requests arrive as notifications |
| `/shipkey:gateway [issuer] [gateway]` | Set up or check the issuer and gateway |
| `/shipkey:need <capability> <why>` | A capability the grant leaves out, with the reason you read first |
| `/shipkey:cloud-setup [platform]` | What to add to a cloud environment's setup so every container has shipkey |

Other agents run the same thing as a script, `node shipkey-agent.mjs …` (Node 18+, no dependencies). Every command and
setting: [plugins/shipkey/README.md](plugins/shipkey/README.md).

## Working on it

The tests run the plugin against shipkey's own issuer and gateway code:

```bash
bun install
bun run vendor      # fetches chekusu/shipkey into vendor/shipkey
bun test ./plugins
```

## License

[MIT](LICENSE)

<br>

<div align="center">
  <sub>Made by <a href="https://chekusu.com"><b>Chekusu</b></a> · <a href="https://shipkey.dev">shipkey.dev</a></sub>
</div>
