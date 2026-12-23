# Changelog

All notable changes to `@honcho-ai/pi-honcho` are documented in this file.

## [1.1.2] - unreleased

- When the Honcho account is out of credits, pi says so once, with Honcho's reason and the billing link, and once when memory is back. The footer shows `out of credits · memory paused` until then, and `/honcho` shows the reason. This replaces a warning on every turn.

## [1.1.1] - unreleased

- Messages saved by a sub-agent (a `pi` process another pi session started, as pi's `subagent` example does) are labelled in their metadata: `subagent: true` and `parent_session_id` on each one, and `handoff: true` on the prompt the parent agent wrote. Peers and sessions are unchanged.

## [1.1.0] - unreleased

- One Honcho session per pi session, joined to repo and host scopes when created. Session start injects directives and the peer card. Each turn still asks Honcho about the prompt, at 1.0.1's defaults; `context` mode is removed. `honcho_chat` takes `query`, `scope`, `workspace` and `reasoning_level`; conclusion search returns derived conclusions only.
- Every message is saved, one-word replies included; slash commands and extension-started runs are not. A message over 24k characters is split into parts that join back to the exact text; 1.0.1 dropped the whitespace at each split. Both peers join with Honcho's default observation.
- Config is `hosts.pi` only (`apiKey` or pi's own `oauth`, `peerName`, `workspace`, `aiPeer`, `baseUrl`), moved there from older files on startup. Removed: `/honcho on`/`off`, session strategies and the injection and tool settings.
- A sign-in through the honcho CLI's grant is no longer shared: pi asks you to sign in once and keeps its own grant in `hosts.pi`. Device sign-in uses pi's own client (`pi-honcho`) instead of falling back to the CLI's.
- `HONCHO_WORKSPACE_ID` and `HONCHO_ENDPOINT` (`local` or a URL) still work, read on every start with 1.0.x's precedence and never written to the file, so a value a project's `.envrc` sets stays in that project. When one is in effect, the status panel names it and its new name (`HONCHO_WORKSPACE`, `HONCHO_BASE_URL`), and the log says to rename it or set the value in `hosts.pi`. `HONCHO_URL`, the Honcho SDK's own name, still sets the base URL.
- `enabled` and `HONCHO_ENABLED` are gone: turn pi-honcho off with `pi config` (`pi config --local` for one project). If the upgrade finds `enabled: false`, pi says so once, since Honcho is on again; `HONCHO_ENABLED=false` gets the same notice in the status panel while it is set.
- A resumed pi session that Honcho doesn't have yet, or that has no messages (a 1.0.x session after the upgrade, for example), joins the repo and host scopes too, not only a new pi session. A key that can't join scopes saves the session without them and says so once.
- When pi is signed out but the file holds the honcho CLI's sign-in, the status and notice say why: pi keeps its own sign-in now, so run `/honcho login` once.
- A self-hosted browser sign-in reuses the OAuth client pi registered earlier, even after `/honcho logout`, instead of registering a new one each time.
- `honcho_chat` with `scope` or `workspace` and a key limited to a peer or session returns a clear result saying those need a workspace-level key, instead of an error that took memory offline.

## [1.0.1] - 2026-10-06

### Changed

- First release through the staged release workflow, published with npm provenance. No code changes from 1.0.0.

## [1.0.0] - 2026-10-06

Rebuild for pi 1.0 on Honcho's golden path.

- Session start injects the peer card and session summary as a system-prompt section; each turn adds dialectic recall (chat) or relevant conclusions (context), shown as collapsible `◆ honcho` entries.
- `/honcho` status panel, `/honcho login` (browser, device code, API key), `/honcho logout`, `/honcho config` settings, `/honcho on` and `/honcho off`, and a footer that shows connected, working, signed out, expired, unreachable and off.
- `honcho_chat` asks 1-5 questions in parallel with per-question reasoning; `honcho_search` covers messages and conclusions. `honcho_remember` is removed.
- Config is shared with other Honcho harnesses through `~/.honcho/config.json` and resolved with `@honcho-ai/harness-plugin-core`; sessions use the Claude Code plugin's naming.
- Requires pi 1.0 (`@earendil-works/pi-coding-agent`).
