# Changelog

## 1.6.1 - 2026-11-28

### Added

- `credentials.js` prints the OAuth `client_id` and `client_secret` from the `MCP_SECRET` in its environment: `kubectl exec -n claude-rc-mcp-ns deploy/claude-rc-mcp -- node credentials.js` (the names of the example manifest), `docker exec <container> node credentials.js`, or `node --env-file=.env credentials.js`. The secret is never typed, so it is in neither the shell history nor `ps`. The image ships the script, and the server derives the credentials with it.

### Fixed

- The server wrote the `client_id` and `client_secret` to its log on startup, so they were in `kubectl logs`, and the `client_id` on each `/authorize` and token exchange. It now writes neither, in whole or in part. The startup banner says to run `node credentials.js` instead, and gives the port it listens on.
- Errors that quote their input no longer reach the log with it. A malformed request body (a `/token` body holds `client_secret`) is logged as method, path, status, error type and error code (when it has one), and a reply already started is dropped with the connection rather than logged with a stack, and the reply is `{"error":"invalid_request"}` in place of Express's page with the stack. A token store that does not parse is logged by the error's name: the parse error quoted the file, which holds tokens and the client id.
- The activity line said "background agents: 0 launched in this turn" while an agent of that turn ran in the background. Claude Code runs agents in the background by default, with no `run_in_background` in the call's input, so an agent call now counts as launched in the background when its tool result says so (`isAsync`, `status: "async_launched"`), and still when its input has `run_in_background`. The stubs of long tool calls and tool results keep the call's id and that marker, also when the call is before `since` and its result after it. The other places that speak of background agents (`list_sessions`, the notes after an answer) read Claude Code's own counts, and did not change.

## 1.6.0 - 2026-11-28

### Added

- `get_reply` and `send_prompt` return what the main conversation wrote, also while its turn still runs. A session that asks a question mid-turn, in any words, and carries on working used to show only "still working" and the pane; the question now comes back with the next call. The server looks for no marker word: it returns all the text.
  - Each block comes with its time (UTC). Text from a turn that a notification opened is marked `(notification turn)`, from a turn another agent's message opened `(message from another agent)`, and from one a later prompt opened `(later prompt)`. The endings of those turns are blocks too, and the note after the answer counts the turns that have any entry after `since`, a tool call included. Tool calls, tool results and sub-agents' text never appear.
  - A prompt that did not come from this server (typed at claude.ai/code or in the terminal) is one short line, `(prompt from claude.ai/code or the terminal)`. The prompts sent from here are left out: each one is logged as a digest of its text in `<id>.sent`, since Claude Code writes both kinds the same way. A plugin's skill sent as `/skill` and logged as `/plugin:skill` counts as the one sent.
  - One activity line on the prompt's turn: how long it has run (on the dev server's clock), how many tool calls the main conversation made in it, and its background agents. While the turn runs: how many it launched in this turn, and how many Claude Code counted as running when the turn before it ended (some may have finished since). Once it ended: those running now.
  - A reply carries at most 8,000 characters of blocks, counted as the reply shows them (time stamps, marks and separators included), oldest first. The activity line, the notes after the answer, the final answer (cut at 24,000 characters) and the pane come on top. When more is left, it says how many blocks and how many characters of text. A call that has the turn's ending and a full reply of blocks does not read on to the end of the transcript: its `since` is where the next call continues, and, as with a read the call's time cut short, the note on later turns says "at least" before its count, as turns in the part not read are not counted.
  - To watch a working session for a question, call `get_reply` with `wait_seconds: 0` and the last `since` again and again. A call with a longer `wait_seconds` waits that long and does not return early when new text appears.
- `get_reply` takes `since`, and every reply of `get_reply` and `send_prompt` ends on a line `since: <position>`: a time, then `@` and the byte offset of an entry in the transcript (and `+<characters>` when one block longer than a whole reply was returned in part). Passed back, it gives only the blocks after it. The same `since` always gives the same blocks, so a cut or lost call loses nothing and a repeat repeats nothing, also for blocks written in the same millisecond. A time alone works too: the reply is then read from the prompt it answers, and gives the blocks after that prompt that are later than the time. A `since` whose place no longer holds its entry (after a `/clear`, say) is taken the same way, by its time. Nothing is searched by time, since a transcript is not in time order. Without `since`, the reply gives the blocks since the prompt it answers: the one of the last `send_prompt`, else the latest prompt; text a running turn wrote between the paste and the prompt it took in is left out. A call that read nothing before its time ran out ends on the `since` it was given, else on the time of the send mark, else on `1970-01-01T00:00:00.000Z`, which reads from the prompt as no `since` does. An error reply ends the same way, except that a `since` that cannot be parsed counts as none. The server keeps no read position.
- After the turn ends, a reply whose `since` is before the final answer gives it, outside the size limit, as 1.5.1 did: when the blocks before it do not all fit, the reply says how many are left, with one line before the answer and one after it, and its `since` gives them with the next call. That `since` ends in `!<offset>`, the place of the final answer it returned: the next call then says that the answer was returned before, and does not give it again. A `since` without that ending gives the answer again, so a lost reply loses nothing. The final answer comes before the blocks of the turns after it. A reply whose `since` is at or after the final answer says that the answer was returned before. A turn that ended with an API error is an error reply when the error is after `since`, and says that nothing about it is new otherwise.
- Every reply of `get_reply` and `send_prompt` starts with the session's status, in the words of `list_sessions`: `Session "<id>" status: working in the background: …`. So do their error replies, where the status is known: `not running (last active 3h ago), resumable`, for example, when a resume failed. The status of a session that is being closed for good, or cannot be archived from here, or exits during the call, has the same words as in `list_sessions`.
- `start_session` with a `prompt` records where its transcript starts, as `send_prompt` does. The record is tagged `launch`: if a later prompt is typed at claude.ai/code and no `send_prompt` follows, `get_reply` answers that latest prompt, as 1.5.1 did. The mark of a `send_prompt` keeps the first prompt after it.

### Changed

- The transcript is read in byte ranges from `since` (or from the prompt) to its end, never from its start. What a call sends back follows what was written after `since`, plus, when `since` is after the prompt, an index of the prompt's turn up to `since`: its inputs and endings, and one line per run of tool calls with their count, so it follows the turns there, whatever their tool calls and the size of the session. The reads back from the end of the file below stop at 64 MiB. The send mark records the transcript's size in bytes; a mark of 1.5.1 (a line count) is turned into an offset by counting its lines from the start of the file. Long tool results and tool calls are cut down to what the turn logic needs on the dev server, before they are sent. A session with no send mark is read from its latest prompt, found by reading the transcript back from its end, where 1.5.1 read its last 200 lines. The summary Claude Code writes when a turn compacts itself is tagged as a prompt, with the time of the prompt it summarises, and is no prompt here, in that read back or anywhere else.
- One `get_reply` or `send_prompt` call has 150 seconds, from its start, for a resume, the Esc before a prompt, the wait and the reading of the transcript together, and `wait_seconds` is capped at 150 (it was 240). No read of the transcript starts after that, the first one included, and each has an SSH timeout of at most the time left plus 5 seconds, so a call ends within 155 seconds; claude.ai cuts a tool call after about 170 seconds. Only a resume or an Esc that alone takes longer than 150 seconds (each of their steps has a timeout of its own) makes a call longer, and it then ends right after them. A read that times out ends the call with what was read before it: "still working", or the final answer when the reads before it had reached it. When the time ends before the end of the transcript, the reply says so, and its `since` reads on from there.
- The last turn-opening and turn-closing entries of a transcript are read back from its end (`tac`), no longer by a `grep` of the whole file on each `send_prompt`, `get_reply` and `list_sessions`. A last line still being written is left out of such a read, and a read the file grew under is done again.
- The transcript is read with mawk where it is installed, else with awk.
- `list_sessions` measures "last active" on the dev server's clock.
- A turn that was cut short no longer repeats "The last thing it said": that text is among the blocks.
- A final answer longer than 24,000 characters says how many characters were left out.
- `waitForReply` keeps only the name and background flag of each tool call, the id of each tool result, and the type of each thinking block, and drops each entry's top-level `toolUseResult` field (the tool's output a second time, 13.7 MB of one real 61 MB transcript), so a long turn read in pages holds less memory.

### Fixed

- A turn that had just ended could be reported as cut short: Claude Code can flip its status to idle a moment before the turn's last line can be read from the transcript. An idle status with no ending now counts as cut short only when two polls in a row see the same status change: the second one comes 3 seconds after the first, or 1.5 seconds when the first came after the wait ended, whatever time is left of the wait (the call's own 150 seconds still limit it).
- A cut text is no longer split inside a surrogate pair (an emoji, say).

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
