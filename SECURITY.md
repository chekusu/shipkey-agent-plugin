# Security policy

## Reporting a vulnerability

Please report security problems privately through GitHub:
[Report a vulnerability](https://github.com/chekusu/shipkey-agent-plugin/security/advisories/new).
Do not open a public issue for them.

Include what you found, how to reproduce it, and which host (Claude Code, Codex, Cursor, Gemini CLI or a plain
script) you ran the plugin in. We answer within a few days and fix confirmed issues in a new plugin version.

Problems in the issuer, the gateway or the phone app belong to
[chekusu/shipkey](https://github.com/chekusu/shipkey) and
[chekusu/shipkey-ios](https://github.com/chekusu/shipkey-ios); you can report them the same way there.

## Supported versions

Only the latest version of the plugin gets fixes. Update with your host's plugin update command
(`/plugin update shipkey@shipkey` in Claude Code, `gemini extensions update shipkey` in Gemini CLI).

## What the plugin handles

The plugin never holds your provider keys. It keeps a short-lived grant token for the current session and the
address of your own issuer and gateway. A report is in scope when the plugin leaks that token, sends it to a host
other than your configured issuer and gateway, or lets an agent use a grant you did not approve.
