# Changelog

## 1.5.1 - 2026-11-27

### Fixed

- A session whose main conversation waits on its background agents in Claude Code's `Yield` tool ("wait for your background work") was read as running a turn: `list_sessions` showed it as `working`, and `send_prompt` pressed Esc, cutting the wait short. That turn takes prompts, as at claude.ai/code: a prompt ends the wait, and normally the same turn answers it.
  - `list_sessions` shows it as `working in the background: background agents or tasks running, main conversation waiting on them and accepting prompts`, still starting with `working`.
  - `send_prompt` pastes without an Esc; `get_reply` returns the answer to that prompt, and the agents keep running. A slash command still gets the Esc first, as nothing shows that one ends the wait.
  - `interrupt_session` stops it as before: the wait with Esc, and the agents too unless `keep_background_agents` is set.
  - The wait is read from the debug log's `[Stall] tool_dispatch_start` / `tool_dispatch_end` lines, since the main conversation's `Yield` call often reaches the transcript only with its result. A `Yield` of a sub-agent (wherever its transcript is, also in an earlier conversation's folder after a `/clear`), or one that already has its result, changes nothing; nor does one while the main transcript shows a tool of the main conversation still running.

## 1.5.0 - 2026-11-27

### Changed

- A session with background agents running (sub-agents, teammates, workflows) takes prompts whenever its main conversation is not in a turn, as at claude.ai/code. Claude Code's status file says `busy` while any agent runs, so `send_prompt` used to press Esc again and again, leave the agents running, and fail with "still busy after pressing Esc". The main conversation is now judged by its own turns: the `[engine] turn <n> start/end` lines of the debug log every session writes, with the transcript as the fallback.
  - Only background agents running: the prompt goes straight in, with no Esc, and they keep running.
  - A turn an agent's notification (or a message from another agent) opened is running: the prompt goes in without an Esc too, and is answered by that turn or by one of its own right after. The same holds when the notification opens its turn just as the prompt is pasted, or just as an Esc ends the user's turn.
  - The main conversation's own turn is running: it is interrupted first, as before; the agents survive the Esc.
- `get_reply` returns the answer to the prompt that was sent, even when notification turns ran after it, and adds notes: how many background agents are still running, what the last notification turn said, and what the latest later prompt got. It reads from where the prompt's turn started, in pages of at most 3,000 lines and 8 MB of transcript.
- `interrupt_session` stops background agents too, like the stop button at claude.ai/code, with Claude Code's own shortcut (ctrl+x ctrl+k, twice), and confirms they stopped. The shells they started stop with them; the main conversation's background shells (a dev server, say) keep running, and the reply lists the shells that ended during the stop and those still running. As Claude Code does on that shortcut, it also empties the queue of pending prompts and turns off Artifact comment auto-replies for the rest of the session. Each notification turn the stop opens gets 15 seconds to end on its own before an Esc, and the reply says which it was; a turn someone's prompt opens meanwhile is left running, and the stop reported as unconfirmed.
- `list_sessions` shows a session busy only with background agents as `working in the background: 2 background agents running, main conversation idle and accepting prompts` - still starting with `working`.

### Added

- `interrupt_session` takes `keep_background_agents: true`, to stop only the main conversation's turn.

### Fixed

- An Esc that caught a turn before its first output handed that prompt back to the input box, and the next `send_prompt` pasted its own prompt after it, so the session got the two run together. The handed-back prompt is now erased first.
- A turn cut short while background agents kept the status `busy` was reported as still working for as long as they ran; it is reported as cut short, also by `get_reply` with `wait_seconds: 0`.
- A turn another agent's message opened (`SendMessage`) was read as part of the turn before it, so its answer could be returned as the reply to a prompt.
- SSH output was decoded chunk by chunk, so a character split across two chunks came out mangled and the transcript line holding it was dropped.

## 1.4.1 - 2026-10-10

### Changed

- `list_sessions` says how long a running session has been idle or waiting for input, in the same form as a stopped one: `idle (last active 7h ago)`, `waiting for input (…) (last active 2h ago)`. One pattern, `(last active <n><s|m|h|d> ago)`, now reads it for any session.
- These durations are whole units rounded down, so `6h` always means at least six hours.

## 1.4.0 - 2026-10-10

### Changed

- A session not active for `SESSION_RETENTION_DAYS` is closed for good like `stop_session` - archived at claude.ai/code first, then removed from `list_sessions` - instead of being forgotten unarchived. It happens in the background of a `list_sessions`, and the next one reports it. A session that cannot be archived from here stays listed as NOT archived, with the reason and its URL, until `stop_session` removes it; this includes legacy Remote Control server records, which used to be dropped silently.

### Added

- `REMOTE_STATE_DIR`: where the per-session records live on the dev server (default `~/.claude-rc-mcp`), so a test instance can keep apart from the real one.

## 1.3.0 - 2026-10-10

### Changed

- `stop_session` closes a session for good: it ends the process and the tmux session, archives the session at claude.ai/code and removes it from `list_sessions`, so it can no longer be resumed (or unarchived) from here. The archive is reported as Claude Code logged it (`archive=200`); when it cannot be confirmed, the reply says so and gives the URL to archive it by hand.
- Closing a session that is no longer running (a container restart kills it outright, which archives nothing) resumes it briefly and ends it again, so it is archived too.
- `start_session` without a `prompt` opens an empty conversational session ("open me an RC session on X"), to use at claude.ai/code or drive with `send_prompt`.
- Every launch passes `--debug-file <state>/<id>.debug`: the only record of whether claude.ai/code archived the session.

### Added

- `disconnect_session`: ends the process and archives the session at claude.ai/code like `stop_session`, but keeps it in `list_sessions`, resumable - a resume unarchives it under the same URL. `list_sessions` shows it as disconnected.
- Folder trust: `start_session` (and any resume) checks Claude Code's own trust rule first and launches nothing in an untrusted folder, saying what trusting it implies. `trust_folder: true`, only on the user's explicit request, answers the trust dialog in the terminal.
- Startup dialogs (the folder trust dialog, or any other before the session starts) are reported as such by every tool, never as "still working"; `send_prompt` and `interrupt_session` refuse to press keys there.
- Quality gates: `npm run verify` (`node --check`, ESLint, `node:test` unit tests), also run in CI before the image is built. `npm run e2e` checks every tool against a local instance.
- The project's Node.js version is pinned to 24, the image's (`.nvmrc`, read by CI; `engines`).

### Removed

- The Remote Control server form (`claude remote-control`, launched by `start_session` without `prompt` / `interactive`): Claude Code keeps a server's environment on shutdown and never archives its sessions, so it could not be closed cleanly. Server sessions recorded by an older version are still listed and closed by `stop_session`, which ends them with a SIGTERM and reports them as not archived, with the URL.
- `SPAWN_WORKTREE` is no longer read.

### Deprecated

- `stop_session`'s `forget`, and `start_session`'s `interactive` and `worktree`: accepted and ignored. They will be removed in the next version.

### Security

- `@modelcontextprotocol/sdk` 1.30.0 → 1.32.1 (GHSA-6qxp-vccf-f47h, high: affects the SDK's OAuth client, which this server does not use). Its range is raised to `^1.32.1`. Nothing changes on the wire: `initialize`, `tools/list`, tool errors, the OAuth metadata and the 401/404 answers are identical before and after.
- Transitive: `proxy-addr` 2.0.8 (GHSA-jqcg-44mw-7w3h, critical), `fast-uri` 3.1.8 (GHSA-hrr3-gc8f-f4qj), `hono` 4.13.13 (GHSA-hxh3-vqpv-xpqv), `ip-address` 10.7.3 (GHSA-j6r3-76f7-8jcv, GHSA-h3mg-xc3c-68pw). `npm audit` reports no vulnerabilities.

### Fixed

- A session stuck on the folder trust dialog was reported by `get_reply` as "still working", and a `send_prompt` would have answered the dialog with its default, "No, exit".
- Stopping a Remote Control server killed the `tee` it writes to, so it died halfway through its shutdown without marking its environment offline.
