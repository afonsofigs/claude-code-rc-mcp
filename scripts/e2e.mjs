// End-to-end check of every tool against a running instance of this server.
//
// It drives real Claude Code sessions, so it runs on the dev server itself
// (it looks at tmux, processes and status files there) against a local
// instance whose SSH_HOST is 127.0.0.1 - see "Test locally" in CLAUDE.md.
// The sessions it opens show up at claude.ai/code and are closed (archived)
// before it ends.
//
//   E2E_URL      MCP endpoint            (default http://localhost:3901/mcp)
//   E2E_TOKEN    bearer token            (default "t")
//   E2E_BASE     PROJECTS_BASE_DIR       (default /home/vscode/localCode)
//   E2E_PROJECT  trusted test project    (default rc-mcp-test)
//   E2E_STATE    the instance's REMOTE_STATE_DIR (default ~/.claude-rc-mcp-e2e), kept apart
//                from the real one: expiry would otherwise close real sessions
//   E2E_ONLY     comma-separated scenario names, to run a subset
//
// The trust_folder scenario trusts a fresh folder under E2E_PROJECT for good:
// Claude Code keeps that entry in its config after the folder is removed.

import { execSync } from "node:child_process";
import { mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const URL_ = process.env.E2E_URL || "http://localhost:3901/mcp";
const TOKEN = process.env.E2E_TOKEN || "t";
const BASE = process.env.E2E_BASE || "/home/vscode/localCode";
const PROJECT = process.env.E2E_PROJECT || "rc-mcp-test";
const ONLY = (process.env.E2E_ONLY || "").split(",").filter(Boolean);
// The instance under test must run with REMOTE_STATE_DIR set to this, apart from any real one.
const STATE = process.env.E2E_STATE || `${homedir()}/.claude-rc-mcp-e2e`;
const SESSIONS = `${process.env.CLAUDE_CONFIG_DIR || `${homedir()}/.claude`}/sessions`;
const PROJECTS = `${process.env.CLAUDE_CONFIG_DIR || `${homedir()}/.claude`}/projects`;

const sh = (cmd) => {
  try { return execSync(cmd, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; }
};
// Claude Code moves a plain `sleep` to the background, which ends the turn; this keeps it busy.
const LONG_TURN =
  "Use the Bash tool, in the foreground (not in the background), to run exactly: " +
  "python3 -c \"import time; time.sleep(60)\" - wait for it to finish, then reply with exactly: DONE";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const client = new Client({ name: "e2e", version: "1" });
await client.connect(new StreamableHTTPClientTransport(new URL(URL_), {
  requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
}));

async function call(name, args = {}) {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 600000 });
  const text = r.content.map((c) => c.text).join("\n");
  console.log(`\n→ ${name} ${JSON.stringify(args)}\n${r.isError ? "[isError] " : ""}${text}`);
  return { text, isError: Boolean(r.isError) };
}

let failures = 0;
function check(cond, what) {
  console.log(`${cond ? "  ✔" : "  ✘"} ${what}`);
  if (!cond) failures++;
}

/** A shell step the scenario relies on: where `sh` swallows a failure, this one fails a check. */
function must(cmd, what) {
  try {
    execSync(cmd, { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
    return true;
  } catch (err) {
    check(false, `${what} (${String(err.stderr || err.message).trim()})`);
    return false;
  }
}

/** Make a session look idle for longer than the retention (default 14 days). */
function age(id) {
  const tr = transcriptOf(id);
  if (!tr) return check(false, `the transcript of ${id} is found, to be aged`);
  return must(`touch -d "40 days ago" "${tr}"`, `the transcript of ${id} is aged`);
}

const idOf = (text) => text.match(/^Session started: (\S+)/m)?.[1];
const urlOf = (text) => text.match(/https:\/\/claude\.ai\/code\/session_\w+/)?.[0];
const panePid = (id) => sh(`tmux display -p -t rc-${id} '#{pane_pid}' 2>/dev/null`);
const procAlive = (pid) => Boolean(pid) && sh(`ps -o stat= -p ${pid}`).replace(/Z.*/, "") !== "";
const statusFiles = (id) => sh(`grep -l '"tmux": *"rc-${id}:' ${SESSIONS}/*.json 2>/dev/null`);
const tmuxAlive = (id) => sh(`tmux has-session -t rc-${id} 2>/dev/null && echo yes`) === "yes";
const recordExists = (id) => existsSync(`${STATE}/${id}.meta`);
const filesLeft = (id) => sh(`ls ${STATE} | grep -F ${id}`);
const transcriptOf = (id) => sh(`find ${PROJECTS} -maxdepth 2 -name "${meta(id).sessionId}.jsonl" | head -n 1`);
const meta = (id) => JSON.parse(readFileSync(`${STATE}/${id}.meta`, "utf-8"));

/** Nothing of the session left running: tmux, process, status file. */
function checkGone(id, pid) {
  check(!tmuxAlive(id), `tmux session rc-${id} is gone`);
  check(!procAlive(pid), `process ${pid || "?"} is gone`);
  check(statusFiles(id) === "", `no status file names rc-${id}`);
}

async function startInteractive(name, extra = {}) {
  const r = await call("start_session", { name, path: PROJECT, bypass_permissions: true, ...extra });
  const id = idOf(r.text);
  check(!r.isError && id && urlOf(r.text) && /mode: conversational/.test(r.text), `${name}: started empty, conversational, with a URL`);
  return { id, url: urlOf(r.text), pid: panePid(id) };
}

/**
 * Give an empty session a conversation. `--resume` reopens only a conversation that holds
 * messages, and an empty session's transcript has none (mode, permission-mode, session-owner
 * and bridge-session lines only): killed in that state, a session cannot be resumed to be
 * closed, and stays unarchived at claude.ai/code. One cheap turn gives it a user and an
 * assistant entry, and the check waits until both are in the file.
 */
async function makeResumable(id) {
  await call("send_prompt", { id, prompt: "Reply with exactly: OK", wait_seconds: 90 });
  const messages = () => Number(sh(`grep -cE '"type":"(user|assistant)"' "${transcriptOf(id)}"`)) || 0;
  for (let i = 0; i < 20 && messages() < 2; i++) await sleep(500);
  check(messages() >= 2, `${id}: its transcript holds a conversation, so it can be resumed`);
}

const scenarios = {
  async tools() {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    check(names.includes("disconnect_session"), "disconnect_session is offered");
    const stop = tools.find((t) => t.name === "stop_session");
    check(/Deprecated/.test(stop.inputSchema.properties.forget?.description || ""), "stop_session still accepts forget, marked deprecated");
    const start = tools.find((t) => t.name === "start_session").inputSchema.properties;
    check(/Deprecated/.test(start.interactive?.description || "") && /Deprecated/.test(start.worktree?.description || ""),
      "start_session still accepts interactive and worktree, marked deprecated");
  },

  // start → send_prompt → get_reply → interrupt → list → disconnect → resume → send_prompt → stop
  async lifecycle() {
    const s = await startInteractive("e2e-life");
    if (!s.id) return;
    let r = await call("send_prompt", { id: s.id, prompt: "Reply with exactly: PONG", wait_seconds: 120 });
    check(!r.isError && /PONG/.test(r.text), "send_prompt returns the answer");
    r = await call("get_reply", { id: s.id, wait_seconds: 10 });
    check(/PONG/.test(r.text), "get_reply returns the same answer");

    r = await call("send_prompt", { id: s.id, prompt: LONG_TURN, wait_seconds: 8 });
    check(/still working/.test(r.text), "a long turn is reported as still working");
    r = await call("interrupt_session", { id: s.id });
    check(!r.isError && /Interrupted/.test(r.text), "interrupt_session stops it");

    r = await call("list_sessions");
    check(new RegExp(`${s.id}  -  conversational · idle \\(last active \\d+[sm] ago\\)`).test(r.text),
      "list_sessions lists it idle, and since when");

    r = await call("disconnect_session", { id: s.id });
    check(!r.isError && /archive=200/.test(r.text), "disconnect_session confirms the archive");
    checkGone(s.id, s.pid);
    check(recordExists(s.id) && Boolean(meta(s.id).archivedAt), "the record is kept, marked archived");
    r = await call("list_sessions");
    check(new RegExp(`${s.id}.*disconnected \\(archived`).test(r.text), "list_sessions shows it disconnected and resumable");

    r = await call("resume_session", { id: s.id });
    check(!r.isError && urlOf(r.text) === s.url, "resume_session brings it back under the same URL");
    check(recordExists(s.id) && !meta(s.id).archivedAt, "the record no longer says archived");
    r = await call("send_prompt", { id: s.id, prompt: "Reply with exactly: AGAIN", wait_seconds: 120 });
    check(/AGAIN/.test(r.text), "it answers after the resume");

    const pid = panePid(s.id);
    r = await call("stop_session", { id: s.id });
    check(!r.isError && /archive=200/.test(r.text), "stop_session confirms the archive");
    checkGone(s.id, pid);
    check(!recordExists(s.id) && filesLeft(s.id) === "", "the record is removed, with every file of it");
    r = await call("list_sessions");
    check(!r.text.includes(s.id), "list_sessions no longer lists it");
    r = await call("get_reply", { id: s.id, wait_seconds: 0 });
    check(r.isError && /No session/.test(r.text), "get_reply cannot bring it back");
    r = await call("send_prompt", { id: s.id, prompt: "hello" });
    check(r.isError && /No session/.test(r.text), "send_prompt cannot bring it back");
  },

  // A session started with a prompt, closed in the middle of a turn.
  async busy() {
    const r0 = await call("start_session", {
      name: "e2e-busy", path: PROJECT, bypass_permissions: true,
      prompt: LONG_TURN,
    });
    const id = idOf(r0.text);
    check(Boolean(id && urlOf(r0.text)), "started with a prompt");
    if (!id) return;
    const pid = panePid(id);
    await sleep(5000);
    const r = await call("stop_session", { id, forget: false });
    check(!r.isError && /archive=200/.test(r.text), "stop_session mid-turn confirms the archive (forget is ignored)");
    checkGone(id, pid);
    check(!recordExists(id) && filesLeft(id) === "", "the record is removed, with every file of it");
  },

  // Killed outright, like a container restart does: closing it resumes it and ends it again.
  // One session at a time: the dev server is short on memory.
  async dead() {
    const a = await startInteractive("e2e-dead-stop");
    if (a.pid) sh(`kill -9 ${a.pid}`);
    await sleep(1500);
    check(!tmuxAlive(a.id) && statusFiles(a.id) !== "", "a SIGKILL leaves no tmux session but an orphan status file");

    let r = await call("stop_session", { id: a.id });
    check(!r.isError && /archive=200/.test(r.text) && /resumed and ended again/.test(r.text), "stop_session resumes a dead session to archive it");
    checkGone(a.id, a.pid);
    check(!recordExists(a.id) && filesLeft(a.id) === "", "its record is removed, with every file of it");

    const b = await startInteractive("e2e-dead-disc");
    if (b.pid) sh(`kill -9 ${b.pid}`);
    await sleep(1500);
    r = await call("disconnect_session", { id: b.id });
    check(!r.isError && /archive=200/.test(r.text), "disconnect_session archives a dead session too");
    checkGone(b.id, b.pid);
    check(recordExists(b.id) && Boolean(meta(b.id).archivedAt), "its record is kept, marked archived");
    r = await call("stop_session", { id: b.id });
    check(!r.isError && /already archived/.test(r.text), "stopping it afterwards needs no second resume");
    check(!recordExists(b.id) && !tmuxAlive(b.id), "and removes it");
  },

  // A folder Claude Code does not trust.
  async untrusted() {
    const rel = `${PROJECT}/untrusted-${randomBytes(3).toString("hex")}`;
    const dir = `${BASE}/${rel}`;
    mkdirSync(dir, { recursive: true });
    sh(`git -C ${dir} init -q`);
    try {
      const before = sh(`ls ${STATE}`);
      let r = await call("start_session", { name: "e2e-untrusted", path: rel });
      check(r.isError && /does not trust/.test(r.text) && /trust_folder: true/.test(r.text), "start_session refuses it up front, and says why");
      check(sh(`ls ${STATE}`) === before && !sh("tmux ls 2>/dev/null").includes("e2e-untrusted"), "nothing was launched or recorded");

      // A session that got stuck on the dialog anyway (launched by hand, as an older version would have).
      const id = `e2e-blocked-${randomBytes(3).toString("hex")}`;
      writeFileSync(`${STATE}/${id}.meta`, JSON.stringify({
        mode: "session", dir, name: "e2e-blocked", sessionId: randomUUID(), bypass: true, createdAt: new Date().toISOString(),
      }));
      sh(`tmux new-session -d -s rc-${id} -c ${dir} '${process.env.CLAUDE_BIN || "claude"} --dangerously-skip-permissions --rc e2e-blocked'`);
      await sleep(6000);
      const pid = panePid(id);
      r = await call("list_sessions");
      check(new RegExp(`${id}.*folder trust dialog`).test(r.text), "list_sessions shows it stuck on the trust dialog");
      r = await call("get_reply", { id, wait_seconds: 15 });
      check(r.isError && /folder trust dialog/.test(r.text) && !/still working/.test(r.text), "get_reply reports the dialog, never 'still working'");
      r = await call("send_prompt", { id, prompt: "hello" });
      check(r.isError && /folder trust dialog/.test(r.text), "send_prompt refuses it");
      r = await call("interrupt_session", { id });
      check(r.isError && /folder trust dialog/.test(r.text), "interrupt_session refuses it");
      r = await call("resume_session", { id });
      check(r.isError && /folder trust dialog/.test(r.text), "resume_session reports it");
      check(tmuxAlive(id) && /No, exit/.test(sh(`tmux capture-pane -p -t rc-${id}`)), "the dialog is still there, unanswered");
      r = await call("stop_session", { id });
      check(!r.isError && /never connected/.test(r.text), "stop_session ends it: nothing to archive");
      checkGone(id, pid);
      check(!recordExists(id) && filesLeft(id) === "", "its record is removed, with every file of it");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },

  // trust_folder, explicitly asked for, on a folder that was never trusted.
  async trustFolder() {
    const rel = `${PROJECT}/trusted-by-e2e-${randomBytes(3).toString("hex")}`;
    const dir = `${BASE}/${rel}`;
    mkdirSync(dir, { recursive: true });
    sh(`git -C ${dir} init -q`);
    try {
      const r0 = await call("start_session", { name: "e2e-trust", path: rel, trust_folder: true });
      const id = idOf(r0.text);
      check(!r0.isError && Boolean(id && urlOf(r0.text)), "with trust_folder the session starts and connects");
      const config = JSON.parse(readFileSync(`${homedir()}/.claude.json`, "utf-8"));
      check(config.projects?.[dir]?.hasTrustDialogAccepted === true, "Claude Code recorded the trust itself");
      if (id) {
        const pid = panePid(id);
        const r = await call("stop_session", { id });
        check(!r.isError && /archive=200/.test(r.text), "and stop_session archives it");
        checkGone(id, pid);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },

  // Sessions not active for longer than the retention are closed for good - archived first.
  async expiry() {
    // A session killed outright (as a restart does): expiring it resumes and ends it, archived.
    const a = await startInteractive("e2e-expire");
    if (!a.id) return;
    await makeResumable(a.id);
    must(`kill -9 ${a.pid}`, `${a.id}: the session process is killed`);
    await sleep(1500);
    age(a.id);
    let r = await call("list_sessions");
    check(new RegExp(`${a.id}.*being closed for good`).test(r.text), "list_sessions starts closing an expired session, and says so");
    let closedLine = "";
    for (let i = 0; i < 24 && !closedLine; i++) {
      await sleep(5000);
      r = await call("list_sessions");
      closedLine = r.text.split("\n").find((l) => l.includes(a.id) && /archive=200/.test(l)) || "";
    }
    check(/Closed for good after/.test(r.text) && Boolean(closedLine), "a later list_sessions reports it closed and archived (archive=200)");
    check(!r.text.split("Sessions (")[1]?.includes(a.id), "and no longer lists it");
    checkGone(a.id, a.pid);
    check(!recordExists(a.id) && filesLeft(a.id) === "", "its record is removed, with every file of it");

    // Disconnected (so archived already) and then expired: forgotten, with no resume.
    const b = await startInteractive("e2e-expire-disc");
    if (b.id) {
      await call("disconnect_session", { id: b.id });
      age(b.id);
      r = await call("list_sessions");
      check(!r.text.includes(b.id) && !tmuxAlive(b.id) && !recordExists(b.id), "an expired disconnected session is forgotten at once, without a resume");
    }

    // One that cannot be archived from here (its transcript is gone): it stays, flagged, with its URL.
    const c = await startInteractive("e2e-expire-gone");
    if (c.id) {
      await makeResumable(c.id);
      must(`kill -9 ${c.pid}`, `${c.id}: the session process is killed`);
      await sleep(1500);
      const tr = transcriptOf(c.id);
      must(`mv "${tr}" "${tr}.e2e"`, `${c.id}: the transcript is moved away`);
      r = await call("list_sessions");
      check(new RegExp(`${c.id}.*NOT archived at claude.ai/code \\(its transcript is gone`).test(r.text) && r.text.includes(c.url),
        "a session that cannot be archived stays listed as NOT archived, with the reason and its URL");
      check(recordExists(c.id), "its record is kept");
      must(`mv "${tr}.e2e" "${tr}"`, `${c.id}: the transcript is moved back`);
      r = await call("stop_session", { id: c.id });
      check(!r.isError && /archive=200/.test(r.text), "once it can be resumed, stop_session archives it and removes it");
      check(!recordExists(c.id) && !tmuxAlive(c.id), "and it is gone");
    }

    // A legacy Remote Control server that is not running: flagged too, never silently dropped.
    const id = `e2e-srv-off-${randomBytes(3).toString("hex")}`;
    writeFileSync(`${STATE}/${id}.meta`, JSON.stringify({ mode: "server", dir: `${BASE}/${PROJECT}`, name: "e2e-srv-off", bypass: false }));
    writeFileSync(`${STATE}/${id}.url`, "https://claude.ai/code?environment=env_e2eOff");
    r = await call("list_sessions");
    check(new RegExp(`${id}.*NOT archived.*legacy Remote Control server`).test(r.text), "a legacy server that is not running stays listed as NOT archived");
    r = await call("stop_session", { id });
    check(!r.isError && !recordExists(id) && filesLeft(id) === "", "stop_session removes it");
  },

  // The old parameters, and what they no longer do: no Remote Control server is launched.
  async legacyParams() {
    const r0 = await call("start_session", { name: "e2e-legacy", path: PROJECT, interactive: false, worktree: true });
    const id = idOf(r0.text);
    check(!r0.isError && Boolean(id && urlOf(r0.text)) && /mode: conversational/.test(r0.text),
      "interactive: false and worktree: true are ignored: an empty conversational session opens");
    if (!id) return;
    check(meta(id).mode === "session" && !/remote-control/.test(sh(`tmux display -p -t rc-${id} '#{pane_start_command}'`)),
      "it is not a Remote Control server");
    const pid = panePid(id);
    const r = await call("stop_session", { id });
    check(!r.isError && /archive=200/.test(r.text), "and stop_session archives it");
    checkGone(id, pid);
  },

  // Background agents: the main conversation takes prompts while they run, an Esc
  // spares them, a prompt that lands in a notification turn is answered there, and
  // interrupt_session stops them (and their shells) but not the main conversation's shells.
  async background() {
    const s = await startInteractive("e2e-bg");
    if (!s.id) return;
    const tr = () => transcriptOf(s.id);
    const lines = () => Number(sh(`wc -l < "${tr()}"`)) || 0;
    // The agent waits on a shell of its own, which outlives the whole scenario unless
    // stopped. Durations no other process on the machine is likely to sleep for.
    const agentShell = () => sh(`pgrep -f -x 'sleep 917'`);
    const ownShell = () => sh(`pgrep -f -x 'sleep 1213'`);
    const listed = async () => (await call("list_sessions")).text.split("\n").find((l) => l.includes(s.id)) || "";

    // Closed whatever happens, so a failure leaves no agent or shell behind for the next scenario.
    try {
    let r = await call("send_prompt", {
      id: s.id, wait_seconds: 120,
      prompt: "Do two things in one message: (a) the Bash tool with command `sleep 1213` and run_in_background true; " +
        "(b) the Agent tool with run_in_background true, subagent_type general-purpose, description \"sleeper\", prompt " +
        "\"Run the Bash command `sleep 917` and then answer with the single word DONE.\" Then reply with exactly: LAUNCHED",
    });
    check(/LAUNCHED/.test(r.text), "a background agent and a background shell are launched");
    await sleep(3000);
    check(Boolean(agentShell()) && Boolean(ownShell()), "the agent's shell and the main conversation's shell both run");
    check(/working in the background: 1 background agent running, main conversation idle and accepting prompts/.test(await listed()),
      "list_sessions: working in the background, main conversation accepting prompts");

    // 1. Main conversation free: straight in, no Esc.
    r = await call("send_prompt", { id: s.id, prompt: "Reply with exactly: FREE", wait_seconds: 120 });
    check(!r.isError && /FREE/.test(r.text) && /the main conversation was free/.test(r.text) && !/interrupted/.test(r.text),
      "send_prompt goes straight in while the agent runs");
    check(Boolean(agentShell()), "the agent is still running");

    // 2. Main conversation in a turn: Esc, then the prompt; the agent survives, and the
    //    prompt is not appended to one an early Esc handed back to the input box.
    r = await call("send_prompt", { id: s.id, prompt: "Write a 1500-word essay about ocean tides. No tools.", wait_seconds: 0 });
    r = await call("send_prompt", { id: s.id, prompt: "Reply with exactly: AFTER-ESC", wait_seconds: 120 });
    check(/Reply from session "[^"]+":\n\nAFTER-ESC\s*(\n|$)/.test(r.text) && /interrupted/.test(r.text) && /1 background agent kept running/.test(r.text),
      "a running turn is interrupted first, and the agent kept running");
    const sent = sh(`grep -a '"turnOrigin":"human"' "${tr()}" | tail -n 1`);
    check(/"content":"Reply with exactly: AFTER-ESC"/.test(sent), "the prompt went in alone, not appended to one the Esc handed back");
    check(Boolean(agentShell()), "the agent survived the Esc");

    // 3. A prompt pasted as a notification turn opens is answered by that turn. The model is told not to
    //    wait in a Yield: there the notification would land inside the launching turn, with no turn of its own.
    let raced = false;
    for (let attempt = 0; attempt < 2 && !raced; attempt++) {
      const from = lines();
      r = await call("send_prompt", {
        id: s.id, wait_seconds: 120,
        prompt: "Use the Agent tool once with run_in_background true, subagent_type general-purpose, description \"quick\", " +
          "prompt \"Answer with the single word QUICK.\" When its notification arrives, run the Bash command `ls` three times, " +
          "one call per message, before you reply. Do not call the Yield tool. Now reply with exactly: LAUNCHED2",
      });
      for (let i = 0; i < 300; i++) {
        if (sh(`tail -n +${from + 1} "${tr()}" | grep -c '"turnOrigin":"task_notification"'`) !== "0") break;
        await sleep(100);
      }
      r = await call("send_prompt", { id: s.id, prompt: "Reply with exactly: RACE", wait_seconds: 120 });
      raced = /handed to it/.test(r.text);
      check(/RACE/.test(r.text), `the prompt sent as a notification arrived is answered (attempt ${attempt + 1})`);
    }
    check(raced, "send_prompt found a notification turn running and handed the prompt to it, without an Esc");

    // 4. get_reply returns the answer to the prompt sent, not a later notification turn's.
    r = await call("send_prompt", {
      id: s.id, wait_seconds: 120,
      prompt: "Use the Agent tool once with run_in_background true, subagent_type general-purpose, description \"quick2\", " +
        "prompt \"Answer with the single word QUICK2.\" Do not call the Yield tool. Then reply with exactly: LAUNCHED3",
    });
    for (let i = 0; i < 60; i++) {
      await sleep(2000);
      const last = sh(`grep -a '"turnOrigin":"' "${tr()}" | tail -n 1`);
      if (/task_notification/.test(last) && /\[engine\] turn \d+ end/.test(sh(`grep -a '\\[engine\\] turn' ${STATE}/${s.id}.debug | tail -n 1`))) break;
    }
    r = await call("get_reply", { id: s.id, wait_seconds: 10 });
    check(/Reply from session[\s\S]*\n\nLAUNCHED3/.test(r.text) &&
      /opened by background-agent notifications ran; (its|their) text, ending included, comes as blocks marked "\(notification turn\)"/.test(r.text) &&
      /\] \(notification turn\) /.test(r.text),
      "get_reply returns the prompt's answer, with the notification turn's text as blocks and a note that counts it");
    check(/1 background agent still running/.test(r.text), "and says the sleeper is still running");

    // 5. interrupt_session, keeping the agents: nothing to stop in the main conversation.
    r = await call("interrupt_session", { id: s.id, keep_background_agents: true });
    check(!r.isError && /only has 1 background agent running, kept as asked/.test(r.text) && Boolean(agentShell()),
      "interrupt_session with keep_background_agents leaves the agent running");

    // 6. interrupt_session, by default: the agent and its shell stop, the main conversation's shell stays.
    r = await call("interrupt_session", { id: s.id });
    check(!r.isError && /stopped 1 background agent/.test(r.text), "interrupt_session stops the background agent");
    check(/shells that ended during the stop \(an agent's own shells stop with it\): `sleep 917`/.test(r.text) &&
      /background shells still running: `sleep 1213`/.test(r.text),
      "and says which shells stopped with it and which still run");
    check(/Artifact comment auto-replies/.test(r.text), "and names the shortcut's side effects");
    check(!agentShell() && Boolean(ownShell()), "the agent's shell is gone, the main conversation's shell still runs");
    check(/idle, background shell running/.test(await listed()), "list_sessions: idle, background shell running");
    r = await call("interrupt_session", { id: s.id });
    check(!r.isError && /nothing to interrupt/.test(r.text) && /background shells were left running/.test(r.text) && Boolean(ownShell()),
      "with nothing running, interrupt_session does nothing, and leaves the shell");

    const pid = panePid(s.id);
    r = await call("stop_session", { id: s.id });
    check(!r.isError && /archive=200/.test(r.text), "stop_session archives it");
    await sleep(2000);
    checkGone(s.id, pid);
    check(!ownShell() && !agentShell(), "no shell of it is left running");
    check(!recordExists(s.id) && filesLeft(s.id) === "", "the record is removed, with every file of it");
    } finally {
      if (recordExists(s.id)) await call("stop_session", { id: s.id });
      sh(`pkill -f -x 'sleep 917'; pkill -f -x 'sleep 1213'`);
    }
  },

  // The main conversation waiting in a Yield for its background agent: listed as working in
  // the background and accepting prompts; a prompt goes in with no Esc, ends the wait and is
  // answered in that turn while the agent keeps running. A sub-agent's own Yield changes
  // nothing. interrupt_session still stops the wait, with or without the agents.
  async yieldWait() {
    const s = await startInteractive("e2e-yield");
    if (!s.id) return;
    const tr = () => transcriptOf(s.id);
    const agentShell = () => sh(`pgrep -f -x 'sleep 919'`);
    const yielderShell = () => sh(`pgrep -f -x 'sleep 921'`);
    // A Yield the debug log shows still open, made by a sub-agent (its call is in a sub-agent's transcript).
    const subAgentWaits = () => {
      const open = new Map();
      for (const line of sh(`grep -a 'tool_dispatch_.* tool=Yield ' ${STATE}/${s.id}.debug`).split("\n")) {
        const m = line.match(/tool_dispatch_(start|end) tool=Yield toolUseId=(\w+)/);
        if (m && m[1] === "start") open.set(m[2], true);
        else if (m) open.delete(m[2]);
      }
      const agents = tr().replace(/\.jsonl$/, "/subagents");
      return [...open.keys()].some((u) => sh(`grep -rlF '"type":"tool_use","id":"${u}"' "${agents}" 2>/dev/null`) !== "");
    };
    const listed = async () => (await call("list_sessions")).text.split("\n").find((l) => l.includes(s.id)) || "";
    const WAITING = /working in the background: background agents or tasks running, main conversation waiting on them and accepting prompts/;
    const YIELD = "Call the Yield tool now to wait for your background agent, and do not reply before it returns.";
    // A wait shows in list_sessions within a minute, or the model did not call Yield.
    const waitsInYield = async () => {
      for (let i = 0; i < 30; i++) {
        await sleep(2000);
        if (WAITING.test(await listed())) return true;
      }
      return false;
    };

    try {
    // Launch and wait are two prompts: asked for both at once, the model does not always wait.
    let r = await call("send_prompt", {
      id: s.id, wait_seconds: 120,
      prompt: "Use the Agent tool once with run_in_background true, subagent_type general-purpose, description \"sleeper\", " +
        "prompt \"Run the Bash command `sleep 919` and then answer with the single word DONE.\" Then reply with exactly: LAUNCHED",
    });
    check(/LAUNCHED/.test(r.text), "a background agent is launched");
    r = await call("send_prompt", { id: s.id, prompt: YIELD, wait_seconds: 0 });
    check(await waitsInYield(), "list_sessions: waiting in a Yield reads as working in the background, accepting prompts");
    check(Boolean(agentShell()), "the agent's shell runs");

    // 1. A prompt during the wait: no Esc, the wait ends, the same turn answers it, and get_reply returns that.
    const from = Number(sh(`wc -l < "${tr()}"`)) || 0;
    r = await call("send_prompt", { id: s.id, prompt: "Reply with exactly: DURING-YIELD", wait_seconds: 0 });
    check(!r.isError && /waiting on its background work \(Yield\)/.test(r.text) && !/interrupted/.test(r.text),
      "send_prompt goes straight in during the wait, with no Esc");
    r = await call("get_reply", { id: s.id, wait_seconds: 120 });
    check(!r.isError && /Reply from session "[^"]+":\n\nDURING-YIELD\s*(\n|$)/.test(r.text), "get_reply returns the answer to it");
    const since = sh(`tail -n +${from + 1} "${tr()}"`);
    check(/a message arrived/.test(since) && /"type":"queued_command","prompt":"Reply with exactly: DURING-YIELD"/.test(since) &&
      !/\[Request interrupted by user/.test(since), "the wait ended on the message, with no Esc");
    check(Boolean(agentShell()), "the agent kept running");

    // 1b. Only a sub-agent waits in a Yield while the main conversation runs a foreground tool:
    //     an ordinary running turn, listed as working and Esc'd before a prompt.
    r = await call("send_prompt", {
      id: s.id, wait_seconds: 120,
      prompt: "Use the Agent tool once with run_in_background true, subagent_type general-purpose, description \"yielder\", " +
        "prompt \"Use the Bash tool with run_in_background true to run `sleep 921`, then call the Yield tool to wait for it, " +
        "then answer with the single word DONE.\" Then reply with exactly: LAUNCHED2",
    });
    let subWaits = false;
    for (let i = 0; i < 30 && !subWaits; i++) {
      await sleep(2000);
      subWaits = subAgentWaits();
    }
    check(/LAUNCHED2/.test(r.text) && subWaits, "a sub-agent waits in a Yield of its own");
    r = await call("send_prompt", { id: s.id, prompt: LONG_TURN, wait_seconds: 0 });
    await sleep(8000);
    const line = await listed();
    check(/· working\s*$/.test(line), `with the main conversation in a foreground tool, list_sessions says just working (${line.trim()})`);
    r = await call("send_prompt", { id: s.id, prompt: "Reply with exactly: AFTER-LONG", wait_seconds: 120 });
    check(/AFTER-LONG/.test(r.text) && /turn that was still running was interrupted/.test(r.text) && !/waiting on its background work/.test(r.text),
      "send_prompt interrupts that turn first, as before");
    check(Boolean(yielderShell()) && Boolean(agentShell()), "both agents kept running");

    // 2. interrupt_session keeping the agents: the wait is stopped with Esc, the agent is not.
    r = await call("send_prompt", { id: s.id, prompt: YIELD, wait_seconds: 0 });
    check(await waitsInYield(), "waiting in a Yield again");
    r = await call("interrupt_session", { id: s.id, keep_background_agents: true });
    check(!r.isError && /stopped the turn the main conversation was running \(it was waiting on its background work\), with Esc/.test(r.text) &&
      /kept running/.test(r.text) && Boolean(agentShell()), "interrupt_session with keep_background_agents stops only the wait");

    // 3. interrupt_session by default: the wait and the agent.
    r = await call("send_prompt", { id: s.id, prompt: YIELD, wait_seconds: 0 });
    check(await waitsInYield(), "waiting in a Yield once more");
    r = await call("interrupt_session", { id: s.id });
    check(!r.isError && /\(it was waiting on its background work\), with Esc/.test(r.text) && /stopped (\d+ background agents?|background agents or tasks)/.test(r.text),
      "interrupt_session stops the wait and the agent");
    await sleep(2000);
    check(!agentShell() && !yielderShell(), "the agents' shells are gone");

    const pid = panePid(s.id);
    r = await call("stop_session", { id: s.id });
    check(!r.isError && /archive=200/.test(r.text), "stop_session archives it");
    await sleep(2000);
    checkGone(s.id, pid);
    check(!recordExists(s.id) && filesLeft(s.id) === "", "the record is removed, with every file of it");
    } finally {
      if (recordExists(s.id)) await call("stop_session", { id: s.id });
      sh(`pkill -f -x 'sleep 919'; pkill -f -x 'sleep 921'`);
    }
  },

  // Text the main conversation writes while its turn runs: get_reply returns it before the
  // turn ends, after the session status, and every reply ends on `since:`. The same since
  // gives the same blocks, the returned since gives nothing new, the final answer comes once,
  // the prompt sent from here never comes back, and one typed in the terminal is one line.
  async progress() {
    const s = await startInteractive("e2e-progress");
    if (!s.id) return;
    const steps = (tag) =>
      "Do these steps in order, each as its own message. 1. Write one short sentence as plain text in your message " +
      `(not with echo or any other tool) that starts with ${tag}-TEXT: and says that you will now wait. ` +
      "2. Use the Bash tool, in the foreground (not in the background), " +
      `to run exactly: python3 -c "import time; time.sleep(45)" 3. Reply with exactly: ${tag}-DONE`;
    const STATUS = (what) => new RegExp(`^Session "${s.id}" status: ${what}`);
    const sinceOf = (text) => text.match(/\n\nsince: (\S+)$/)?.[1];
    const blocks = (text) => (text.match(/\n\n\[\d\d:\d\d:\d\d\] [^\n]*/g) || []).join("");
    const wroteText = (tag) => Number(sh(`grep -ac '"type":"text","text":"${tag}-TEXT' "${transcriptOf(s.id)}"`)) > 0;
    try {
      // 1. The text, before the turn ends. The model can skip the plain-text step; then the prompt goes once more.
      let tag;
      let start;
      let mid = "";
      for (const attempt of ["ONE", "TWO"]) {
        tag = attempt;
        const r = await call("send_prompt", { id: s.id, prompt: steps(tag), wait_seconds: 0 });
        // The CLI can still read idle for a moment after the paste: either is the session's own status.
        check(!r.isError && STATUS("(working|idle)").test(r.text) && Boolean(sinceOf(r.text)),
          "send_prompt starts with the session status and ends on since");
        start = sinceOf(r.text);
        mid = "";
        for (let i = 0; i < 20 && !new RegExp(`${tag}-TEXT|${tag}-DONE`).test(mid); i++) {
          mid = (await call("get_reply", { id: s.id, wait_seconds: 3, since: start })).text;
        }
        if (new RegExp(`${tag}-TEXT`).test(mid) || wroteText(tag)) break;
        console.log(`  (the model skipped the plain-text step for ${tag}; the prompt goes once more)`);
        await call("get_reply", { id: s.id, wait_seconds: 120, since: start });
      }
      check(new RegExp(`${tag}-TEXT`).test(mid) && /still working/.test(mid) && STATUS("working").test(mid) && !new RegExp(`${tag}-DONE`).test(mid),
        "get_reply returns the text written mid-turn while the turn still runs");
      check(new RegExp(`\\n\\[\\d\\d:\\d\\d:\\d\\d\\] ${tag}-TEXT`).test(mid) &&
        /Activity: turn running for [^·]+ · \d+ tool calls? · background agents: 0 launched/.test(mid),
        "each block has its time, after one activity line");
      check(!/Do these steps|python3|Bash completed/.test(mid), "neither the prompt sent from here nor the tool call or its result is in the reply");
      check(filesLeft(s.id).split("\n").every((f) => !/\.seen$/.test(f)), "no read position is kept on the dev server");

      // 2. The same since gives the same blocks; the returned since gives nothing new.
      const again = (await call("get_reply", { id: s.id, wait_seconds: 0, since: start })).text;
      check(blocks(again) === blocks(mid) && new RegExp(`${tag}-TEXT`).test(blocks(again)), "the same since gives the same blocks");
      const after = sinceOf(mid);
      let r = await call("get_reply", { id: s.id, wait_seconds: 0, since: after });
      check(!new RegExp(`${tag}-TEXT`).test(r.text) && /wrote no text after `since`/.test(r.text) && /still working/.test(r.text),
        "a repeat with the returned since returns nothing new, and says so");

      // 3. The end: the answer once, then "returned before".
      r = await call("get_reply", { id: s.id, wait_seconds: 120, since: sinceOf(r.text) });
      check(new RegExp(`Reply from session "[^"]+":\\n\\n${tag}-DONE\\n\\nsince: \\S+$`).test(r.text) && !new RegExp(`${tag}-TEXT`).test(r.text) &&
        /Activity: turn ran for/.test(r.text), "get_reply returns the final answer, without the text it returned before");
      const end = sinceOf(r.text);
      r = await call("get_reply", { id: s.id, wait_seconds: 0, since: end });
      check(/its final answer was returned before/.test(r.text) && !new RegExp(`${tag}-DONE`).test(r.text) && sinceOf(r.text) === end,
        "a repeat says that the answer was returned before, and repeats no text");

      // 4. A prompt typed in the terminal is one line, marked; its turn's text is marked too.
      must(`tmux send-keys -t rc-${s.id} -l 'Reply with exactly: TYPED-OK' && sleep 0.5 && tmux send-keys -t rc-${s.id} Enter`,
        "a prompt is typed into the session's terminal");
      r = { text: "" };
      for (let i = 0; i < 20 && !/\(later prompt\) TYPED-OK/.test(r.text); i++) r = await call("get_reply", { id: s.id, wait_seconds: 3, since: end });
      check(/\] \(prompt from claude\.ai\/code or the terminal\) Reply with exactly: TYPED-OK\n/.test(r.text) && /\(later prompt\) TYPED-OK/.test(r.text),
        "a prompt from elsewhere comes as one line, and its turn's text as later-prompt blocks");

      const pid = panePid(s.id);
      r = await call("stop_session", { id: s.id });
      check(!r.isError && /archive=200/.test(r.text), "stop_session archives it");
      checkGone(s.id, pid);
      check(!recordExists(s.id) && filesLeft(s.id) === "", "the record is removed, with the log of prompts sent");
    } finally {
      if (recordExists(s.id)) await call("stop_session", { id: s.id });
    }
  },

  // A Remote Control server recorded by an older version, which this one still has to close.
  // It is a stand-in: a real `claude remote-control` leaves an unarchived session at
  // claude.ai/code on every run (it keeps its environment on shutdown, by design). The
  // stand-in runs the same way - under a shell, piped into tee - and logs what the CLI
  // logs on SIGTERM, which was checked by hand against the real one.
  async legacyServer() {
    const id = `e2e-srv-${randomBytes(3).toString("hex")}`;
    const fake = `${STATE}/${id}.fake.sh`;
    writeFileSync(fake, [
      "#!/bin/sh",
      'debug="$1"',
      'echo "[bridge:work] Starting poll loop spawnMode=same-dir" >> "$debug"',
      'trap \'echo "[bridge:shutdown] SIGTERM received, shutting down" >> "$debug"; ' +
        'echo "[bridge:shutdown] Skipping archive+deregister to allow resume (env env_e2eFake, spawnMode same-dir)" >> "$debug"; exit 0\' TERM',
      'echo "Continue coding at https://claude.ai/code?environment=env_e2eFake"',
      "while :; do sleep 1; done",
    ].join("\n"), { mode: 0o755 });
    writeFileSync(`${STATE}/${id}.meta`, JSON.stringify({
      mode: "server", dir: `${BASE}/${PROJECT}`, name: "e2e-srv", bypass: false, createdAt: new Date().toISOString(),
    }));
    writeFileSync(`${STATE}/${id}.url`, "https://claude.ai/code?environment=env_e2eFake");
    sh(`tmux new-session -d -s rc-${id} -c ${BASE}/${PROJECT} '${fake} ${STATE}/${id}.debug 2>&1 | tee ${STATE}/${id}.log'`);
    await sleep(1500);
    const pid = panePid(id);
    const children = sh(`pgrep -P ${pid}`).split("\n").filter(Boolean);
    let r = await call("list_sessions");
    check(new RegExp(`${id}.*legacy remote-control server`).test(r.text), "list_sessions lists it as a legacy server");
    r = await call("send_prompt", { id, prompt: "hello" });
    check(r.isError && /legacy Remote Control/.test(r.text), "send_prompt refuses it");
    r = await call("disconnect_session", { id });
    check(r.isError && /cannot be resumed/.test(r.text) && tmuxAlive(id), "disconnect_session refuses it, and leaves it running");
    r = await call("stop_session", { id });
    check(r.isError && /NOT confirmed archived/.test(r.text) && /keeps its environment/.test(r.text) && /environment=env_e2eFake/.test(r.text),
      "stop_session ends it and says plainly it is not archived, with the URL");
    checkGone(id, pid);
    check(children.length === 2 && children.every((c) => !procAlive(c)), "the server and its tee are gone");
    check(!recordExists(id) && filesLeft(id) === "", "its record is removed, with every file of it");
  },
};

for (const [name, run] of Object.entries(scenarios)) {
  if (ONLY.length && !ONLY.includes(name)) continue;
  console.log(`\n=== ${name} ===`);
  try { await run(); } catch (err) { check(false, `${name} threw: ${err.stack || err}`); }
}
await client.close();
console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
