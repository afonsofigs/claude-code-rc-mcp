import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseLive, parseJsonl, turnAfter, startupDialog, TRUST_YES_SELECTED_RE, trustedBy,
  archiveOutcome, serverArchiveOutcome, bridgeConnected, archiveLine, formatOutcome,
  expiryAction, flagReason, ago, liveStatusText,
  parseEngine, mainActivity, afterNotes, parseShells, parsePending, restoredDraft, clearDraftKeys,
} from "../server.js";

const fixture = (name) => readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf-8");
const textOf = (result) => result.content.map((c) => c.text).join("\n");

// --- Startup dialogs ---

test("the folder trust dialog is recognised from a real pane", () => {
  assert.equal(startupDialog(fixture("trust-dialog.txt")), "trust");
  assert.equal(startupDialog(fixture("trust-dialog-yes.txt")), "trust");
});

test("the trust dialog opens on 'No, exit', and the yes is only seen as selected once it is", () => {
  assert.equal(TRUST_YES_SELECTED_RE.test(fixture("trust-dialog.txt")), false);
  assert.equal(TRUST_YES_SELECTED_RE.test(fixture("trust-dialog-yes.txt")), true);
});

test("a prompt that only quotes the dialog is not taken for it", () => {
  const pane = [
    "❯ Explain the trust dialog: it says Yes, I trust this folder and Enter to confirm · Esc to cancel",
    "",
    "● Sure.",
    "────────────",
    "❯ ",
    "────────────",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
  ].join("\n");
  assert.equal(startupDialog(pane), null);
});

test("any other selector with the confirm/cancel hints counts as a startup dialog", () => {
  const pane = [
    " New MCP server found in .mcp.json: github",
    "",
    " ❯ Use this and all future MCP servers in this project",
    "   Use this MCP server",
    "   Continue without using this MCP server",
    "",
    " Enter to confirm · Esc to cancel",
  ].join("\n");
  assert.equal(startupDialog(pane), "other");
});

test("an ordinary pane is no dialog", () => {
  assert.equal(startupDialog("❯ \n  ⏵⏵ bypass permissions on\n"), null);
  assert.equal(startupDialog(""), null);
});

// --- Folder trust, by Claude Code's rule ---

test("outside git, a trusted parent folder vouches for the folders under it", () => {
  const projects = { "/home/u/code": { hasTrustDialogAccepted: true } };
  assert.equal(trustedBy(projects, "/home/u/code/scratch", ""), "/home/u/code");
});

test("inside a git repository, a trusted parent folder does not count", () => {
  const projects = { "/home/u/code": { hasTrustDialogAccepted: true } };
  assert.equal(trustedBy(projects, "/home/u/code/repo", "/home/u/code/repo"), null);
});

test("a trusted repository root vouches for its subfolders", () => {
  const projects = { "/home/u/code/repo": { hasTrustDialogAccepted: true } };
  assert.equal(trustedBy(projects, "/home/u/code/repo/pkg/a", "/home/u/code/repo"), "/home/u/code/repo");
  assert.equal(trustedBy(projects, "/home/u/code/repo", "/home/u/code/repo"), "/home/u/code/repo");
});

test("an explicit false, or no entry at all, is untrusted", () => {
  const projects = { "/x/repo": { hasTrustDialogAccepted: false } };
  assert.equal(trustedBy(projects, "/x/repo", "/x/repo"), null);
  assert.equal(trustedBy(undefined, "/x/other", ""), null);
});

// --- The archive at claude.ai/code ---

const TORN_DOWN = [
  "2026-10-10T18:34:47.646Z [DEBUG] [remote-bridge] Created session cse_01Uor6WKgyWzg4JManD1mF9a",
  "2026-10-10T18:34:56.198Z [DEBUG] [code-session] Archive cse_01Uor6WKgyWzg4JManD1mF9a status=200",
  "2026-10-10T18:34:56.383Z [DEBUG] [remote-bridge] Torn down (archive=200)",
].join("\n");

test("archive=200 in the debug log is a confirmed archive", () => {
  assert.deepEqual(archiveOutcome(TORN_DOWN), { archived: true, status: "200" });
});

test("a timeout, an error status or a skipped archive is not", () => {
  assert.deepEqual(archiveOutcome("[remote-bridge] Torn down (archive=timeout)"), { archived: false, status: "timeout" });
  assert.deepEqual(archiveOutcome("[remote-bridge] Torn down (archive=500)"), { archived: false, status: "500" });
  assert.deepEqual(
    archiveOutcome("[remote-bridge] Teardown complete (skipArchive): session=cse_x"),
    { archived: false, status: "skipped" }
  );
});

test("no teardown line means no outcome; the last teardown is the one that counts", () => {
  assert.equal(archiveOutcome("[remote-bridge] Created session cse_x"), null);
  assert.equal(archiveOutcome(""), null);
  assert.deepEqual(
    archiveOutcome("[remote-bridge] Torn down (archive=timeout)\n[remote-bridge] Torn down (archive=200)"),
    { archived: true, status: "200" }
  );
});

test("the Remote Control server's shutdown is read from its own lines", () => {
  const ok = "[bridge:shutdown] Archiving 1 session(s)\n[code-session] Archive cse_a status=200\n[bridge:shutdown] Environment deregistered, bridge offline";
  assert.deepEqual(serverArchiveOutcome(ok), { archived: true, status: "200" });
  assert.deepEqual(
    serverArchiveOutcome("[bridge:shutdown] Environment deregistered, bridge offline"),
    { archived: true, status: "no sessions" }
  );
  assert.equal(serverArchiveOutcome(ok.replace("status=200", "status=503")).archived, false);
  assert.equal(serverArchiveOutcome("[bridge:shutdown] Skipping archive+deregister to allow resume").archived, false);
  assert.equal(serverArchiveOutcome("[bridge:shutdown] Archiving 1 session(s)"), null);
});

test("a session whose log shows no bridge never reached claude.ai/code", () => {
  assert.equal(bridgeConnected(TORN_DOWN), true);
  assert.equal(bridgeConnected("[DEBUG] Keeping /home/u/.claude/plugins/cache"), false);
});

test("an unconfirmed archive is reported as such, with the URL to archive by hand", () => {
  const url = "https://claude.ai/code/session_01Abc";
  const line = archiveLine({ archive: { archived: false, status: "timeout" }, url, notes: [] });
  assert.match(line, /NOT confirmed archived/);
  assert.match(line, /archive=timeout/);
  assert.ok(line.includes(url));
  assert.match(archiveLine({ archive: null, url, notes: [] }), /no record of the archive/);
  assert.match(archiveLine({ archive: { archived: true, status: "200" }, url, notes: [] }), /^Archived .*archive=200/);
  assert.match(archiveLine({ neverConnected: true, archive: null, notes: [] }), /nothing to archive/);
});

// --- Reporting a turn ---

test("a session stuck on a startup dialog is never reported as still working", () => {
  const pane = fixture("trust-dialog.txt");
  for (const dialog of ["trust", "other"]) {
    const result = formatOutcome("s-1", { state: "dialog", dialog, pane }, { waitedSeconds: 90 });
    assert.equal(result.isError, true);
    assert.doesNotMatch(textOf(result), /still working/);
  }
  const trust = textOf(formatOutcome("s-1", { state: "dialog", dialog: "trust", pane }, { waitedSeconds: 90 }));
  assert.match(trust, /folder trust dialog/);
  assert.match(trust, /trust_folder: true/);
});

test("a turn that is genuinely running still says so", () => {
  const text = textOf(formatOutcome("s-1", { state: "running", pane: "" }, { waitedSeconds: 30 }));
  assert.match(text, /still working after 30s/);
});

// --- Status file and transcript (regression) ---

test("parseLive ignores a status file older than the tmux session", () => {
  const file = JSON.stringify({ status: "idle", startedAt: 1000_000, sessionId: "2f8bd080-2260-4185-95b2-c821808e7915", bridgeSessionId: "session_01Abc" });
  assert.equal(parseLive("42 2000", file), null);
  const live = parseLive("42 999", file);
  assert.equal(live.status, "idle");
  assert.equal(live.url, "https://claude.ai/code/session_01Abc");
  assert.equal(parseLive("42 999", ""), null);
});

const entry = (type, content, extra = {}) => ({
  type, timestamp: extra.timestamp || "2026-10-10T10:00:01.000Z",
  message: { role: type, content, ...(extra.message || {}) }, ...extra.top,
});

test("a turn ends on an assistant message that neither carries nor stops for a tool call", () => {
  const prompt = entry("user", "hi", { timestamp: "2026-10-10T10:00:01.000Z" });
  const toolCall = entry("assistant", [{ type: "tool_use", id: "t" }], { message: { stop_reason: "tool_use" } });
  const prelude = entry("assistant", [{ type: "text", text: "Let me check." }], { message: { stop_reason: "tool_use" } });
  const answer = entry("assistant", [{ type: "text", text: "OK" }], { message: { stop_reason: "end_turn" } });
  assert.equal(turnAfter([prompt, prelude], "2026-10-10T10:00:00.000Z").outcome, null);
  assert.equal(turnAfter([prompt, toolCall], "2026-10-10T10:00:00.000Z").outcome, null);
  assert.deepEqual(turnAfter([prompt, answer], "2026-10-10T10:00:00.000Z").outcome, { state: "done", reply: "OK" });
});

test("no prompt after the send mark is a turn not started yet", () => {
  const old = entry("user", "earlier", { timestamp: "2026-10-10T09:00:00.000Z" });
  const answer = entry("assistant", [{ type: "text", text: "old answer" }], { timestamp: "2026-10-10T09:00:01.000Z", message: { stop_reason: "end_turn" } });
  assert.equal(turnAfter([old, answer], "2026-10-10T10:00:00.000Z").outcome, null);
});

test("an interrupted turn and a slash command's output both end a turn", () => {
  const prompt = entry("user", "go");
  const interrupted = entry("user", [{ type: "text", text: "[Request interrupted by user]" }]);
  assert.deepEqual(turnAfter([prompt, interrupted], "2026-10-10T10:00:00.000Z").outcome, { state: "interrupted" });
  const cmd = entry("user", "<command-name>/compact</command-name>");
  const out = entry("user", "<local-command-stdout>Compacted</local-command-stdout>");
  assert.deepEqual(turnAfter([cmd, out], "2026-10-10T10:00:00.000Z").outcome, { state: "command", command: "/compact", output: "Compacted" });
});

test("parseJsonl skips partial lines", () => {
  assert.equal(parseJsonl('{"a":1}\n{"b":\nnot json\n{"c":3}\n').length, 2);
});

// --- Expiry ---

const DAY = 86400000;
const NOW = Date.parse("2026-10-20T12:00:00Z");
const conv = (extra = {}) => ({ mode: "session", sessionId: "2f8bd080-2260-4185-95b2-c821808e7915", ...extra });
const expiry = (over) => expiryAction({ meta: conv(), searched: true, lastActive: NOW - 20 * DAY, url: "https://claude.ai/code/session_01A", now: NOW, retentionMs: 14 * DAY, ...over });

test("an expired session is closed (archived) before it is forgotten", () => {
  assert.equal(expiry({}), "close");
  assert.equal(expiry({ lastActive: NOW - 3 * DAY }), "keep");
});

test("an expired session that was archived when it was disconnected is simply forgotten", () => {
  assert.equal(expiry({ meta: conv({ archivedAt: "2026-10-01T00:00:00Z" }) }), "forget");
});

test("a record that cannot be archived from here stays listed, flagged", () => {
  assert.equal(expiry({ meta: conv({ archiveFailed: { reason: "archive=500" } }) }), "flag");
  assert.equal(expiry({ lastActive: 0 }), "flag");
  assert.equal(expiry({ meta: { mode: "server" } }), "flag");
  assert.equal(expiry({ meta: null }), "flag");
});

test("with no URL there is nothing at claude.ai/code to archive", () => {
  assert.equal(expiry({ lastActive: 0, url: null }), "forget");
  assert.equal(expiry({ meta: { mode: "server" }, url: null }), "forget");
});

test("a record the shell could not read is kept, and one being closed stays being closed", () => {
  assert.equal(expiry({ searched: false }), "keep");
  assert.equal(expiry({ meta: conv({ expiringSince: "2026-10-20T11:59:00Z" }), lastActive: NOW - 60000 }), "close");
});

test("a flagged record says why it is not archived", () => {
  assert.match(flagReason({ mode: "server" }), /archives none of its sessions/);
  assert.match(flagReason(conv({ archiveFailed: { reason: "the bridge reported archive=500" } })), /archive=500/);
  assert.match(flagReason(conv()), /transcript is gone/);
  assert.match(flagReason(null), /no metadata/);
});

// --- How long a session has been sitting there ---

test("ago counts whole units, rounded down, so a threshold is never reached early", () => {
  const t = Date.parse("2026-10-10T12:00:00Z");
  assert.equal(ago(t - 89 * 1000, t), "89s");
  assert.equal(ago(t - 90 * 1000, t), "1m");
  assert.equal(ago(t - (5 * 3600 + 59 * 60) * 1000, t), "5h");
  assert.equal(ago(t - 6 * 3600 * 1000, t), "6h");
  assert.equal(ago(t - 35 * 3600 * 1000, t), "35h");
  assert.equal(ago(t - 36 * 3600 * 1000, t), "1d");
});

test("a running session that is idle or waiting says since when; a working one does not", () => {
  const t = Date.parse("2026-10-10T12:00:00Z");
  const since = t - 7 * 3600 * 1000;
  assert.equal(liveStatusText({ status: "idle", statusUpdatedAt: since }, null, t), "idle (last active 7h ago)");
  assert.equal(liveStatusText({ status: "shell", statusUpdatedAt: since }, null, t), "idle, background shell running (last active 7h ago)");
  assert.equal(
    liveStatusText({ status: "waiting", waitingFor: "AskUserQuestion", statusUpdatedAt: since }, null, t),
    "waiting for input (AskUserQuestion) (last active 7h ago)"
  );
  assert.equal(liveStatusText({ status: "busy", statusUpdatedAt: since }, null, t), "working");
  assert.equal(liveStatusText(null, null, t), "running");
  assert.equal(liveStatusText({ status: "idle", statusUpdatedAt: 0 }, null, t), "idle");
  assert.match(liveStatusText(null, "trust", t), /^stuck on the folder trust dialog/);
});

test("the running and the stopped forms share one pattern", () => {
  const re = /\(last active (\d+)([smhd]) ago\)/;
  const t = Date.parse("2026-10-10T12:00:00Z");
  assert.deepEqual(liveStatusText({ status: "idle", statusUpdatedAt: t - 8 * 3600 * 1000 }, null, t).match(re).slice(1), ["8", "h"]);
});

// --- Background agents (fixtures recorded from Claude Code 2.1.332) ---
//
// background-agents.jsonl is a real main-chain transcript, trimmed to the
// fields the server reads: a background agent is launched; a prompt goes in
// while it runs (C-DONE); a prompt pasted during a turn without tool calls
// waits in the queue and gets a turn of its own (Q-DONE); the agent's
// notification opens a turn; a second agent is stopped with ctrl+x ctrl+k
// (two notices, one turn); a prompt pasted during a turn with tool calls is
// folded into it (M-DONE); and one pasted as a notification turn opens is
// folded into that turn, which answers it (N-DONE). The debug log holds the
// same session's `[engine]` turn lines.

const TRANSCRIPT = parseJsonl(fixture("background-agents.jsonl"));
const ENGINE_LOG = fixture("background-agents.debug.txt");
const until = (iso) => TRANSCRIPT.filter((e) => e.timestamp <= iso);
const engineUntil = (iso) => ENGINE_LOG.split("\n").filter((l) => l.slice(0, 24) <= iso).join("\n");
const busy = { status: "busy" };
const activityAt = (iso, live = busy) =>
  mainActivity({ live, engine: parseEngine(engineUntil(iso)), starts: until(iso), durations: until(iso), tail: until(iso) });
const fallbackAt = (iso, live = busy) => mainActivity({ live, engine: null, starts: until(iso), durations: until(iso), tail: until(iso) });

test("the debug log's last turn line says whether a turn is running", () => {
  assert.deepEqual(parseEngine(ENGINE_LOG), { turn: 10, running: false, at: "2026-11-27T17:47:09.586Z" });
  assert.equal(parseEngine(engineUntil("2026-11-27T17:45:52.000Z")).running, true);
  assert.equal(parseEngine(""), null);
  // Only whole lines in the log's own format count, not one quoted elsewhere.
  assert.equal(parseEngine("2026-11-27T17:00:00.000Z [DEBUG] Hook output: [engine] turn 9 start"), null);
});

test("busy with only a background agent running: the main conversation is free", () => {
  assert.deepEqual(activityAt("2026-11-27T17:45:25.000Z"), { state: "background", agents: 1 });
});

test("busy with a turn the user started: the main conversation is not free", () => {
  assert.deepEqual(activityAt("2026-11-27T17:45:52.000Z"), { state: "turn", notification: false, agents: 1 });
});

test("a turn a notification opened is told apart from one a prompt opened", () => {
  assert.equal(activityAt("2026-11-27T17:46:09.500Z").notification, true);
  assert.equal(activityAt("2026-11-27T17:47:08.000Z").notification, true);
});

test("idle, shell and waiting come from the status file whatever the log says", () => {
  assert.equal(activityAt("2026-11-27T17:45:52.000Z", { status: "idle" }).state, "idle");
  assert.equal(activityAt("2026-11-27T17:45:52.000Z", { status: "shell" }).state, "idle");
  assert.equal(activityAt("2026-11-27T17:45:25.000Z", { status: "waiting" }).state, "waiting");
  assert.equal(mainActivity({ live: null }), null);
});

// The transcript is what decides when the debug log has no turn line.
test("fallback: a last turn that ended means only background work is running", () => {
  assert.deepEqual(fallbackAt("2026-11-27T17:45:25.000Z"), { state: "background", agents: 1 });
  assert.equal(fallbackAt("2026-11-27T17:47:10.000Z").state, "background");
});

test("fallback: a last turn with no ending is running, and who opened it is known", () => {
  assert.deepEqual(fallbackAt("2026-11-27T17:45:52.000Z"), { state: "turn", notification: false, agents: 1 });
  assert.deepEqual(fallbackAt("2026-11-27T17:46:09.500Z"), { state: "turn", notification: true, agents: 1 });
});

test("fallback: a turn whose start is out of view, or no transcript at all, counts as running", () => {
  const midTurn = until("2026-11-27T17:46:59.960Z").filter((e) => e.timestamp > "2026-11-27T17:46:56.000Z");
  assert.equal(mainActivity({ live: busy, engine: null, tail: midTurn }).state, "turn");
  assert.equal(mainActivity({ live: busy, engine: null }).state, "turn");
});

test("a prompt sent while an agent ran gets its own answer, not a notification turn's", () => {
  const turn = turnAfter(TRANSCRIPT, "2026-11-27T17:45:25.000Z");
  assert.deepEqual(turn.outcome, { state: "done", reply: "C-DONE" });
  assert.equal(turn.superseded, true);
  assert.ok(turn.later.some((t) => !t.human && t.outcome?.state === "done"));
});

test("a prompt pasted as a notification turn opens is folded into it, and that turn answers it", () => {
  assert.deepEqual(turnAfter(TRANSCRIPT, "2026-11-27T17:47:08.000Z").outcome, { state: "done", reply: "N-DONE" });
});

test("a prompt folded into a running turn, or queued until it ends, is still the anchor", () => {
  assert.deepEqual(turnAfter(TRANSCRIPT, "2026-11-27T17:46:58.000Z").outcome, { state: "done", reply: "M-DONE" });
  const queued = turnAfter(until("2026-11-27T17:46:09.130Z"), "2026-11-27T17:45:53.000Z");
  assert.equal(queued.startedAt, "2026-11-27T17:46:04.762Z");
  assert.equal(queued.outcome.state, "done");
});

test("with no send mark, the last prompt's turn is the one reported", () => {
  assert.deepEqual(turnAfter(TRANSCRIPT, null).outcome, { state: "done", reply: "N-DONE" });
  assert.deepEqual(turnAfter(until("2026-11-27T17:46:14.000Z"), null).outcome, { state: "done", reply: "LAUNCHED2" });
  assert.equal(turnAfter(until("2026-11-27T17:46:12.000Z"), null).outcome, null);
});

test("notices that arrive together make one turn", () => {
  const turn = turnAfter(TRANSCRIPT, "2026-11-27T17:46:11.000Z");
  assert.deepEqual(turn.outcome, { state: "done", reply: "LAUNCHED2" });
  assert.equal(turn.later[0].human, false);
  assert.match(turn.later[0].outcome.reply, /sleeper2/);
});

test("an answer that quotes a slash command does not open a turn", () => {
  const prompt = entry("user", "how do I compact?", { timestamp: "2026-10-10T10:00:01.000Z" });
  const answer = entry("assistant", [{ type: "text", text: "Type <command-name>/compact</command-name>." }], {
    timestamp: "2026-10-10T10:00:02.000Z", message: { stop_reason: "end_turn" },
  });
  const turn = turnAfter([prompt, answer], "2026-10-10T10:00:00.000Z");
  assert.equal(turn.outcome.state, "done");
  assert.equal(turn.superseded, false);
});

test("a prompt with no ending, followed by another, was cut short", () => {
  const first = entry("user", "first", { timestamp: "2026-10-10T10:00:01.000Z" });
  const second = entry("user", "second", { timestamp: "2026-10-10T10:00:05.000Z" });
  const turn = turnAfter([first, second], "2026-10-10T10:00:00.000Z");
  assert.equal(turn.outcome, null);
  assert.equal(turn.superseded, true);
});

test("after the answer: background agents still running, and what the last notification turn said", () => {
  const turn = turnAfter(TRANSCRIPT, "2026-11-27T17:45:25.000Z");
  const notes = afterNotes(turn, { state: "background", agents: 2 });
  assert.match(notes[0], /^2 background agents still running/);
  assert.match(notes[1], /turns opened by background-agent notifications ran; the last one ended with:\nN-DONE$/);
  assert.match(afterNotes({ later: [] }, { state: "turn", notification: true, agents: 0 })[0], /notification is running/);
  assert.deepEqual(afterNotes({ later: [] }, { state: "idle", agents: 0 }), []);
  const text = textOf(formatOutcome("s-1", { state: "done", reply: "C-DONE", after: notes }, { waitedSeconds: 30 }));
  assert.match(text, /C-DONE\n\n\(2 background agents still running/);
});

test("list_sessions: background work only still reads as working, for the routine", () => {
  const busyRe = /^(working|running)/;
  const idleRe = /^(idle|waiting for input)/;
  const bg = liveStatusText(busy, null, Date.now(), { state: "background", agents: 2 });
  assert.equal(bg, "working in the background: 2 background agents running, main conversation idle and accepting prompts");
  assert.match(bg, busyRe);
  assert.doesNotMatch(bg, idleRe);
  assert.match(liveStatusText(busy, null, Date.now(), { state: "background", agents: 0 }), /background agents or tasks running/);
  assert.equal(liveStatusText(busy, null, Date.now(), { state: "turn", notification: false, agents: 2 }), "working");
});

test("background shells are read from the claude process's own bash children", () => {
  const snap = (cmd) =>
    `/bin/bash -c source /home/u/.claude/shell-snapshots/snapshot-bash-1-x.sh 2>/dev/null || true && ` +
    `{ \\builtin unalias -- 'which'; } >/dev/null 2>&1 || true && eval '${cmd}' < /dev/null && pwd -P >| /tmp/claude-4fe2-cwd`;
  const ps = [
    "100 90 claude --rc s",
    `200 100 ${snap("npm run dev")}`,
    "201 200 sleep 400",
    `300 100 ${snap("echo '\\''hi'\\''")}`,
    "400 100 node /usr/lib/some-mcp-server.js",
    `500 1 ${snap("sleep 9")}`,
  ].join("\n");
  assert.deepEqual(parseShells("100", ps), [
    { pid: 200, command: "npm run dev" },
    { pid: 300, command: "echo 'hi'" },
  ]);
  assert.deepEqual(parseShells("100", ""), []);
});

test("an Esc before any reply hands the prompt back; one after a reply does not", () => {
  const prompt = entry("user", "Write an essay.\nNo tools.", { timestamp: "2026-10-10T10:00:01.000Z" });
  assert.equal(restoredDraft([prompt]), "Write an essay.\nNo tools.");
  const said = entry("assistant", [{ type: "text", text: "Tides are" }], { timestamp: "2026-10-10T10:00:03.000Z" });
  assert.equal(restoredDraft([prompt, said]), null);
  const marker = entry("user", [{ type: "text", text: "[Request interrupted by user]" }], { timestamp: "2026-10-10T10:00:02.000Z" });
  assert.equal(restoredDraft([prompt, marker]), null);
  // A notification turn is nobody's draft, and the recorded session ends on a full turn.
  assert.equal(restoredDraft(until("2026-11-27T17:46:09.200Z")), null);
  assert.equal(restoredDraft(TRANSCRIPT), null);
});

test("the keys that erase a draft err on the side of too many", () => {
  const keys = (text) => clearDraftKeys(text).split(" ").length / 2;
  assert.equal(keys("short"), 6);
  assert.equal(keys("a\nb\nc"), 8);
  assert.ok(keys("x".repeat(4000)) >= 100);
  assert.equal(keys("x".repeat(10 ** 6)), 3000);
});

test("the pending mark: time, transcript line and conversation, or the time alone from older records", () => {
  assert.deepEqual(parsePending("2026-11-27T17:45:25.000Z 512 2f8bd080-2260-4185-95b2-c821808e7915"), {
    at: "2026-11-27T17:45:25.000Z", fromLine: 512, sid: "2f8bd080-2260-4185-95b2-c821808e7915",
  });
  assert.deepEqual(parsePending("2026-11-27T17:45:25.000Z\n"), { at: "2026-11-27T17:45:25.000Z", fromLine: null, sid: null });
  assert.equal(parsePending(""), null);
});
