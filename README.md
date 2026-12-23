# pi-honcho

Persistent memory for [pi](https://pi.dev) using [Honcho](https://honcho.dev). Requires pi 1.0 or later.

![NPM Version](https://img.shields.io/npm/v/%40honcho-ai%2Fpi-honcho)

Honcho learns from your pi conversations and brings that context back:

- **Sessions**: each pi session is one Honcho session, named by pi's session id. A new session joins two scopes: its git repository (linked worktrees share the repo's) and this machine's short hostname.
- **Session start**: memory directives and your peer card are added to the system prompt. A collapsible `◆ honcho` entry shows what was loaded.
- **Each turn**: Honcho is asked about your prompt (medium reasoning) and its answer is added after it as a collapsible `◆ honcho` entry. One-word replies, slash commands and runs other extensions start are skipped. The check waits at most 30 seconds, then the turn continues without it.
- **Saving**: every message you type and every reply pi gives is saved after each run, long ones in parts. Slash commands (skills, prompt templates) and runs other extensions start are not saved. When a pi session starts another `pi` process as a sub-agent, the sub-agent's messages carry `subagent: true` and `parent_session_id` in their metadata, and the prompt it was handed carries `handoff: true`.
- **Tools**: the model calls `honcho_chat` when it needs to recall something: about you by default, limited to a `scope`, or across the whole `workspace`, with a `reasoning_level`. `honcho_search` searches past messages and the conclusions Honcho derived.

The footer shows the connection state: `● honcho  user@pi · 019a2b3c-… · 1,284 conclusions`. When the Honcho account is out of credits it shows `▲ honcho  out of credits · memory paused`; messages sent until credits are added are not saved.

## Install

```bash
pi install npm:@honcho-ai/pi-honcho
```

Or from git:

```bash
pi install git:github.com/plastic-labs/pi-honcho
```

## Sign in

Run `/honcho login` inside pi and pick a method:

- **Browser**: approve in your browser and pi receives the callback on `127.0.0.1`. Over SSH or inside a container, press `p` and paste the URL the browser was redirected to.
- **Device code**: for SSH and headless machines. Enter the code on any device.
- **API key**: paste a key from your Honcho dashboard. It is checked before it is saved.

Browser and device sign-in are for Honcho's managed service; self-hosted Honcho uses API keys. The first sign-in asks for your name in Honcho, offering the one your other Honcho tools use.

pi keeps its own sign-in in `hosts.pi` in `~/.honcho/config.json` (`oauth` or `apiKey`) and never uses another tool's. `HONCHO_API_KEY` in your environment takes precedence over it.

## Commands

| Command                                | What it does                                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `/honcho`                              | Status: connection, account, workspace, peers, session, memory counts, queue, injection settings |
| `/honcho login [browser\|device\|key]` | Sign in                                                                                          |
| `/honcho logout`                       | Sign out: revokes pi's OAuth sign-in or removes its API key.                                     |
| `/honcho config`                       | Settings. Every change is saved immediately.                                                     |

Press `ctrl+o` to expand or collapse the `◆ honcho` entries and tool results.

## Configuration

`/honcho config` edits pi's block, `hosts.pi`, in `~/.honcho/config.json`. pi reads nothing else in the file.

| Setting    | Key                                   | Default                                |
| ---------- | ------------------------------------- | -------------------------------------- |
| Sign-in    | `hosts.pi.oauth` or `hosts.pi.apiKey` | none                                   |
| Your peer  | `hosts.pi.peerName`                   | `$USER`                                |
| Workspace  | `hosts.pi.workspace`                  | `pi`                                   |
| Agent peer | `hosts.pi.aiPeer`                     | `pi`                                   |
| Endpoint   | `hosts.pi.baseUrl`                    | Honcho cloud; set only for self-hosted |

On startup pi moves settings an older version kept at the top level (`apiKey`, `peerName`, the endpoint) into `hosts.pi` and drops keys it no longer reads. It leaves the top level and other tools' blocks alone; `honcho doctor` cleans those up once every tool has moved. Activity is logged to `~/.honcho/pi-honcho.log`, capped at 256 KB.

### Environment variables

Environment variables win over the config file. `/honcho config` names the variable when one is shadowing a saved value.

| Variable             | Overrides                                                  |
| -------------------- | ---------------------------------------------------------- |
| `HONCHO_API_KEY`     | the saved sign-in                                          |
| `HONCHO_BASE_URL`    | endpoint (`HONCHO_URL`, the Honcho SDK's name, also works) |
| `HONCHO_WORKSPACE`   | workspace                                                  |
| `HONCHO_PEER_NAME`   | your peer                                                  |
| `HONCHO_AI_PEER`     | agent peer                                                 |
| `HONCHO_CONFIG_PATH` | config file location                                       |

pi-honcho 1.0's `HONCHO_WORKSPACE_ID` and `HONCHO_ENDPOINT` still work, after `HONCHO_WORKSPACE` and `HONCHO_BASE_URL` / `HONCHO_URL`; they're read at each start and never written to the config file, and the status panel shows when one is in effect. To turn pi-honcho off, use `pi config` (`pi config --local` for one project); `enabled` and `HONCHO_ENABLED` are no longer read.

## Trying a local checkout

Load only the checkout, without your installed extensions, and keep its config separate from your real one:

```bash
pnpm install
HONCHO_CONFIG_PATH=/tmp/pi-honcho/config.json pi -ne -e .
```

`-ne` (`--no-extensions`) skips discovered and configured extensions; explicit `-e` paths still load.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Credits

pi-honcho started as [pi-honcho-memory](https://github.com/agneym/pi-honcho-memory) by [Agney Menon](https://github.com/agneym). Thanks to Agney for the original extension.

## License

[MIT](LICENSE)
