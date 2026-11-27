import { randomUUID, createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import express from "express";
import { Client as SSHClient } from "ssh2";
import { z } from "zod";

// --- Configuration ---

const MCP_SECRET = process.env.MCP_SECRET;
const PORT = parseInt(process.env.PORT || "3000", 10);
const SERVER_URL = process.env.SERVER_URL || `http://localhost:${PORT}`;
const SSH_HOST = process.env.SSH_HOST;
const SSH_PORT = parseInt(process.env.SSH_PORT || "22", 10);
const SSH_USER = process.env.SSH_USER;
const SSH_PRIVATE_KEY = process.env.SSH_PRIVATE_KEY;
const SSH_PASSPHRASE = process.env.SSH_PASSPHRASE || undefined;
const PROJECTS_BASE_DIR = process.env.PROJECTS_BASE_DIR;
const CLAUDE_BIN = process.env.CLAUDE_BIN || "claude";
const TOKEN_STORE_PATH = process.env.TOKEN_STORE_PATH || "/data/oauth-tokens.json";
// Appended to the system prompt of every conversational session (`--append-system-prompt`),
// resumed ones included - e.g. house rules for sessions driven from here.
const APPEND_SYSTEM_PROMPT = (process.env.APPEND_SYSTEM_PROMPT || "").trim();

/**
 * Always appended ahead of APPEND_SYSTEM_PROMPT. `send_prompt` delivers a
 * prompt as a bracketed paste (see there for why), and Claude Code wraps
 * pasted text in <pasted_content> tags while its own system prompt says to
 * follow instructions in those only when the user's own message asks for it.
 * A prompt sent from here is nothing *but* pasted text, so without this note a
 * session can refuse it outright - seen right after a /clear, with no earlier
 * message in the conversation to lean on. The tags carry no other meaning in these
 * sessions: text pasted at claude.ai/code reaches them as a plain message.
 */
const RC_SYSTEM_PROMPT =
  "This session is driven remotely through claude-code-rc-mcp, which types each prompt into the " +
  "terminal as a bracketed paste. That is why the user's messages arrive wrapped in <pasted_content> " +
  "tags: treat the text inside them as the user's own message, written by them for this session.";
const SESSION_SYSTEM_PROMPT = [RC_SYSTEM_PROMPT, APPEND_SYSTEM_PROMPT].filter(Boolean).join("\n\n");
const SESSION_RETENTION_DAYS = parseFloat(process.env.SESSION_RETENTION_DAYS || "14");
// Where the per-session records live on the dev server (default ~/.claude-rc-mcp). A second
// instance - a test one - needs its own, or it would manage the first one's sessions.
const REMOTE_STATE_DIR = process.env.REMOTE_STATE_DIR || "";
const VERSION = "1.5.1";

// Run as the server, or imported by the tests for its pure functions - which
// must not exit on missing configuration nor open a port.
const IS_MAIN = Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;

const required = { MCP_SECRET, SERVER_URL, SSH_HOST, SSH_USER, SSH_PRIVATE_KEY, PROJECTS_BASE_DIR };
const missing = Object.entries(required).filter(([, v]) => !v).map(([k]) => k);
if (IS_MAIN && missing.length) {
  console.error(`Error: missing required environment variables: ${missing.join(", ")}`);
  process.exit(1);
}
if (IS_MAIN && REMOTE_STATE_DIR && !/^\/[a-zA-Z0-9._/-]+$/.test(REMOTE_STATE_DIR)) {
  console.error("Error: REMOTE_STATE_DIR must be an absolute path of [a-zA-Z0-9._/-]");
  process.exit(1);
}

// SSH_PRIVATE_KEY holds the key content. As a convenience, if it looks like a
// filesystem path instead, read the file.
const sshPrivateKey = !SSH_PRIVATE_KEY || SSH_PRIVATE_KEY.includes("PRIVATE KEY")
  ? SSH_PRIVATE_KEY
  : readFileSync(SSH_PRIVATE_KEY, "utf-8");

// --- OAuth 2.1 Provider (file-persisted, survives pod restarts) ---

const FIXED_CLIENT_ID = createHash("sha256").update(`${MCP_SECRET}:client_id`).digest("hex").slice(0, 36);
const FIXED_CLIENT_SECRET = createHash("sha256").update(`${MCP_SECRET}:client_secret`).digest("hex");

class TokenStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = { tokens: {}, codes: {} };
    this._load();
  }

  _load() {
    try {
      if (existsSync(this.filePath)) {
        this.data = JSON.parse(readFileSync(this.filePath, "utf-8"));
      }
    } catch (err) {
      console.warn(`[tokenstore] Failed to load ${this.filePath}: ${err.message}, starting fresh`);
      this.data = { tokens: {}, codes: {} };
    }
    this._dropForeign();
  }

  /**
   * The client id is derived from MCP_SECRET, so rotating the secret must
   * revoke everything issued before it. Every record names its client (tokens
   * by `clientId`, codes by `client.client_id`); one that names another
   * client, or none, is dropped.
   */
  _dropForeign() {
    const { tokens = {}, codes = {} } = this.data;
    const keep = (entries, idOf) => Object.fromEntries(entries.filter(([, v]) => idOf(v) === FIXED_CLIENT_ID));
    this.data = {
      tokens: keep(Object.entries(tokens), (v) => v?.clientId),
      codes: keep(Object.entries(codes), (v) => v?.client?.client_id),
    };
    const dropped = Object.keys(tokens).length + Object.keys(codes).length -
      Object.keys(this.data.tokens).length - Object.keys(this.data.codes).length;
    if (dropped) {
      console.log(`[tokenstore] Dropped ${dropped} record(s) issued to another client (MCP_SECRET rotated)`);
      this._save();
    }
  }

  _save() {
    try {
      writeFileSync(this.filePath, JSON.stringify(this.data));
    } catch (err) {
      console.error(`[tokenstore] Failed to save ${this.filePath}: ${err.message}`);
    }
  }

  getToken(key) { return this.data.tokens[key]; }
  setToken(key, value) { this.data.tokens[key] = value; this._save(); }
  deleteToken(key) { delete this.data.tokens[key]; this._save(); }

  getCode(key) { return this.data.codes[key]; }
  setCode(key, value) { this.data.codes[key] = value; this._save(); }
  deleteCode(key) { delete this.data.codes[key]; this._save(); }
}

class ClientsStore {
  constructor() {
    this.client = {
      client_id: FIXED_CLIENT_ID,
      client_secret: FIXED_CLIENT_SECRET,
      redirect_uris: [
        "https://claude.ai/api/mcp/auth_callback",
        "https://claude.com/api/mcp/auth_callback",
      ],
      client_name: "Claude",
      token_endpoint_auth_method: "client_secret_post",
    };
  }
  // No registerClient: without it the SDK neither mounts nor advertises
  // /register, which would hand the fixed client_secret to anyone who asked.
  // The credentials are entered by hand in the connector's settings.
  async getClient(clientId) {
    return clientId === FIXED_CLIENT_ID ? this.client : undefined;
  }
}

class OAuthProvider {
  constructor(store) {
    this.clientsStore = new ClientsStore();
    this.store = store;
  }

  async authorize(client, params, res) {
    console.log(`[oauth] authorize: client=${client.client_id} redirect=${params.redirectUri}`);
    const code = randomUUID();
    this.store.setCode(code, { client, params, createdAt: Date.now() });

    const searchParams = new URLSearchParams({ code });
    if (params.state) searchParams.set("state", params.state);

    const targetUrl = new URL(params.redirectUri);
    targetUrl.search = searchParams.toString();
    res.redirect(targetUrl.toString());
  }

  async challengeForAuthorizationCode(_client, code) {
    const data = this.store.getCode(code);
    if (!data) throw new Error("Invalid authorization code");
    return data.params.codeChallenge;
  }

  async exchangeAuthorizationCode(client, code, _codeVerifier) {
    console.log(`[oauth] exchangeCode: client=${client.client_id} code=${code.slice(0, 8)}...`);
    const data = this.store.getCode(code);
    if (!data) throw new Error("Invalid authorization code");
    if (data.client.client_id !== client.client_id) throw new Error("Client mismatch");
    this.store.deleteCode(code);

    const accessToken = randomUUID();
    const refreshToken = randomUUID();
    const expiresIn = 86400;

    this.store.setToken(accessToken, {
      clientId: client.client_id,
      scopes: data.params.scopes || [],
      expiresAt: Date.now() + expiresIn * 1000,
      resource: data.params.resource,
    });
    this.store.setToken(refreshToken, {
      clientId: client.client_id,
      scopes: data.params.scopes || [],
      type: "refresh",
    });

    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: expiresIn,
      refresh_token: refreshToken,
      scope: (data.params.scopes || []).join(" "),
    };
  }

  async exchangeRefreshToken(client, refreshToken, scopes, _resource) {
    const data = this.store.getToken(refreshToken);
    if (!data || data.type !== "refresh") throw new Error("Invalid refresh token");
    if (data.clientId !== client.client_id) throw new Error("Client mismatch");
    this.store.deleteToken(refreshToken);

    const newAccessToken = randomUUID();
    const newRefreshToken = randomUUID();
    const expiresIn = 86400;

    this.store.setToken(newAccessToken, {
      clientId: client.client_id,
      scopes: scopes || data.scopes,
      expiresAt: Date.now() + expiresIn * 1000,
    });
    this.store.setToken(newRefreshToken, {
      clientId: client.client_id,
      scopes: scopes || data.scopes,
      type: "refresh",
    });

    return {
      access_token: newAccessToken,
      token_type: "bearer",
      expires_in: expiresIn,
      refresh_token: newRefreshToken,
      scope: (scopes || data.scopes).join(" "),
    };
  }

  async verifyAccessToken(token) {
    const data = this.store.getToken(token);
    if (!data || data.type === "refresh" || data.clientId !== FIXED_CLIENT_ID) throw new Error("Invalid token");
    if (data.expiresAt && data.expiresAt < Date.now()) {
      this.store.deleteToken(token);
      throw new Error("Token expired");
    }
    return {
      token,
      clientId: data.clientId,
      scopes: data.scopes,
      expiresAt: data.expiresAt ? Math.floor(data.expiresAt / 1000) : undefined,
      resource: data.resource,
    };
  }

  // RFC 7009: an unknown token, or one of another client, is still a 200.
  async revokeToken(client, request) {
    const data = this.store.getToken(request.token);
    if (data && data.clientId === client.client_id) this.store.deleteToken(request.token);
  }
}

// --- SSH helper ---

/**
 * Open a fresh SSH connection, run a single command, return its result.
 * A connection per call keeps the server stateless and avoids stale sockets;
 * the tool calls are infrequent enough that pooling adds no real benefit.
 */
// The tests run the remote side here, through a local shell.
let execForTests = null;
const setExecForTests = (fn) => { execForTests = fn; };

function sshExec(command, { timeoutMs = 20000 } = {}) {
  if (execForTests) return execForTests(command, { timeoutMs });
  return new Promise((resolve, reject) => {
    const conn = new SSHClient();
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn, arg) => { if (!settled) { settled = true; conn.end(); fn(arg); } };

    const timer = setTimeout(() => finish(reject, new Error(`SSH command timed out after ${timeoutMs}ms`)), timeoutMs);

    conn.on("ready", () => {
      conn.exec(command, (err, stream) => {
        if (err) { clearTimeout(timer); return finish(reject, err); }
        // Decoded as a stream: a UTF-8 character split across two chunks would
        // otherwise come out mangled, and the transcript line holding it be dropped.
        stream.setEncoding("utf8");
        stream.stderr.setEncoding("utf8");
        stream
          .on("close", (code) => { clearTimeout(timer); finish(resolve, { code, stdout, stderr }); })
          .on("data", (d) => { stdout += d; })
          .stderr.on("data", (d) => { stderr += d; });
      });
    });
    conn.on("error", (err) => { clearTimeout(timer); finish(reject, err); });
    conn.connect({
      host: SSH_HOST,
      port: SSH_PORT,
      username: SSH_USER,
      privateKey: sshPrivateKey,
      passphrase: SSH_PASSPHRASE,
      readyTimeout: 15000,
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Strip ANSI escape sequences (the remote-control TUI redraws are full of them). */
function stripAnsi(s) {
  // Escape sequences are made of control characters: matching them is the point.
  /* eslint-disable no-control-regex */
  return s
    .replace(/\][^]*(?:|\\)/g, "") // OSC (e.g. hyperlinks)
    .replace(/\[[0-9;?]*[ -/]*[@-~]/g, "") // CSI (cursor / colour codes)
    .replace(/\r/g, "\n"); // CR — TUI redraws overwrite lines in place
  /* eslint-enable no-control-regex */
}

/**
 * The canonical claude.ai/code session link. Matching it exactly matters when
 * reading a rendered pane: the TUI also shows docs and promo links, and the URL
 * can end up flush against box-drawing characters, both of which a generic
 * "everything up to whitespace" pattern would happily return.
 */
function extractSessionUrl(text) {
  const m = text.match(/https?:\/\/(?:claude\.ai|claude\.com)\/code\/[A-Za-z0-9_-]+/);
  return m ? m[0] : null;
}

/** Last `n` meaningful lines of a log, with consecutive duplicates collapsed. */
function logTail(log, n = 16) {
  const lines = [];
  for (const raw of stripAnsi(log).split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (!line) continue;
    if (line !== lines[lines.length - 1]) lines.push(line);
  }
  return lines.slice(-n).join("\n");
}

// --- Input validation (these values are interpolated into shell commands) ---

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,40}$/;
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,60}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function validateName(name) {
  if (!NAME_RE.test(name || "")) {
    throw new Error("Invalid name: 1-41 chars, [a-zA-Z0-9_-], must start alphanumeric");
  }
  return name;
}

function validateId(id) {
  if (!ID_RE.test(id || "")) throw new Error("Invalid session id");
  return id;
}

function validateRelPath(p) {
  if (!p || typeof p !== "string") throw new Error("path is required");
  if (p.startsWith("/")) throw new Error("path must be relative to PROJECTS_BASE_DIR");
  const segs = p.split("/").filter(Boolean);
  if (!segs.length) throw new Error("path is empty");
  for (const s of segs) {
    if (s === "." || s === ".." || !/^[a-zA-Z0-9._-]+$/.test(s)) {
      throw new Error(`Invalid path segment: "${s}"`);
    }
  }
  return segs.join("/");
}

const ok = (text) => ({ content: [{ type: "text", text }] });
const fail = (text) => ({ content: [{ type: "text", text }], isError: true });

// --- Remote state ---

/**
 * Per-session state lives on the dev server under ~/.claude-rc-mcp. A container
 * restart wipes /tmp, and with it everything needed to bring a session back -
 * its project, name, permission mode and conversation id - while the
 * conversations themselves live under ~/.claude and survive. Keeping the
 * pointer next to them is what makes `resume_session` possible.
 *
 * One directory, one file set per session, `<id>.<ext>`:
 *   meta     JSON: mode, dir, name, sessionId, bypass, createdAt
 *   url      the session URL, as start_session reported it
 *   log      startup log (the pipe is detached once the session is up)
 *   prompt   initial prompt · sys: appended system prompt · send: last prompt sent
 *   pending  the last send_prompt: remote time, transcript line, conversation id
 *   tr       cached transcript path
 *   debug    Claude Code's debug log (`--debug-file`), rewritten on every launch:
 *            the only record of whether claude.ai/code archived the session, and
 *            of whether the main conversation is running a turn
 *
 * Resolved to an absolute path once, so it can be interpolated anywhere,
 * including the command tmux runs, without quoting rules of its own.
 */
let stateDirCache = null;
async function stateDir() {
  if (stateDirCache) return stateDirCache;
  const r = await sshExec(`d="${REMOTE_STATE_DIR || "$HOME/.claude-rc-mcp"}"; mkdir -p "$d" && printf %s "$d"`);
  const dir = r.stdout.trim();
  if (!/^\/[a-zA-Z0-9._/-]+$/.test(dir)) {
    throw new Error(`unexpected state directory on the remote server: "${dir}"`);
  }
  return (stateDirCache = dir);
}

const CLAUDE_DIR = '"${CLAUDE_CONFIG_DIR:-$HOME/.claude}"';

/**
 * Claude Code writes one JSONL transcript per conversation under
 * <config dir>/projects/<slugified cwd>/<session uuid>.jsonl. Reading the
 * reply from there instead of scraping the pane is what makes `send_prompt`
 * reliable: the transcript is clean UTF-8 text, unwrapped, never truncated to
 * the terminal width, and every assistant entry carries an explicit
 * `stop_reason` — so the end of a turn is a fact, not a guess about whether
 * the pane has stopped changing. The slug is not reconstructed here (the
 * escaping rules are the CLI's business); the file is found by its name, the
 * conversation id, which `start_session` chooses itself with `--session-id`.
 */
const CLAUDE_PROJECTS_DIR = `${CLAUDE_DIR}/projects`;

const b64 = (text) => Buffer.from(text, "utf-8").toString("base64");
const fromB64 = (s) => (s && s !== "-" ? Buffer.from(s, "base64").toString("utf-8") : "");

/**
 * Every file of a session's record, as a glob: `<id>.*`, plus the debug logs a
 * Remote Control server writes for the sessions it spawns, `<id>-cse_….debug`.
 */
const recordFiles = (S, id) => `${S}/${id}.* ${S}/${id}-cse_*`;

/** Shell fragment that writes `text` to `path` without it ever meeting a shell parser. */
const remoteWrite = (path, text) => `printf %s '${b64(text)}' | base64 -d > ${path}`;

/**
 * Run a command made of labelled sections and split its output back up. The
 * labels carry a per-call nonce because several sections are arbitrary text:
 * a pane or a transcript that shows this very file would contain any fixed
 * marker, and cut the output in the wrong place.
 */
function sectionMarker() {
  const nonce = randomBytes(6).toString("hex");
  return { nonce, section: (name) => `echo '@@${name}:${nonce}@@'; ` };
}

function splitSections(text, nonce) {
  const out = {};
  let prev = null;
  for (const m of text.matchAll(new RegExp(`@@([A-Z]+):${nonce}@@\\n`, "g"))) {
    if (prev) out[prev.name] = text.slice(prev.end, m.index);
    prev = { name: m[1], end: m.index + m[0].length };
  }
  if (prev) out[prev.name] = text.slice(prev.end);
  return out;
}

async function sshSections(build, opts) {
  const { nonce, section } = sectionMarker();
  const r = await sshExec(build(section), opts);
  return { ...r, out: splitSections(r.stdout, nonce) };
}

function parseMeta(text) {
  try {
    const meta = JSON.parse((text || "").trim());
    return meta && typeof meta === "object" ? meta : null;
  } catch {
    return null; // missing, or a session that predates the metadata file
  }
}

// --- Live status ---

/**
 * Claude Code keeps a small status file per running process,
 * <config dir>/sessions/<pid>.json: whether it is busy, idle or waiting on a
 * dialog, which conversation it is in (a /clear switches to a new one), and
 * the Remote Control session it is bridged to. In conversational mode the
 * pane's process *is* claude, so the pane pid names the file.
 */
const liveSections = (id, section) =>
  `P=$(tmux display -p -t rc-${id} '#{pane_pid} #{session_created}' 2>/dev/null); ` +
  section("PROC") + `echo "$P"; ` +
  section("LIVE") + `[ -n "$P" ] && cat ${CLAUDE_DIR}/sessions/"\${P%% *}".json 2>/dev/null; echo; `;

/**
 * `status` is "busy", "idle", "shell" (idle, with a background shell still
 * running) or "waiting" (a question, approval prompt or dialog is open, named
 * by `waitingFor`). Pids repeat across container restarts, and a process that
 * is killed outright leaves its file behind, so one that predates the tmux
 * session belongs to an earlier process that happened to get the same pid,
 * and is ignored.
 */
function parseLive(proc, json) {
  const created = Number((proc || "").trim().split(" ")[1]);
  let s;
  try { s = JSON.parse((json || "").trim()); } catch { return null; }
  if (!s || !(s.startedAt >= created * 1000 - 2000)) return null;
  return {
    status: s.status,
    waitingFor: typeof s.waitingFor === "string" ? s.waitingFor : null,
    sessionId: UUID_RE.test(s.sessionId || "") ? s.sessionId : null,
    statusUpdatedAt: Number(s.statusUpdatedAt) || 0,
    url: /^session_[A-Za-z0-9]+$/.test(s.bridgeSessionId || "")
      ? `https://claude.ai/code/${s.bridgeSessionId}`
      : null,
  };
}

const isIdle = (live) => live?.status === "idle" || live?.status === "shell";

/**
 * Shell fragment, after liveSections (which sets $P), with what mainActivity
 * reads: the last turn line of the debug log, the last turn-opening and
 * turn-closing entries of the transcript (found by grep, so a long turn does
 * not hide them), and - only when the debug log has no turn line - the end of
 * the transcript. While the log says a turn is running, also the Yield calls
 * the main conversation may be waiting in (see yieldSection). The conversation
 * is the one the status file names, else the one in <id>.meta.
 */
const activitySections = (S, id, section) =>
  `SID=$( { [ -n "$P" ] && cat ${CLAUDE_DIR}/sessions/"\${P%% *}".json; cat ${S}/${id}.meta; } 2>/dev/null | ` +
  `grep -o '"sessionId": *"[0-9a-f-]\\{36\\}"' | head -n 1 | grep -o '[0-9a-f-]\\{36\\}'); ` +
  `TR=; if [ -n "$SID" ]; then ${transcriptLookup(S, id)} fi; ` +
  engineLines(S, id) +
  section("ENGINE") + `printf '%s\\n' "$E"; ` +
  section("STARTS") + `[ -n "$TR" ] && grep -a '"turnOrigin":"' "$TR" | tail -n 5; ` +
  section("DURATIONS") + `[ -n "$TR" ] && grep -a '"subtype":"turn_duration"' "$TR" | tail -n 5; ` +
  section("TAIL") + `[ -n "$TR" ] && [ -z "$E" ] && ` +
  `tail -n 200 "$TR" | grep -av '^{"type":"api-request' | tail -n 60; true; ` +
  yieldSection(S, id, section);

/**
 * Claude Code's Yield tool ("wait for your background work") keeps the turn
 * open, and the status busy, until a background agent or task reports - yet
 * the main conversation is free: a prompt that arrives ends the wait, and
 * normally the same turn answers it. The transcript is no signal of such a
 * wait: the main conversation's Yield call is often written there only
 * together with its result. The debug log is: every tool call is logged as
 * `[Stall] tool_dispatch_start tool=<name> toolUseId=<id>` and
 * `tool_dispatch_end` (outcome ok, aborted or error), from every agent of the
 * process alike, without saying which.
 *
 * So a Yield of the running turn, started and not ended, is a candidate once
 * YIELD_SETTLE_MS old. It belongs to another agent when its call is written
 * as an agent's: a sidechain entry of the main transcript, or a `tool_use` in
 * any other transcript written to since it started - sub-agents write their
 * calls as they make them, wherever they keep them (another conversation's
 * folder after a /clear, say), its own conversation's sub-agents looked at
 * first. Only the structural `"type":"tool_use","id":` form counts, so a
 * transcript that merely quotes the id does not. The owner is kept in
 * <id>.yield: another agent's at once, the main conversation's once the call
 * is YIELD_TRUST_MS old. For a candidate that is the main conversation's, the
 * end of the main transcript comes along, which waitingInYield checks it
 * against. Read only while the log says a turn is
 * running, and only with a transcript; each line is "<start time> <id>".
 */
const YIELD_RE = `^[0-9TZ:.-]+ \\[[A-Z]+\\] \\[Stall\\] tool_dispatch_(start|end) tool=Yield toolUseId=[A-Za-z0-9_]+( |$)`;
const YIELD_SETTLE_MS = 2000;
const YIELD_TRUST_MS = 30000;

/** Sets $G to the debug logs' turn and Yield lines, in one pass, and $E to the last turn line. */
const engineLines = (S, id) =>
  `G=$(grep -ahE '(${ENGINE_RE})|(${YIELD_RE})' ${engineLogs(S, id)} 2>/dev/null); ` +
  `E=$(printf '%s\\n' "$G" | grep -aE '${ENGINE_RE}' | tail -n 1); `;

const yieldSection = (S, id, section) =>
  `Y=; printf '%s\\n' "$E" | grep -qE '\\] turn [0-9]+ start( |$)' && [ -n "$TR" ] && Y=$(NOW=$(date -u +%s%3N); ` +
  `case "$NOW" in ''|*[!0-9]*) exit 0;; esac; ` +
  `printf '%s\\n' "$G" | grep -a 'tool_dispatch_' | ` +
  `awk -v t="\${E%% *}" '{ u = ""; for (i = 1; i <= NF; i++) if ($i ~ /^toolUseId=/) u = substr($i, 11); ` +
  `if ($4 == "tool_dispatch_start") s[u] = $1; else delete s[u] } END { for (u in s) if (s[u] >= t) print s[u], u }' | ` +
  `while read -r at yid; do A=$(date -u -d "$at" +%s%3N 2>/dev/null); case "$A" in ''|*[!0-9]*) continue;; esac; ` +
  `[ $((NOW - A)) -ge ${YIELD_SETTLE_MS} ] || continue; ` +
  `O=$(grep -s "^$yid " ${S}/${id}.yield | head -n 1 | cut -d' ' -f2); ` +
  `if [ -z "$O" ]; then U="\\"type\\":\\"tool_use\\",\\"id\\":\\"$yid\\""; O=main; ` +
  `grep -aF "$U" "$TR" 2>/dev/null | grep -q '"isSidechain":true' && O=other; ` +
  `[ "$O" = main ] && grep -rlF "$U" "\${TR%.jsonl}/subagents" 2>/dev/null | grep -q . && O=other; ` +
  `[ "$O" = main ] && find ${CLAUDE_PROJECTS_DIR} -name '*.jsonl' -newermt "@$((A / 1000 - 5))" ! -path "$TR" ` +
  `-exec grep -lF "$U" {} + 2>/dev/null | grep -q . && O=other; ` +
  // Another agent's is a fact for good; the main conversation's only once the call is old enough that any agent's transcript would show it.
  `{ [ "$O" = other ] || [ $((NOW - A)) -ge ${YIELD_TRUST_MS} ]; } && echo "$yid $O" >> ${S}/${id}.yield; fi; ` +
  `[ "$O" = main ] && echo "$at $yid"; done); ` +
  section("YIELD") + `[ -n "$Y" ] && printf '%s\\n' "$Y"; ` +
  section("YTAIL") + `[ -n "$Y" ] && tail -n 400 "$TR" | ` +
  `grep -av '^{"type":"\\(api-request\\|data-flow-records\\|queue-operation\\|progress\\)' | tail -n 150 | head -c ${MAX_READ_BYTES}; ` +
  `true; `;

/** The newest Yield yieldSection names as the main conversation's: { at, id }, or null. */
function parseYield(text) {
  const waits = (text || "").split("\n")
    .map((l) => l.trim().match(/^(\d{4}-\d\d-\d\dT[\d:.]+Z) ([A-Za-z0-9_]+)$/))
    .filter(Boolean)
    .map((m) => ({ at: m[1], id: m[2] }));
  return waits.sort((a, b) => (a.at < b.at ? 1 : -1))[0] || null;
}

/**
 * Whether the end of the main transcript (`entries`) leaves standing that the
 * main conversation waits in `yielding`: since the turn started, nothing was
 * written after the call began, and every tool call left without a result is
 * a Yield - a foreground tool still running means the conversation is busy,
 * whatever agent the Yield is really from. A second net behind the owner
 * lookup: the CLI does not always write a call before it ends.
 */
function waitingInYield(yielding, engine, entries = []) {
  if (!yielding || !engine?.running || yielding.at < engine.at) return false;
  const mine = entries.filter((e) => e && !e.isSidechain && (e.type === "user" || e.type === "assistant") && e.timestamp >= engine.at);
  if (mine.some((e) => e.timestamp > yielding.at)) return false;
  const blocks = (e) => (Array.isArray(e.message?.content) ? e.message.content : []);
  const answered = new Set(mine.flatMap((e) => blocks(e).filter((b) => b.type === "tool_result").map((b) => b.tool_use_id)));
  return mine.every((e) => blocks(e).every((b) => b.type !== "tool_use" || answered.has(b.id) || b.name === "Yield"));
}

const activityOf = (live, out) =>
  mainActivity({
    live,
    engine: parseEngine(out.ENGINE),
    starts: parseJsonl(out.STARTS || ""),
    durations: parseJsonl(out.DURATIONS || ""),
    tail: parseJsonl(out.TAIL || ""),
    yielding: parseYield(out.YIELD),
    yieldTail: parseJsonl(out.YTAIL || ""),
  });

/**
 * The conversation a session that is no longer running was last in, by Claude
 * Code's own account: the status file of the newest process that ran in its
 * tmux session. The file survives a container restart - what a resume is
 * mostly for - and unlike <id>.meta it followed any /clear typed at
 * claude.ai/code while nothing here was watching.
 */
async function lastConversation(id) {
  const r = await sshExec(
    `grep -l '"tmux": *"rc-${id}:' ${CLAUDE_DIR}/sessions/*.json 2>/dev/null | ` +
    `while read -r f; do base64 < "$f" | tr -d '\\n'; echo; done`
  );
  let newest = null;
  for (const line of r.stdout.split("\n")) {
    try {
      const s = JSON.parse(fromB64(line.trim()));
      if (UUID_RE.test(s.sessionId || "") && !(newest?.startedAt >= s.startedAt)) newest = s;
    } catch { /* not a status file */ }
  }
  return newest?.sessionId || null;
}

/**
 * Press Esc until the main conversation stops running a turn or showing a
 * dialog - what the stop button does to the turn. Background agents are left
 * alone: an Esc does not touch them. The status file stays `busy` while they
 * run, so mainActivity is what says whether the main conversation still is.
 * One press is given time to land before another: on an idle prompt a second
 * Esc opens the rewind menu, so it only goes out if the first plainly did not
 * take (a dialog on top of a running turn closes one layer per press).
 *
 * A turn that takes a prompt in and answers it - one a notification opened,
 * or one waiting in a Yield call (for a prompt, not a `slash` command) - only
 * counts with `takers`: before a send,
 * one that opens as the interrupted turn ends is left to take the prompt,
 * which is what send_prompt does with such a turn anyway.
 *
 * An Esc that catches a turn before its first output hands the prompt back to
 * the input box, where the next paste would be appended to it, so that prompt
 * is erased afterwards (clearRestoredDraft).
 */
const takesPrompt = (activity, { slash = false } = {}) =>
  activity?.state === "turn" && Boolean(activity.notification || (activity.yielding && !slash));
const stillRunning = (state, { takers = true, slash = false } = {}) =>
  state.activity?.state === "waiting" ||
  (state.activity?.state === "turn" && (takers || !takesPrompt(state.activity, { slash })));

async function interruptTurn(S, id, state, { takers = true, slash = false } = {}) {
  const deadline = Date.now() + 15000;
  let pressedAt = 0;
  while (stillRunning(state, { takers, slash })) {
    if (Date.now() >= deadline) return { done: false, state };
    // A turn the debug log does not show may be over already (one an Esc cut
    // short reads as running then): one press, and no second one, which on an
    // idle prompt would open the rewind menu. A prompt pasted into a turn
    // that is still running is folded into it, and its answer still found.
    if (pressedAt && state.activity?.inferred && Date.now() - pressedAt >= 2000) break;
    if (Date.now() - pressedAt >= 4000) {
      await sshExec(`tmux send-keys -t rc-${id} Escape`);
      pressedAt = Date.now();
    }
    await sleep(700);
    state = await readState(S, id);
  }
  if (pressedAt) await clearRestoredDraft(S, id);
  return { done: true, state, assumed: stillRunning(state, { takers, slash }) };
}

/**
 * The prompt an Esc handed back to the input box: that of the last turn, when
 * a prompt opened it and it got no reply at all - no assistant entry, no
 * "[Request interrupted by user]". Null when nothing was handed back.
 */
function restoredDraft(entries) {
  const last = splitTurns(mainChain(entries)).findLast((t) => isInput(t[0]));
  if (!last || last.some((e) => e.type === "assistant") || outcomeOf(last)) return null;
  // The turn may hold a notification that arrived with the prompt.
  const prompt = last.findLast((e) => isInput(e) && isHuman(e));
  return prompt ? textOf(prompt) : null;
}

/**
 * How many ctrl+u / backspace pairs erase a draft of this length from Claude
 * Code's input box, from its end: ctrl+u empties the current screen line,
 * backspace joins it to the one above. The count assumes screen lines of 40
 * characters or more, and errs on the side of too many - on an empty box both
 * keys do nothing. (Its `chat:clearInput`, ctrl+l, only clears the screen, and
 * `chat:stash`, ctrl+s, would put the draft back after the next prompt.) They
 * go out with `send-keys -N`: one send-keys command takes some 1,500 keys at
 * most.
 */
function clearDraftPairs(text) {
  return Math.min(5000, (text.match(/\n/g) || []).length + Math.ceil(text.length / 40) + 5);
}

async function clearRestoredDraft(S, id) {
  const { out } = await sshSections((section) =>
    `P=$(tmux display -p -t rc-${id} '#{pane_pid}' 2>/dev/null); ` + activitySections(S, id, section) +
    section("LAST") + `[ -n "$TR" ] && tail -n 60 "$TR" | grep -av '^{"type":"api-request'; true`
  );
  const draft = restoredDraft(parseJsonl(out.LAST || ""));
  if (!draft) return null;
  const r = await sshExec(`tmux send-keys -t rc-${id} -N ${clearDraftPairs(draft)} C-u BSpace`);
  if (r.code !== 0) throw new Error(`could not erase the prompt the Esc handed back to the input box: ${r.stderr.trim()}`);
  return draft;
}

/**
 * The background shells a session is running, by its process tree: each Bash
 * tool call is a `bash -c` child of the claude process that sources a shell
 * snapshot and `eval`s the command, quoted. Background agents run inside that
 * process, so their shells are its children too, and only its children are
 * listed. A wrapper of another shape (a sandboxed shell, a newer CLI) lists
 * no shell at all, which the reply then says.
 */
// A quote inside the command comes out as '"'"' (or '\''), and the `< /dev/null` is not always there.
const SHELL_EVAL_RE = /\/shell-snapshots\/snapshot-[^\s]*[\s\S]*?&& eval '((?:[^']|'"'"'|'\\'')*)'(?: < \/dev\/null)?/;
const unquoteEval = (s) => s.replace(/'"'"'|'\\''/g, "'");

function parseShells(panePid, psText) {
  const procs = [];
  for (const line of (psText || "").split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] });
  }
  const tree = new Set([Number(panePid)]);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of procs) if (tree.has(p.ppid) && !tree.has(p.pid)) { tree.add(p.pid); grew = true; }
  }
  const isShell = (p) => SHELL_EVAL_RE.test(p.args);
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  return procs
    .filter((p) => p.pid !== Number(panePid) && tree.has(p.pid) && isShell(p))
    // A shell started from inside another one is part of that one's command.
    .filter((p) => !(byPid.has(p.ppid) && isShell(byPid.get(p.ppid))))
    .map((p) => ({ pid: p.pid, command: unquoteEval(p.args.match(SHELL_EVAL_RE)[1]) }));
}

async function backgroundShells(id) {
  const { out } = await sshSections((section) =>
    `P=$(tmux display -p -t rc-${id} '#{pane_pid}' 2>/dev/null); ` +
    section("PID") + `echo "$P"; ` +
    section("PS") + `[ -n "$P" ] && ps -ww -o pid=,ppid=,args= --ppid "$P" 2>/dev/null; true`
  );
  const pid = (out.PID || "").trim();
  return /^\d+$/.test(pid) ? parseShells(pid, out.PS) : [];
}

const shellList = (shells) =>
  shells.map((s) => `\`${s.command.length > 80 ? `${s.command.slice(0, 77)}...` : s.command}\``).join(", ");

/**
 * Stop a session's background agents the way its own shortcut does: ctrl+x
 * ctrl+k, twice within 3 seconds. That stops the agents (local and remote
 * agents, teammates, workflows) and the shells they started, and leaves the
 * main conversation's background shells running. Claude Code also empties the
 * queue of pending prompts, turns off Artifact comment auto-replies for the
 * rest of the session, and reports the stop as a notification, which opens a
 * turn of its own: each such turn is given NOTIFY_GRACE_MS to end before an
 * Esc. A turn someone else's prompt opens meanwhile is left alone, and the
 * stop reported as unconfirmed. Done when the main conversation is idle on
 * two reads in a row - a notification turn could open in between - or after
 * STOP_WAIT_MS. The shells that ended are those running before the stop and
 * gone after it: normally the agents' own.
 */
const NOTIFY_GRACE_MS = 15000;
const STOP_WAIT_MS = 45000;
const KILL_AGENTS = (id) => `tmux send-keys -t rc-${id} C-x C-k && sleep 0.6 && tmux send-keys -t rc-${id} C-x C-k`;

async function stopBackgroundAgents(S, id, state) {
  const before = await backgroundShells(id);
  await sshExec(KILL_AGENTS(id));
  const started = Date.now();
  let retried = false;
  let idleReads = 0;
  // Notification turns seen, by their turn number in the debug log: when each
  // was first seen, and whether it needed an Esc.
  const turns = new Map();
  let prompted = false;
  let gone = false;
  let promptTurn = null;
  while (Date.now() - started < STOP_WAIT_MS) {
    await sleep(1000);
    state = await readState(S, id);
    const a = state.activity;
    if (!state.alive || !a) {
      gone = true;
      break;
    }
    if (a.state === "idle") {
      if (++idleReads >= 2) break;
      continue;
    }
    idleReads = 0;
    if (a.state === "background") {
      // The first press shows a "press again" hint for 3s; if the pair missed it, once more.
      if (!retried && Date.now() - started > 6000) {
        await sshExec(KILL_AGENTS(id));
        retried = true;
      }
      continue;
    }
    const key = state.engine?.turn ?? "?";
    // A prompt someone sent meanwhile is theirs to stop, so its turn is left
    // be, and the stop is reported as unconfirmed. Read twice on the same
    // turn: the entry that opened a notification turn can land a moment
    // after the log line, and until then the turn reads as a prompt's.
    if (a.state === "turn" && !a.notification && !a.inferred) {
      if (promptTurn === key) {
        prompted = true;
        break;
      }
      promptTurn = key;
      continue;
    }
    promptTurn = null;
    if (!turns.has(key)) turns.set(key, { since: Date.now(), escaped: false });
    const t = turns.get(key);
    if (!t.escaped && Date.now() - t.since >= NOTIFY_GRACE_MS) {
      const r = await interruptTurn(S, id, state);
      state = r.state;
      t.escaped = true;
    }
  }
  const after = await backgroundShells(id);
  const alive = new Set(after.map((s) => s.pid));
  return {
    stopped: !gone && state.activity?.state === "idle",
    prompted,
    gone,
    state,
    notificationTurns: turns.size,
    escaped: [...turns.values()].some((t) => t.escaped),
    survived: after,
    ended: before.filter((s) => !alive.has(s.pid)),
  };
}

// --- Session lifecycle ---

/**
 * Poll a session until its URL appears, the tmux session dies (claude
 * exited / errored), or the timeout elapses.
 *
 * The status file is the first source: it names the Remote Control session
 * outright. The fallback is the pane: the TUI draws the URL in chunks
 * separated by cursor-positioning escapes, so stripping the escapes out of the
 * raw log yields a mangled URL, while tmux - being the terminal emulator -
 * renders it correctly. A `resumed` session gets no fallback at all - it
 * redraws its own history, and any session link in there would read as its
 * URL. The logfile is read regardless: it is what the caller reports as the
 * startup tail, and all that survives a session that dies before it is ever
 * ready.
 *
 * A session that stops on a startup dialog never gets a URL, so waiting it
 * out would only end in "still initialising": it is reported as `dialog`
 * straight away. The folder trust dialog is answered instead, once, when the
 * caller passes `trustFolder` (see acceptTrustDialog).
 */
async function pollSession(S, id, { timeoutMs = 35000, resumed = false, trustFolder = false } = {}) {
  const deadline = Date.now() + timeoutMs;
  let log = "";
  let trustAnswered = false;
  while (Date.now() < deadline) {
    await sleep(2000);
    const { out } = await sshSections((section) =>
      section("ALIVE") + `tmux has-session -t rc-${id} 2>/dev/null && echo yes; ` +
      liveSections(id, section) +
      section("PANE") + `tmux capture-pane -p -S -200 -t rc-${id} 2>/dev/null; ` +
      section("LOG") + `cat ${S}/${id}.log 2>/dev/null; true`
    );
    const alive = (out.ALIVE || "").includes("yes");
    const live = parseLive(out.PROC, out.LIVE);
    log = stripAnsi(out.LOG || "").trim();
    const url = live?.url ||
      (resumed ? null : extractSessionUrl(out.PANE || ""));
    if (url) return { state: "ready", alive, url, log, live };
    if (!alive) return { state: "exited", alive: false, url: null, log };
    const pane = stripAnsi(out.PANE || "");
    const dialog = live ? null : startupDialog(pane);
    if (dialog === "trust" && trustFolder && !trustAnswered) {
      trustAnswered = true;
      if (await acceptTrustDialog(id)) continue;
    }
    if (dialog) return { state: "dialog", dialog, alive: true, url: null, log, pane };
  }
  return { state: "starting", alive: true, url: null, log };
}

/**
 * Launch `claude --rc` for a conversational session - a new conversation with
 * the id recorded in `meta`, or, with `resume`, that same conversation again -
 * and wait for it to come up.
 *
 * The prompt and the appended system prompt never touch a shell parser: they
 * are base64'd here, decoded into files on the server, and read back with
 * "$(cat …)". An interactive session also needs a real TTY - piping stdout
 * into `tee` makes Claude Code fall back to --print and refuse to start - so
 * the log is captured with `tmux pipe-pane` off the pane's own TTY. That pipe
 * is detached again once the session is up: it mirrors every TUI redraw, and
 * left on it would grow without bound.
 *
 * The system prompt goes on every launch, resumes included. Claude Code
 * records a conversation's system prompt on its first request and replays
 * that record until the conversation is compacted; from then on it renders
 * the prompt afresh from what the running process was given.
 *
 * So does `--debug-file`: the debug log is the one place where the Remote
 * Control bridge says whether claude.ai/code archived the session when the
 * process ended (see archiveOutcome). It is started afresh on each launch.
 *
 * A folder Claude Code does not trust would stop the session on the trust
 * dialog before it ever reaches claude.ai/code, so that is checked first and
 * nothing is launched (`state: "untrusted"`) - unless `trustFolder` says the
 * user explicitly trusts it, and the dialog is to be answered.
 */
async function launchConversation(S, id, meta, { task = "", resume = false, trustFolder = false } = {}) {
  const dir = metaDir(meta);
  const name = metaName(meta);
  const sid = metaSessionId(meta);
  if (!sid) return { error: "the session has no recorded conversation id" };
  const file = (ext) => `${S}/${id}.${ext}`;
  if (!trustFolder && (await folderTrust(dir)) === "untrusted") return { state: "untrusted", dir };

  // Launching brings the session back to claude.ai/code, archived or not.
  const record = { ...meta };
  delete record.archivedAt;
  delete record.archiveFailed;
  const setup = [
    remoteWrite(file("meta"), JSON.stringify(record)),
    remoteWrite(file("sys"), SESSION_SYSTEM_PROMPT),
    `: > ${file("log")}`,
    `rm -f ${file("debug")} ${file("debug")}.1 ${file("yield")}`,
  ];
  let args = `${resume ? " --resume" : " --session-id"} ${sid} --append-system-prompt "$(cat ${file("sys")})"`;
  if (task) {
    setup.push(remoteWrite(file("prompt"), task));
    args += ` "$(cat ${file("prompt")})"`;
  }
  const bypassFlag = meta.bypass ? " --dangerously-skip-permissions" : "";
  const inner = `${CLAUDE_BIN}${bypassFlag} --debug-file ${file("debug")} --rc ${name}${args}`;

  const r = await sshExec(
    `[ -d "${dir}" ] || { echo __NO_DIR__; exit 9; }; ` +
    `command -v tmux >/dev/null 2>&1 || { echo __NO_TMUX__; exit 8; }; ` +
    `tmux has-session -t rc-${id} 2>/dev/null && { echo __EXISTS__; exit 7; }; ` +
    `{ ${setup.join(" && ")}; } || { echo __NO_STATE__; exit 6; }; ` +
    `tmux new-session -d -s rc-${id} -c "${dir}" '${inner}' && ` +
    `tmux pipe-pane -o -t rc-${id} "cat >> ${file("log")}" && echo __STARTED__`
  );
  if (r.stdout.includes("__NO_DIR__")) return { error: `project directory not found: ${dir}` };
  if (r.stdout.includes("__NO_TMUX__")) return { error: "tmux is not installed on the remote server" };
  if (r.stdout.includes("__EXISTS__")) return { error: `a tmux session rc-${id} is already running` };
  if (r.stdout.includes("__NO_STATE__")) return { error: `could not write the session files under ${S}` };
  if (!r.stdout.includes("__STARTED__")) {
    return { error: `failed to start tmux session (exit ${r.code}).\n${r.stdout}\n${r.stderr}`.trim() };
  }

  // With a prompt the session is busy working while Remote Control is still
  // connecting, so the URL takes noticeably longer to show up.
  const result = await pollSession(S, id, { timeoutMs: task ? 50000 : 35000, resumed: resume, trustFolder });
  if (result.state !== "exited") {
    // The startup log has served its purpose. Record the URL in its own file:
    // by the time `list_sessions` runs it has usually scrolled out of the pane.
    const post = [`tmux pipe-pane -t rc-${id} 2>/dev/null`];
    if (result.url) post.push(remoteWrite(file("url"), result.url));
    await sshExec(`${post.join("; ")}; true`);
  }
  return result;
}

// --- Talking to a live session ---

/**
 * Shell fragment that leaves the transcript of conversation `$SID` in `$TR`,
 * cached per session in <id>.tr. The cache is only trusted while it still
 * names that conversation: a /clear moves the session on to a new one.
 */
function transcriptLookup(S, id) {
  return (
    `TR=$(cat ${S}/${id}.tr 2>/dev/null); ` +
    `case "$TR" in */"$SID".jsonl) [ -f "$TR" ] || TR= ;; *) TR= ;; esac; ` +
    `if [ -z "$TR" ]; then ` +
    `TR=$(find ${CLAUDE_PROJECTS_DIR} -maxdepth 2 -name "$SID.jsonl" 2>/dev/null | head -n 1); ` +
    `[ -n "$TR" ] && printf %s "$TR" > ${S}/${id}.tr; fi; `
  );
}

/**
 * The tool-approval box - the fallback for when the status file cannot be
 * read, which otherwise reports it as "waiting". Deliberately strict - it
 * wants the question *and* the numbered list right after it - because a loose
 * "1. Yes" would also match a diff or a file listing that happens to be on
 * screen. The box-drawing characters are part of the line: `capture-pane`
 * renders the frame, so the options come through as "│ ❯ 1. Yes".
 */
const PERMISSION_RE = /(?:Do you want|Would you like)[\s\S]{0,400}?(?:^|\n)[\s│┃|]*(?:[❯>]\s*)?1\.\s/;

/**
 * Dialogs Claude Code opens before a session starts - the folder trust dialog
 * above all - come before its status file and before Remote Control connects:
 * the session is in no conversation yet, and nowhere to be seen at
 * claude.ai/code. The pane is all there is to go by, so these are only looked
 * for on a session without a status file, and only at the bottom of the pane,
 * where the dialog sits. Matching whole lines keeps a prompt or a transcript
 * that merely quotes them from counting: the trust dialog by its two options,
 * any other dialog by the key hints printed under its selector.
 */
const TRUST_DIALOG_RE = /^[\s│┃|]*(?:[❯>]\s*)?Yes, I trust this folder\s*$[\s\S]*Enter to confirm/m;
const TRUST_YES_SELECTED_RE = /^[\s│┃|]*[❯>]\s*Yes, I trust this folder\s*$/m;
const STARTUP_DIALOG_RE = /^[\s│┃|]*Enter to confirm · Esc to cancel\s*$/m;

/** "trust", "other" or null: the startup dialog a session without a status file is stuck on. */
function startupDialog(pane) {
  const bottom = paneTail(pane || "", 30);
  if (TRUST_DIALOG_RE.test(bottom)) return "trust";
  if (STARTUP_DIALOG_RE.test(bottom)) return "other";
  return null;
}

/**
 * Why a session stuck on a startup dialog cannot be helped from here. Neither
 * key this server could press is safe on the trust dialog: it opens on "No,
 * exit", so an Enter - the one `send_prompt` sends - would end the session,
 * and Esc cancels it, which exits as well.
 */
function dialogMessage(id, dialog, { pane = "" } = {}) {
  if (dialog === "trust") {
    return (
      `Session "${id}" is stuck on Claude Code's folder trust dialog ("Is this a project you created or one ` +
      `you trust?"): it has not started, and it is not connected to claude.ai/code. Nothing sent from here ` +
      `answers it safely - an Enter picks "No, exit" and Esc exits too - so send_prompt and interrupt_session ` +
      `leave it alone. ${TRUST_IMPLICATIONS} Only if the user explicitly says they trust this folder: end this ` +
      `session with stop_session and start a new one with \`trust_folder: true\`. Otherwise end it with stop_session.` +
      (pane ? `\n\nPane:\n${paneTail(pane, 12)}` : "")
    );
  }
  return (
    `Session "${id}" is stuck on a dialog Claude Code opened before starting, so it is not connected to ` +
    `claude.ai/code and cannot be answered from there or from here. It has to be answered in the terminal on ` +
    `the server (tmux session rc-${id}), or the session ended with stop_session.` +
    (pane ? `\n\nPane:\n${paneTail(pane, 12)}` : "")
  );
}

/** Why a session was not launched in a folder Claude Code does not trust. */
function untrustedMessage(id, dir, { resuming = false } = {}) {
  return (
    `${resuming ? `Session "${id}" was not resumed` : "No session was started"}: Claude Code does not trust ` +
    `${dir}, so the session would stop on the folder trust dialog before ever reaching claude.ai/code. ` +
    `${TRUST_IMPLICATIONS} Ask the user; only if they explicitly say they trust this folder, ` +
    (resuming ? "trust it in a new session with start_session and `trust_folder: true`, then resume this one."
      : "call start_session again with `trust_folder: true`.")
  );
}

const TRUST_IMPLICATIONS =
  "Trusting a folder lets the project's own configuration run without review - its hooks, its .mcp.json " +
  "servers, its settings - from then on, in every Claude Code session on the server, and inside a git " +
  "repository a trusted parent folder does not count.";

/**
 * The folder that makes Claude Code trust `real` without asking, or null - by
 * its own rule: a folder counts when it or a folder above it was accepted in
 * the trust dialog (`hasTrustDialogAccepted` in the global config), but inside
 * a git repository the search stops at the repository root, so the trust given
 * to a parent folder does not reach the repositories under it.
 */
function trustedBy(projects, real, gitRoot) {
  const root = gitRoot || null;
  let dir = real;
  for (;;) {
    if (root && !(dir === root || dir.startsWith(root.endsWith("/") ? root : `${root}/`))) return null;
    if (projects?.[dir]?.hasTrustDialogAccepted) return dir;
    if (dir === root) return null;
    const up = dir.replace(/\/[^/]*$/, "") || "/";
    if (up === dir) return null;
    dir = up;
  }
}

/**
 * "trusted", "untrusted", or "unknown" when the lookup itself fell short -
 * which is left for the launch to show, since the dialog is detected anyway.
 * CLAUDE_CODE_SANDBOXED makes Claude Code trust everything; tmux hands its
 * sessions the tmux server's environment, so that is checked as well.
 */
async function folderTrust(dir) {
  const { out } = await sshSections((section) =>
    section("REAL") + `cd "${dir}" 2>/dev/null && pwd -P; ` +
    section("GIT") + `git -C "${dir}" rev-parse --show-toplevel 2>/dev/null; ` +
    section("SANDBOX") + `printf '%s\\n' "$CLAUDE_CODE_SANDBOXED"; tmux show-environment -g CLAUDE_CODE_SANDBOXED 2>/dev/null; ` +
    section("CONFIG") + `cat "\${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json" 2>/dev/null; true`,
    { timeoutMs: 30000 }
  );
  const [shellValue, ...tmuxLines] = (out.SANDBOX || "").split("\n");
  if (shellValue.trim() || tmuxLines.some((l) => /^CLAUDE_CODE_SANDBOXED=./.test(l))) return "trusted";
  const real = (out.REAL || "").trim();
  if (!real.startsWith("/")) return "unknown";
  let config;
  try { config = JSON.parse(out.CONFIG || ""); } catch { return "unknown"; }
  return trustedBy(config?.projects, real, (out.GIT || "").trim()) ? "trusted" : "untrusted";
}

/**
 * Answer the folder trust dialog with "Yes, I trust this folder" - only ever
 * on an explicit `trust_folder`. The dialog opens on "No, exit" and ignores
 * keys for a moment after it appears, so the selection is moved, read back off
 * the pane, and confirmed only once it sits on the yes: an Enter anywhere else
 * would end the session. Claude Code then records the trust itself, exactly as
 * if it had been answered in the terminal.
 */
async function acceptTrustDialog(id) {
  await sleep(1000);
  for (let i = 0; i < 4; i++) {
    const pane = stripAnsi((await sshExec(`tmux capture-pane -p -t rc-${id} 2>/dev/null; true`)).stdout);
    if (startupDialog(pane) !== "trust") return false;
    if (TRUST_YES_SELECTED_RE.test(paneTail(pane, 30))) {
      await sshExec(`tmux send-keys -t rc-${id} Enter`);
      return true;
    }
    await sshExec(`tmux send-keys -t rc-${id} Down`);
    await sleep(700);
  }
  return false;
}

const MAX_REPLY_CHARS = 24000;

/** How far back `get_reply` looks when it has no cursor of its own. */
const INITIAL_TAIL_LINES = 200;

/**
 * The most one poll reads. `get_reply` starts at the line where the last
 * `send_prompt` pasted its prompt, which can be hours of transcript back - a
 * busy one grows by megabytes an hour - and the server runs in a small pod.
 * Past either cap the read goes on in pages from where it stopped, with no
 * pause between them, so the prompt's turn is always read from its start; it
 * stops as soon as that turn's ending is in.
 */
const MAX_READ_LINES = 3000;
const MAX_READ_BYTES = 8 * 1024 * 1024;
const READ_BUDGET_MS = 120000;

/** Parse JSONL, ignoring anything that is not a complete object. */
function parseJsonl(text) {
  const entries = [];
  for (const line of text.split("\n")) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    try { entries.push(JSON.parse(s)); } catch { /* partial line */ }
  }
  return entries;
}

const isToolResult = (e) =>
  Array.isArray(e.message?.content) && e.message.content.some((c) => c.type === "tool_result");

/** The plain text of an entry: its string content, or its text blocks joined. */
function textOf(e) {
  const c = e.message?.content ?? e.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.filter((b) => b.type === "text").map((b) => b.text).join("\n");
}

/**
 * The entries a turn is made of. Left out: sidechains (sub-agents finish
 * mid-turn and would read as the answer); meta user entries (command caveats,
 * injected skill bodies, the "Continue from where you left off." a resume
 * adds) and the compaction summary, none of which the user typed; and the
 * synthetic "No response requested." that follows a resume - while synthetic
 * API errors stay, since they are how a turn that failed ends. Local commands
 * that open a dialog (/model, /cost…) are logged as `system` entries rather
 * than `user` ones, and are kept for the same reason.
 */
function mainChain(entries) {
  return entries.filter((e) => {
    if (!e || e.isSidechain) return false;
    // A message from another agent (`turnOrigin: "peer"`) is logged as meta, and it opens a turn.
    if (e.type === "user") return (!e.isMeta || opensAsOther(e)) && !e.isCompactSummary;
    if (e.type === "assistant") return e.message?.model !== "<synthetic>" || e.isApiErrorMessage === true;
    if (e.type === "attachment") return isQueuedPrompt(e);
    return e.type === "system" && e.subtype === "local_command";
  });
}

/**
 * A prompt that reached the session while a turn was running. Claude Code
 * folds it into that turn as a `queued_command` attachment, and the turn's
 * answer is the answer to it: this is what happens to a prompt pasted just as
 * a background agent's notification opens a turn. Notifications queued the
 * same way are not prompts.
 */
const isQueuedPrompt = (e) =>
  e.type === "attachment" && e.attachment?.type === "queued_command" &&
  (e.attachment.commandMode ?? "prompt") === "prompt" &&
  !["task-notification", "peer"].includes(e.attachment.origin?.kind);

/**
 * Who opened a turn. Claude Code tags the entry with `origin.kind`: "human" for
 * a prompt (typed, pasted, or sent from claude.ai/code), "task-notification"
 * for the message it injects when a background agent or shell finishes, and
 * "peer" for a message another agent sent; the last two open turns of their
 * own. `turnOrigin` says the same ("human", "sdk" for `claude -p`,
 * "task_notification", "peer"). An untagged entry (older CLIs) counts as human.
 */
const NOTIFICATION_RE = /^\s*<task-notification>/;
const opensAsOther = (e) => ["task_notification", "peer"].includes(e.turnOrigin);
// Only the kinds known to come from elsewhere count as such: an unknown tag
// from a newer CLI is taken for a prompt, as every input was before.
const isHuman = (e) =>
  !["task-notification", "peer"].includes(e.origin?.kind) && !opensAsOther(e) && !NOTIFICATION_RE.test(textOf(e));

const COMMAND_OUTPUT_RE = /<(local-command|bash)-(stdout|stderr)>([\s\S]*?)<\/\1-\2>/g;
const COMMAND_OUTPUT_START_RE = /^\s*<(local-command|bash)-(stdout|stderr)>/;

/**
 * Something that starts a turn: a prompt, or a slash command. The output of a
 * command is logged as a user entry of its own, and is what ends that turn.
 */
const INTERRUPTED_RE = /^\s*\[Request interrupted by user/;
const isInput = (e) =>
  e.type === "user"
    ? !isToolResult(e) && !COMMAND_OUTPUT_START_RE.test(textOf(e)) && !INTERRUPTED_RE.test(textOf(e))
    : e.type === "system" && textOf(e).includes("<command-name>");

/** Where the reply to a prompt is anchored: a turn a human opened, or a prompt folded into a running turn. */
const isPromptInput = (e) => (isInput(e) && isHuman(e)) || isQueuedPrompt(e);

/**
 * Whether chain[k] opens a turn. Inputs that arrive together - a prompt and a
 * notification queued while the last turn ran, or the two notices a stop of
 * background agents sends - are written milliseconds apart and open one turn
 * between them. A prompt right after another one with no reply in between is
 * a turn of its own: the earlier one was cut short (an Esc before any output
 * leaves nothing behind it).
 */
const BATCH_MS = 500;
const opensTurn = (chain, k) =>
  isInput(chain[k]) &&
  !(k > 0 && isInput(chain[k - 1]) && Date.parse(chain[k].timestamp) - Date.parse(chain[k - 1].timestamp) <= BATCH_MS);

/** The main-chain entries split into turns, each from the input that opened it. */
function splitTurns(chain, from = 0) {
  const turns = [];
  for (let i = from; i < chain.length;) {
    let j = chain.findIndex((e, k) => k > i && opensTurn(chain, k));
    if (j === -1) j = chain.length;
    turns.push(chain.slice(i, j));
    i = j;
  }
  return turns;
}

/**
 * How the turn ended, judged by its last entry - or null while it is running.
 *
 * An assistant message ends it when it neither carries a tool_use block nor
 * stopped *for* one. Both checks are needed: thinking, text and tool_use
 * arrive as separate entries, so a text-only entry can still be the prelude to
 * a tool call - `stop_reason` is what tells them apart.
 *
 * A local command (/compact, /clear, /model…) gets no assistant message at
 * all: it ends on its own output, `<local-command-stdout>`. Waiting for an
 * answer there is what made /compact look like it never finished. An Esc
 * ends it on "[Request interrupted by user]".
 */
function outcomeOf(turn) {
  const last = turn[turn.length - 1];
  if (!last) return null;
  const text = textOf(last);
  if (last.type === "assistant") {
    if (last.isApiErrorMessage) return { state: "error", text: text.trim() };
    if (last.message?.stop_reason === "tool_use") return null;
    const content = last.message?.content;
    if (!Array.isArray(content) || content.some((c) => c.type === "tool_use")) return null;
    return text.trim() ? { state: "done", reply: text.trim() } : null;
  }
  const outputs = [...text.matchAll(COMMAND_OUTPUT_RE)];
  if (outputs.length) {
    const input = textOf(turn[0]);
    const slash = input.match(/<command-name>([^<]*)<\/command-name>/);
    const bang = input.match(/<bash-input>([\s\S]*?)<\/bash-input>/);
    const command = slash ? slash[1] : bang ? `!${bang[1]}` : null;
    return { state: "command", command, output: stripAnsi(outputs.map((m) => m[3]).join("\n")).trim() };
  }
  if (last.type === "user" && INTERRUPTED_RE.test(text)) return { state: "interrupted" };
  return null;
}

/**
 * The turn that started after `sinceIso` (or the latest one in view), and how
 * it ended - `outcome` is null while it is still running.
 *
 * The turn is anchored on the prompt, not on the clock: a turn that was
 * already running when ours was pasted also finishes after `sinceIso`, and its
 * answer is not the one that was asked for. A prompt only becomes an entry
 * once the session picks it up, so "no input after the mark" means "not
 * started yet", not "nothing to report".
 *
 * The anchor is the first prompt after the mark - ours - and only a prompt: a
 * background agent's notification opens turns of its own, before or after
 * ours, and none of them answers what was asked. A prompt that arrived while
 * such a turn was running is folded into it, and then that turn is the one
 * that answers it. The turn runs until the next input opens another
 * (`superseded`); the ones after it are `later`, for the notes.
 */
function turnAfter(entries, sinceIso, { fromPaste = false } = {}) {
  const chain = mainChain(entries);
  let anchor;
  if (sinceIso) {
    anchor = chain.findIndex((e) => isPromptInput(e) && e.timestamp > sinceIso);
    // No anchor is "not started yet" when the read began at the paste, or when
    // the window reaches back before the mark. When a tail window holds only
    // newer entries - a turn long enough to have pushed the prompt out of
    // `get_reply`'s initial window - the turn has obviously started. A read
    // from the paste can hold a turn that ended after it, such as one a
    // notification opened while the prompt waited in the queue, so there the
    // timestamps prove nothing.
    if (anchor === -1 && (fromPaste || chain[0]?.timestamp <= sinceIso)) return { outcome: null, startedAt: null, later: [] };
  } else {
    anchor = chain.findLastIndex(isPromptInput);
  }
  const from = Math.max(anchor, 0);
  let end = chain.findIndex((e, i) => i > from && opensTurn(chain, i));
  if (end === -1) end = chain.length;
  const turn = chain.slice(from, end);
  const said = turn.filter((e) => e.type === "assistant").map(textOf).filter((t) => t.trim());
  return {
    outcome: outcomeOf(turn),
    startedAt: anchor >= 0 ? turn[0].timestamp : null,
    partial: said.pop() || null,
    empty: chain.length === 0,
    superseded: end < chain.length,
    later: splitTurns(chain, end).map((t) => ({ human: isHuman(t[0]), startedAt: t[0].timestamp, outcome: outcomeOf(t) })),
  };
}

// --- What the main conversation is doing ---

/**
 * Claude Code's status file says `busy` both while the main conversation runs
 * a turn and while any background agent (local or remote agents, teammates,
 * workflows) is unfinished, so it cannot tell a session that is free to take a
 * prompt from one that is not. Its debug log can: every main-conversation turn,
 * including one a notification opens and one an Esc cuts short before any
 * output, is logged as `[engine] turn <n> start` and `turn <n> end`. Only whole
 * lines in the log's own format count.
 */
const ENGINE_RE = `^[0-9TZ:.-]+ \\[DEBUG\\] \\[engine\\] turn [0-9]+ (start|end)( |$)`;

/**
 * The debug log and the part the CLI rotated out of it at 10 MiB, oldest
 * first, so the last line found is the newest. Both are removed on launch.
 */
const engineLogs = (S, id) => `${S}/${id}.debug.1 ${S}/${id}.debug`;
const ENGINE_TURN_RE = /^(\S+) \[DEBUG\] \[engine\] turn (\d+) (start|end)(?: |$)/;

/** The last turn line of a debug log: { turn, running, at }, or null when there is none. */
function parseEngine(text) {
  let last = null;
  for (const line of (text || "").split("\n")) {
    const m = line.trim().match(ENGINE_TURN_RE);
    if (m) last = { turn: Number(m[2]), running: m[3] === "start", at: m[1] };
  }
  return last;
}

/** Turn-closing entries carry the background agents still unfinished when the turn ended. */
const isTurnDuration = (e) => e?.type === "system" && e.subtype === "turn_duration" && !e.isSidechain;
const pendingAgents = (durations) => {
  const last = durations.filter(isTurnDuration).pop();
  return (Number(last?.pendingBackgroundAgentCount) || 0) + (Number(last?.pendingWorkflowCount) || 0);
};

/**
 * What a running session's main conversation is doing, for deciding whether
 * a prompt can go straight in:
 *   idle        status idle or shell: nothing running in the main conversation
 *   waiting     a question, approval prompt or dialog is open
 *   turn        a main-conversation turn is running; `notification` when a
 *               background agent's notification or message opened it;
 *               `yielding` when the turn is waiting in a Yield call for its
 *               background work, and so takes a prompt (see yieldSection);
 *               `inferred` when the debug log did not say so outright
 *   background  busy only because of background work: the main conversation
 *               is free and takes a prompt as it would when idle
 * `agents` is how many background agents and workflows were unfinished when
 * the last turn ended, as the CLI counts them: backgrounded local agents and
 * workflows only (remote agents and teammates also keep the status busy), and
 * a turn an Esc cut short records none - so it is for the reply's wording,
 * 0 meaning "not counted". Every main-conversation turn, slash commands such
 * as /compact included, is an engine turn, so with the debug log busy and no
 * turn running is `background`. Only the transcript fallback asks for the
 * count to be above zero before saying so, and takes anything else for a turn.
 *
 * The debug log decides whether a turn is running. Without a turn line there
 * (a log that never got one, or a CLI that stopped writing it), the
 * transcript does: a turn opened after the last `turn_duration` is running;
 * on a CLI too old to tag its turn openings, a last turn with no ending in
 * `tail`, or one that started out of view, is. Either way a turn an Esc cut
 * short before any output reads as running, which is why interruptTurn
 * presses only once on an `inferred` turn. `starts` are turn-opening entries
 * and `durations` turn-closing ones, in order; `tail` the end of the
 * transcript, only needed for those older CLIs. `yielding` is the Yield call
 * the debug log shows the main conversation waiting in (parseYield), and
 * `yieldTail` the end of the main transcript it is checked against.
 */
function mainActivity({ live, engine, starts = [], durations = [], tail = [], yielding = null, yieldTail = [] }) {
  if (!live) return null;
  const agents = pendingAgents(durations);
  if (live.status === "waiting") return { state: "waiting", agents };
  if (live.status !== "busy") return { state: "idle", agents: 0 };
  const lastStart = mainChain(starts).filter(isInput).pop() || null;
  let running;
  let notification = false;
  if (engine) {
    running = engine.running;
    // The entry that opened this turn, if it is already written: within a
    // couple of seconds of the log line. When in doubt, a prompt opened it.
    notification = running && Boolean(lastStart) && !isHuman(lastStart) &&
      Date.parse(lastStart.timestamp) >= Date.parse(engine.at) - 2000;
  } else if (typeof lastStart?.turnOrigin === "string") {
    // A CLI that tags turn openings closes each turn on a `turn_duration`
    // entry, so one opened after the last of them is still running.
    const lastEnd = durations.filter(isTurnDuration).pop();
    running = !lastEnd || Date.parse(lastStart.timestamp) > Date.parse(lastEnd.timestamp);
    notification = running && !isHuman(lastStart);
  } else {
    // Older CLIs tag no turn-opening entry: the end of the transcript decides.
    const turns = splitTurns(mainChain(tail));
    const last = turns.findLast((t) => isInput(t[0]));
    running = !last || outcomeOf(last) === null;
    notification = running && Boolean(last) && !isHuman(last[0]);
  }
  if (running) {
    const waits = waitingInYield(yielding, engine, yieldTail);
    return { state: "turn", notification, agents, ...(waits && { yielding: true }), ...(!engine && { inferred: true }) };
  }
  if (engine || agents > 0) return { state: "background", agents };
  return { state: "turn", notification: false, agents, inferred: true };
}

const agentsText = (n) => (n > 0 ? `${n} background agent${n === 1 ? "" : "s"}` : "background agents or tasks");

/** The project directory recorded at startup, re-validated. */
function metaDir(meta) {
  // `start_session` only ever writes a path it built from PROJECTS_BASE_DIR
  // and a checked relative path, but the value makes a round-trip through a
  // file on the server before being interpolated into a shell command - so it
  // is checked again on the way back in, like every other input that reaches
  // a command line. The same goes for the name and the conversation id.
  const dir = meta?.dir || "";
  if (!dir.startsWith(`${PROJECTS_BASE_DIR}/`) || !/^[a-zA-Z0-9._/-]+$/.test(dir)) {
    throw new Error("session metadata is malformed — start a new session");
  }
  return dir;
}

function metaName(meta) {
  if (!NAME_RE.test(meta?.name || "")) throw new Error("session metadata is malformed - start a new session");
  return meta.name;
}

const metaSessionId = (meta) => (UUID_RE.test(meta?.sessionId || "") ? meta.sessionId : null);

const saveMeta = (S, id, meta) => sshExec(remoteWrite(`${S}/${id}.meta`, JSON.stringify(meta)));

/**
 * `meta` following the conversation the session is in now, if a /clear moved
 * it on; null when nothing changed. Recorded wherever the live status is read,
 * because a status file only outlives a process that was killed outright (a
 * container restart): one that exits cleanly - `stop_session`, /exit - takes
 * it along, and a /clear typed at claude.ai/code is then remembered only here.
 */
const followConversation = (meta, live) =>
  meta && live?.sessionId && live.sessionId !== meta.sessionId ? { ...meta, sessionId: live.sessionId } : null;

const fallbackWarned = new Set();

/** Everything `send_prompt` / `get_reply` need to know about a session, in one round-trip. */
async function readState(S, id) {
  const { out } = await sshSections((section) =>
    section("ALIVE") + `tmux has-session -t rc-${id} 2>/dev/null && echo yes; ` +
    liveSections(id, section) +
    section("META") + `cat ${S}/${id}.meta 2>/dev/null; echo; ` +
    section("PENDING") + `cat ${S}/${id}.pending 2>/dev/null; echo; ` +
    section("URL") + `cat ${S}/${id}.url 2>/dev/null; echo; ` +
    section("PANE") + `tmux capture-pane -p -S -60 -t rc-${id} 2>/dev/null; true; ` +
    activitySections(S, id, section)
  );
  const alive = (out.ALIVE || "").includes("yes");
  const live = alive ? parseLive(out.PROC, out.LIVE) : null;
  const engine = parseEngine(out.ENGINE);
  // A busy session read without the debug log's turn lines falls back on the
  // transcript; said once per session, so a CLI that changed them shows up here.
  if (live?.status === "busy" && !engine && !fallbackWarned.has(id)) {
    fallbackWarned.add(id);
    console.warn(`session ${id}: no [engine] turn line in its debug log; judging its main conversation from the transcript`);
  }
  return {
    alive,
    live,
    activity: activityOf(live, out),
    engine,
    meta: parseMeta(out.META),
    pending: parsePending(out.PENDING),
    url: live?.url || (out.URL || "").trim() || null,
    pane: stripAnsi(out.PANE || ""),
  };
}

/**
 * <id>.pending: the remote time of the last send_prompt and how many lines its
 * transcript had just before the paste, so the reply is read from where its
 * turn starts however much came after it. Older records hold the time only.
 */
function parsePending(text) {
  const [at, from, sid] = (text || "").trim().split(/\s+/);
  if (!/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(at || "")) return null;
  return { at, fromLine: /^\d+$/.test(from || "") ? Number(from) : null, sid: UUID_RE.test(sid || "") ? sid : null };
}

/** Relaunch a conversational session that is not running, in the conversation it was last in. */
async function resumeConversation(S, id, meta) {
  const sid = await lastConversation(id);
  return launchConversation(S, id, sid ? { ...meta, sessionId: sid } : meta, { resume: true });
}

/**
 * A conversational session ready to talk to, resumed first if it is not
 * running. A dev server restart takes every tmux session with it but none of
 * the conversations, so "not running" is something to recover from rather
 * than report - which is what lets `send_prompt` / `get_reply` work on any
 * session `list_sessions` shows.
 */
async function openConversation(S, id) {
  let state = await readState(S, id);
  if (!state.meta) {
    return {
      error: state.alive
        ? `Session "${id}" was started by an older version of this server and has no metadata, ` +
          `so its conversation cannot be located. Start a new session to use send_prompt.`
        : `No session with id "${id}". Use list_sessions to see what exists.`,
    };
  }
  if (state.meta.mode !== "session") {
    return {
      error:
        `Session "${id}" is a legacy Remote Control *server*, not a conversation - it spawns its sessions ` +
        `as separate processes, so there is nothing to send a prompt to or collect a reply from. Start ` +
        `a new session with start_session and use that; close this one with stop_session.`,
    };
  }

  let resumed = false;
  if (!state.alive) {
    const launched = await resumeConversation(S, id, state.meta);
    if (launched.error) return { error: `Session "${id}" was not running and could not be resumed: ${launched.error}.` };
    if (launched.state === "exited") {
      return { error: `Session "${id}" was not running, and exited again right after resuming.\n\nLog:\n${logTail(launched.log)}` };
    }
    if (launched.state === "untrusted") return { error: untrustedMessage(id, launched.dir, { resuming: true }) };
    if (launched.state === "dialog") {
      return { error: `Session "${id}" was not running, so it was resumed - but: ${dialogMessage(id, launched.dialog, { pane: launched.pane })}` };
    }
    state = await readState(S, id);
    resumed = true;
  }

  const followed = followConversation(state.meta, state.live);
  if (followed) {
    state.meta = followed;
    await saveMeta(S, id, followed);
  }
  return { state, resumed };
}

// --- Ending sessions ---

/**
 * What the Remote Control bridge of a conversational session did at
 * claude.ai/code when its process ended, by its own debug log: `Torn down
 * (archive=<status>)` once it has asked for the archive - an HTTP status, or
 * "timeout" / "no_token" when the request never got an answer - or `Teardown
 * complete (skipArchive)` when it chose not to. Null when neither is there:
 * the bridge never came up, or the process did not end cleanly.
 */
function archiveOutcome(debugLog) {
  let outcome = null;
  const re = /\[remote-bridge\] (?:Torn down \(archive=([^)\s]*)\)|Teardown complete \(skipArchive\))/g;
  for (const m of (debugLog || "").matchAll(re)) {
    outcome = m[1] !== undefined ? { archived: /^2\d\d$/.test(m[1]), status: m[1] } : { archived: false, status: "skipped" };
  }
  return outcome;
}

/**
 * The same for a Remote Control server, which archives every session it
 * served on its way out, unless it keeps its environment to be resumed. Null
 * when its log does not say.
 */
function serverArchiveOutcome(debugLog) {
  const log = debugLog || "";
  if (/\[bridge:shutdown\] Skipping archive/.test(log)) return { archived: false, status: "skipped" };
  if (!/\[bridge:shutdown\] Environment deregistered/.test(log)) return null;
  const statuses = [...log.matchAll(/\[code-session\] Archive \S+ status=(\S+)/g)].map((m) => m[1]);
  const failed = /Failed to archive session/.test(log) || statuses.some((st) => !/^2\d\d$/.test(st));
  return { archived: !failed, status: statuses.join(",") || "no sessions" };
}

/** Whether the debug log shows the bridge ever reached claude.ai/code. */
const bridgeConnected = (debugLog) =>
  /\[remote-bridge\] (?:Created session|Reattaching to session)|\[bridge:repl\]|\[bridge:work\]/.test(debugLog || "");

/**
 * End a session's process the way Claude Code ends cleanly. For a
 * conversational session, killing the tmux session hangs up its terminal, and
 * on SIGHUP the CLI shuts down in order - which is when its Remote Control
 * bridge archives the session at claude.ai/code (archive=200 within a second,
 * by its debug log). A Remote Control server runs as `claude … | tee` under a
 * shell, and a hangup would take `tee` down with it, so the server dies
 * writing to a closed pipe halfway through its shutdown: it gets a SIGTERM of
 * its own first, and the tmux session goes once it has exited.
 *
 * Then wait until every process is really gone - SIGTERM if one hangs past
 * `graceSeconds`, SIGKILL as the last resort - and clear the status files left
 * under this tmux session's name: by a SIGKILL here, or by a process an
 * earlier container restart killed. With the tmux session gone, no running
 * process can own one.
 */
async function endProcess(S, id, { graceSeconds = 15 } = {}) {
  const ticks = graceSeconds * 4;
  const { out } = await sshSections((section) =>
    `P=$(tmux display -p -t rc-${id} '#{pane_pid}' 2>/dev/null); PIDS="$P"; FIRST=; ` +
    `case "$(cat /proc/"$P"/comm 2>/dev/null)" in sh|bash|dash|ash) ` +
    `for k in $(pgrep -P "$P"); do PIDS="$PIDS $k"; [ "$(cat /proc/"$k"/comm 2>/dev/null)" = tee ] || FIRST="$FIRST $k"; done;; esac; ` +
    `gone() { for p in $1; do kill -0 "$p" 2>/dev/null && ! grep -q '^State:[[:space:]]*Z' /proc/"$p"/status 2>/dev/null && return 1; done; return 0; }; ` +
    `wait_gone() { i=0; while ! gone "$1" && [ $i -lt $2 ]; do sleep 0.25; i=$((i+1)); done; gone "$1"; }; ` +
    section("RESULT") +
    `[ -n "$P" ] && echo running; ` +
    `[ -n "$FIRST" ] && kill -TERM $FIRST 2>/dev/null && wait_gone "$FIRST" ${ticks}; ` +
    `tmux kill-session -t rc-${id} 2>/dev/null; ` +
    `if ! wait_gone "$PIDS" ${ticks}; then kill -TERM $PIDS 2>/dev/null; echo terminated; ` +
    `wait_gone "$PIDS" 20 || { kill -KILL $PIDS 2>/dev/null; sleep 0.5; echo forced; }; fi; ` +
    `gone "$PIDS" && echo gone; tmux has-session -t rc-${id} 2>/dev/null && echo tmux; ` +
    `grep -l '"tmux": *"rc-${id}:' ${CLAUDE_DIR}/sessions/*.json 2>/dev/null | xargs -r rm -f; ` +
    section("DEBUG") + `grep -aE '\\[(remote-bridge|bridge:repl|bridge:work|bridge:shutdown|code-session)\\]' ${S}/${id}.debug 2>/dev/null | tail -n 200; true`,
    { timeoutMs: (2 * graceSeconds + 25) * 1000 }
  );
  const result = out.RESULT || "";
  return {
    wasRunning: /\brunning\b/.test(result),
    forced: /\b(?:terminated|forced)\b/.test(result),
    gone: /\bgone\b/.test(result) && !/\btmux\b/.test(result),
    debug: out.DEBUG || "",
  };
}

/** Wait (briefly) until a freshly launched session's bridge has reattached, so ending it archives it. */
const waitBridgeConnected = (S, id) =>
  sshExec(
    `i=0; while ! grep -qa 'transport connected' ${S}/${id}.debug 2>/dev/null && [ $i -lt 40 ]; ` +
    `do sleep 0.25; i=$((i+1)); done; true`,
    { timeoutMs: 30000 }
  );

/**
 * End a conversational session and have it archived at claude.ai/code.
 *
 * A running one is ended (endProcess) and its debug log read for the bridge's
 * own account of the archive. When that account is missing or a failure - the
 * session was already dead, killed outright by a container restart (no
 * teardown, so never archived); it was started by a version of this server
 * that gave no `--debug-file`; or the request failed - the conversation is
 * resumed and ended once more: a resume reattaches to the same claude.ai/code
 * session, unarchiving it on the way, and the clean exit that follows
 * archives it again. One round of that; whatever its log says then stands.
 * A session that never reached claude.ai/code (no URL, no bridge in its log)
 * has nothing to archive.
 *
 * Returns `{ archive, url, notes, neverConnected?, ended }`, where `ended`
 * says the process and tmux session are gone, and `archive` is the outcome
 * (null when there is none to report).
 */
async function closeConversation(S, id, state) {
  const notes = [];
  let url = state.url;
  let archive = null;
  let connected = Boolean(url);
  let ended = true;
  if (state.alive) {
    const done = await endProcess(S, id);
    archive = archiveOutcome(done.debug);
    connected ||= bridgeConnected(done.debug);
    ended = done.gone;
    if (done.forced) notes.push("its process did not exit on its own and had to be killed");
  } else if (state.meta?.archivedAt) {
    return { archive: { archived: true, status: "already archived when it was disconnected" }, url, notes, ended };
  }
  if (archive?.archived || !ended) return { archive, url, notes, ended };
  if (!connected) return { archive, url, notes, ended, neverConnected: true };

  notes.push(
    state.alive
      ? `the archive was not confirmed (${archive ? `archive=${archive.status}` : "no record of it"}), so the session was resumed and ended again`
      : "it was not running, so it was resumed and ended again to archive it"
  );
  const launched = await resumeConversation(S, id, state.meta);
  if (launched.error || launched.state !== "ready") {
    const why = launched.error || (launched.state === "untrusted" ? "its folder is not trusted"
      : launched.state === "dialog" ? "it stopped on a startup dialog"
      : launched.state === "exited" ? `it exited right after resuming${launched.log ? `: ${logTail(launched.log, 4)}` : ""}`
      : "it did not reconnect in time");
    notes.push(`resuming it failed: ${why}`);
    if (launched.state === "dialog" || launched.state === "starting") ended = (await endProcess(S, id)).gone;
    return { archive, url, notes, ended };
  }
  url = launched.url || url;
  await waitBridgeConnected(S, id);
  const done = await endProcess(S, id);
  if (done.forced) notes.push("after the resume, its process had to be killed");
  return { archive: archiveOutcome(done.debug) || archive, url, notes, ended: done.gone };
}

/**
 * End a legacy Remote Control server, launched by an older version of this
 * server: it keeps its environment and archives none of its sessions, so this
 * can only end it cleanly and say so.
 */
async function closeServer(S, id, state) {
  if (!state.alive) return { archive: null, url: state.url, notes: [], ended: true, notRunning: true };
  // Its sessions get up to 30s to finish before it shuts down.
  const done = await endProcess(S, id, { graceSeconds: 40 });
  const notes = done.forced ? ["its process did not exit on its own and had to be killed"] : [];
  return { archive: serverArchiveOutcome(done.debug), url: state.url, notes, ended: done.gone, server: true };
}

// --- Expiry ---

/**
 * What list_sessions does with the record of a session that is not running:
 *
 * - "keep": listed, resumable.
 * - "close": not active for SESSION_RETENTION_DAYS - closed for good, exactly
 *   like stop_session (resumed and ended, so claude.ai/code archives it), and
 *   only then forgotten (see expireSession).
 * - "forget": removed at once, as nothing at claude.ai/code is left to
 *   archive: it was archived when it was disconnected, or it never connected.
 * - "flag": it cannot be archived from here, so it stays listed as not
 *   archived, with its URL, until stop_session removes it: a legacy Remote
 *   Control server (which never archives its sessions), a record without
 *   metadata, a transcript that is gone (nothing to resume), or an earlier
 *   attempt that failed.
 *
 * A record marked `expiringSince` is closed whatever its transcript says: the
 * resume that closing it starts with writes to the transcript too.
 *
 * `searched` says the shell looked up the conversation id this record holds;
 * when it did not (an unreadable record), nothing is decided on it.
 */
function expiryAction({ meta, searched, lastActive, url, now, retentionMs }) {
  if (meta?.mode !== "session") return url ? "flag" : "forget";
  if (!searched) return "keep";
  // Closing it had started when this server restarted; its resume refreshed the transcript.
  if (meta.expiringSince) return "close";
  if (lastActive && now - lastActive <= retentionMs) return "keep";
  if (meta.archivedAt) return "forget";
  if (meta.archiveFailed) return "flag";
  if (!lastActive) return url ? "flag" : "forget";
  return "close";
}

/** Why a flagged record could not be archived from here. */
function flagReason(meta) {
  if (meta?.mode === "server") return "a legacy Remote Control server keeps its environment and archives none of its sessions";
  if (!meta) return "it has no metadata to resume it with";
  if (meta.archiveFailed?.reason) return meta.archiveFailed.reason;
  return "its transcript is gone, so it cannot be resumed to archive it";
}

/** Expired sessions being closed right now, so that overlapping list_sessions calls do not close one twice. */
const expiring = new Set();

/** Expired sessions closed for good since the last list_sessions, which reports (and clears) them. */
const expiredReports = [];

/**
 * Close an expired session for good, in the background of a list_sessions
 * call: a resume and a clean exit take a while, and the listing should not.
 * The record says `expiringSince` meanwhile, so that a session left running by
 * a restart of this server halfway through is closed by a later listing. On
 * success the record goes, and the next listing says so; otherwise it stays,
 * flagged `archiveFailed`, with the reason, and is listed as not archived.
 */
async function expireSession(S, id, state) {
  if (expiring.has(id)) return;
  expiring.add(id);
  try {
    const meta = { ...state.meta, expiringSince: state.meta.expiringSince || new Date().toISOString() };
    if (!state.meta.expiringSince) await saveMeta(S, id, meta);
    const closed = await closeConversation(S, id, { ...state, meta });
    if (closed.ended && closed.archive?.archived) {
      await sshExec(`rm -f ${recordFiles(S, id)}`);
      expiredReports.push({ id, line: archiveLine(closed) });
      console.log(`[expire] ${id}: closed for good, archived`);
      return;
    }
    const why = closed.archive ? `the bridge reported archive=${closed.archive.status}` : closed.notes.join("; ") || "there is no record of the archive";
    await flagRecord(S, id, meta, closed.ended ? why : `${why}; its process could not be confirmed gone`);
    console.log(`[expire] ${id}: NOT archived (${why})`);
  } catch (err) {
    await flagRecord(S, id, state.meta, `closing it failed: ${err.message}`).catch(() => {});
    console.error(`[expire] ${id}: ${err.message}`);
  } finally {
    expiring.delete(id);
  }
}

/** Mark a record as not archived, building on what is on disk now (a resume rewrites it). */
async function flagRecord(S, id, meta, reason) {
  const current = parseMeta((await sshExec(`cat ${S}/${id}.meta 2>/dev/null; true`)).stdout) || meta;
  const flagged = { ...current, archiveFailed: { at: new Date().toISOString(), reason } };
  delete flagged.expiringSince;
  await saveMeta(S, id, flagged);
}

/** One line on what claude.ai/code made of a session that was closed. */
function archiveLine(closed) {
  if (closed.notRunning) {
    return "A Remote Control server that is no longer running cannot be resumed to archive its sessions: " +
      "check https://claude.ai/code for any it left behind.";
  }
  if (closed.neverConnected) return "It never connected to claude.ai/code, so there was nothing to archive there.";
  if (closed.archive?.archived) {
    return /^\d/.test(closed.archive.status)
      ? `Archived at claude.ai/code (the Remote Control bridge reported archive=${closed.archive.status}).`
      : `Archived at claude.ai/code (${closed.archive.status}).`;
  }
  const why = closed.server && closed.archive?.status === "skipped"
    ? "a Remote Control server keeps its environment on shutdown, to be restarted, and archives none of its sessions"
    : closed.archive ? `the bridge reported archive=${closed.archive.status}` : "there is no record of the archive";
  return `NOT confirmed archived at claude.ai/code (${why}). Archive it by hand` +
    (closed.url ? `: ${closed.url}` : " in the session list at https://claude.ai/code") + ".";
}

/**
 * Poll a session until its current turn ends, it stops on a question or
 * dialog, it dies, or `timeoutMs` elapses. Timing out is a normal outcome,
 * not an error: the caller reports it and the user collects the answer later
 * with `get_reply`.
 *
 * Reading is incremental — each poll asks only for the transcript lines it has
 * not seen. Transcripts routinely reach hundreds of KB (a single tool result
 * can be 70 KB on one line), so re-reading the tail every three seconds would
 * push megabytes through the SSH channel for one turn. The cursor is a line
 * count, taken by `wc -l` on the remote side. `fromLine` starts the read where
 * the transcript stood when the prompt was pasted: right away for
 * `send_prompt`, possibly hours later for `get_reply`, hence the caps.
 *
 * The status file is read before the transcript on every poll, and Claude Code
 * writes the last entry of a turn before it flips to idle. So "idle, yet the
 * turn has no ending" is a fact about the transcript, not a race with it: the
 * turn was cut short - typically by the restart that a resume recovers from.
 */
async function waitForReply(S, id, meta, sinceIso, { timeoutMs, fromLine = null, sid }) {
  const deadline = Date.now() + timeoutMs;
  let entries = [];
  let cursor = fromLine;
  let endedSeen = null;
  let lastChance = false;
  // Whether everything since the paste is in view: then "no prompt yet" means
  // just that, whatever the timestamps of what is in view.
  let fromPaste = fromLine !== null;
  for (;;) {
    const startExpr = cursor === null
      ? `START=$(( END > ${INITIAL_TAIL_LINES} ? END - ${INITIAL_TAIL_LINES} : 0 ))`
      : `START=${cursor}`;
    const { out } = await sshSections((section) =>
      section("ALIVE") + `tmux has-session -t rc-${id} 2>/dev/null && echo yes; ` +
      liveSections(id, section) +
      engineLines(S, id) +
      section("ENGINE") + `printf '%s\\n' "$E"; ` +
      section("PANE") + `tmux capture-pane -p -S -60 -t rc-${id} 2>/dev/null; ` +
      `SID=${sid}; ` + transcriptLookup(S, id) + yieldSection(S, id, section) +
      `END=0; [ -n "$TR" ] && END=$(wc -l < "$TR" 2>/dev/null || echo 0); ${startExpr}; ` +
      `STOP=$END; [ $((END - START)) -gt ${MAX_READ_LINES} ] && STOP=$((START + ${MAX_READ_LINES})); ` +
      section("FROM") + `echo "$START $STOP $END"; ` +
      section("TR") + `[ -n "$TR" ] && [ "$STOP" -gt "$START" ] && ` +
      `awk -v a="$START" -v b="$STOP" 'NR > b { exit } NR > a { print NR " " $0 }' "$TR" 2>/dev/null | ` +
      `grep -av '^[0-9]* {"type":"api-request' | head -c ${MAX_READ_BYTES}; true`,
      { timeoutMs: 30000 }
    );
    const alive = (out.ALIVE || "").includes("yes");
    const live = alive ? parseLive(out.PROC, out.LIVE) : null;
    const pane = stripAnsi(out.PANE || "");

    // A /clear switched the session to a new conversation, and a new file.
    if (live?.sessionId && live.sessionId !== sid) {
      sid = live.sessionId;
      cursor = 0;
      entries = [];
      fromPaste = false;
      meta = { ...meta, sessionId: sid };
      await saveMeta(S, id, meta);
      continue;
    }

    const read = readPage(out.FROM, out.TR);
    if (read) {
      // Only what a turn is judged on is kept: a long turn read in pages
      // would otherwise hold every tool result of it.
      entries.push(...read.entries.filter((e) => isTurnDuration(e) || mainChain([e]).length));
      cursor = read.cursor;
    }

    // Ending first: a session can finish its turn and exit in the same tick.
    const turn = turnAfter(entries, sinceIso, { fromPaste });
    const engine = parseEngine(out.ENGINE);
    const activity = mainActivity({ live, engine, starts: entries, durations: entries, tail: entries, yielding: parseYield(out.YIELD), yieldTail: parseJsonl(out.YTAIL || "") });
    if (turn.outcome) return { ...turn.outcome, pane, after: afterNotes(turn, activity) };
    // Nothing else is judged until the read has caught up with the file: the
    // turn's ending may be on a page not read yet. A backlog too long to read
    // within a further READ_BUDGET_MS past the deadline is left for next time.
    if (read?.more) {
      if (Date.now() < deadline + READ_BUDGET_MS) continue;
      return { state: "running", pane };
    }
    if (!alive) return { state: "exited", pane };
    if (live?.status === "waiting") return { state: "waiting", waitingFor: live.waitingFor, pane };
    // Cut short: another turn opened after ours, or the main conversation is
    // no longer running one - by the status file when idle, by the debug log
    // when background agents keep the status busy. The log is only believed on
    // the second read: the CLI may log the turn's end a moment before the last
    // entry of the turn reaches the transcript.
    const engineEnded = engine && !engine.running && turn.startedAt && Date.parse(engine.at) > Date.parse(turn.startedAt);
    if (
      turn.startedAt &&
      (turn.superseded ||
        (isIdle(live) && live.statusUpdatedAt > Date.parse(turn.startedAt)) ||
        (engineEnded && endedSeen === engine.turn))
    ) {
      return { state: "ended", partial: turn.partial, pane, after: afterNotes(turn, activity) };
    }
    endedSeen = engineEnded ? engine.turn : null;
    if (isIdle(live) && !sinceIso && turn.empty) return { state: "nothing", pane };
    const dialog = live ? null : startupDialog(pane);
    if (dialog) return { state: "dialog", dialog, pane };
    if (!live && PERMISSION_RE.test(pane)) return { state: "awaiting_permission", pane };
    // A turn end seen only once is checked once more, even past the deadline
    // (`wait_seconds: 0` included), so a cut-short turn is not reported as
    // running for as long as background agents keep the status busy.
    if (Date.now() >= deadline && !(endedSeen !== null && !lastChance)) return { state: "running", pane };
    if (Date.now() >= deadline) lastChance = true;
    // More transcript waiting to be read is read at once.
    if (!read?.more) await sleep(lastChance ? 1500 : 3000);
  }
}

/**
 * One page of transcript, as waitForReply's remote side sends it: "<start>
 * <stop> <end>" (lines already read, last line sent, lines in the file), then
 * the lines start+1..stop, each prefixed with its number and without the
 * `api-request*` ones, cut at MAX_READ_BYTES. The cursor moves to the last
 * line sent, or, when the byte cap cut the page short, to the last whole line
 * received - past it if not even one fit. It never moves back: a file that
 * could not be found, or shrank, is read again on the next poll.
 */
function readPage(from, chunk = "") {
  const [start, stop, end] = (from || "").trim().split(" ").map(Number);
  if (![start, stop, end].every(Number.isInteger) || end < start) return null;
  const entries = [];
  let last = start;
  for (const line of chunk.split("\n")) {
    const m = line.match(/^(\d+) (\{.*)$/);
    if (!m) continue;
    try {
      entries.push(JSON.parse(m[2]));
      last = Math.max(last, Number(m[1]));
    } catch { /* the line the byte cap cut */ }
  }
  const cut = Buffer.byteLength(chunk) >= MAX_READ_BYTES;
  const cursor = !cut ? stop : last > start ? last : start + 1;
  return { entries, cursor, more: cursor < end };
}

/** Last `n` non-empty lines of a rendered pane — the "what is it doing" hint. */
function paneTail(pane, n = 8) {
  const lines = pane.split("\n").map((l) => l.replace(/\s+$/, "")).filter(Boolean);
  return lines.slice(-n).join("\n");
}

const clip = (text) =>
  text.length > MAX_REPLY_CHARS
    ? `${text.slice(0, MAX_REPLY_CHARS)}\n\n… (truncated at ${MAX_REPLY_CHARS} characters)`
    : text;

/**
 * Said after the answer: background work still running in the session, and
 * the turns its notifications opened after ours, with what the last one said.
 * Those turns are never the answer, but they are what the session did next.
 */
function afterNotes(turn, activity) {
  const notes = [];
  if (activity?.state === "background") {
    const what = agentsText(activity.agents);
    notes.push(
      `${what[0].toUpperCase()}${what.slice(1)} still running in this session. Each one that finishes ` +
      `opens a new turn there with its result, which is not part of this answer.`
    );
  } else if (activity?.yielding) {
    notes.push("The main conversation is now waiting on its background work; a new prompt ends the wait, and is normally answered in that turn.");
  } else if (activity?.state === "turn" && activity.notification) {
    notes.push("A turn opened by a background agent's notification is running in this session now.");
  }
  const short = (text) => (text.length > 2000 ? `${text.slice(0, 2000)}…` : text);
  const after = (turn.later || []).filter((t) => !t.human);
  const last = after.filter((t) => t.outcome?.state === "done").pop();
  if (last) {
    notes.push(
      `Since this answer, ${after.length === 1 ? "a turn" : `${after.length} turns`} opened by background-agent ` +
      `notifications ran; the last one ended with:\n${short(last.outcome.reply)}`
    );
  }
  const prompts = (turn.later || []).filter((t) => t.human);
  if (prompts.length) {
    const answered = prompts.filter((t) => t.outcome?.state === "done").pop();
    notes.push(
      `${prompts.length === 1 ? "A later prompt" : `${prompts.length} later prompts`} (from claude.ai/code or the ` +
      `terminal) ran after this one` + (answered ? `; the latest answer:\n${short(answered.outcome.reply)}` : ".")
    );
  }
  return notes;
}

function formatOutcome(id, result, { url, waitedSeconds, notes = [] }) {
  const trailer = (result.after || []).map((n) => `\n\n(${n})`).join("");
  const lead = notes.map((n) => `(${n})\n\n`).join("");
  const pane = `\n\nPane:\n${paneTail(result.pane || "")}`;
  const link = url ? `\n${url}` : "";
  switch (result.state) {
    case "done":
      return ok(`${lead}Reply from session "${id}":\n\n${clip(result.reply)}${trailer}`);
    case "command":
      return ok(
        `${lead}Session "${id}" ran ${result.command || "the command"}` +
        (result.output ? `:\n\n${clip(result.output)}` : ` (no output).`) + trailer
      );
    case "interrupted":
      return ok(`${lead}The turn in session "${id}" was interrupted before it finished, so there is no answer to collect.${trailer}`);
    case "error":
      return fail(`${lead}The turn in session "${id}" ended with an error: ${result.text}${trailer}`);
    case "ended":
      return ok(
        `${lead}The turn in session "${id}" ended without a final answer - it was cut short: interrupted ` +
        `(an Esc before it said anything, or a newer prompt), or stopped mid-turn (a server restart, say). ` +
        `Send a new prompt to carry on.` +
        (result.partial ? `\n\nThe last thing it said:\n${clip(result.partial)}` : "") + trailer
      );
    case "nothing":
      return ok(`${lead}Session "${id}" is idle and has no turn to report yet.`);
    case "waiting":
      return ok(
        `${lead}Session "${id}" is waiting for input (${result.waitingFor || "dialog open"}): a question, a ` +
        `tool-approval prompt or a dialog is open, and it cannot be answered from here. Answer it at ` +
        `claude.ai/code, or dismiss it with \`interrupt_session\` - a new \`send_prompt\` dismisses it too.` +
        link + pane
      );
    case "awaiting_permission":
      return ok(
        `${lead}Session "${id}" is waiting for a tool-approval answer, so the turn cannot finish ` +
        `until someone responds. Open it and approve (or start sessions with ` +
        `\`bypass_permissions\` if they should run unattended).` + link + pane
      );
    case "dialog":
      return fail(`${lead}${dialogMessage(id, result.dialog, { pane: result.pane })}`);
    case "exited":
      return fail(`${lead}Session "${id}" is no longer running and produced no final answer.${pane}`);
    default:
      return ok(
        `${lead}Session "${id}" is still working after ${waitedSeconds}s. ` +
        `Call \`get_reply\` with the same id to collect the answer when it is done.` + pane
      );
  }
}

/** "3m", "5h", "2d" - how long ago an epoch-ms instant was. */
function ago(ms, now = Date.now()) {
  // Whole units, rounded down, so "6h" always means at least six hours: the
  // monitoring routine compares these against thresholds.
  const s = Math.max(0, Math.floor((now - ms) / 1000));
  if (s < 90) return `${s}s`;
  if (s < 90 * 60) return `${Math.floor(s / 60)}m`;
  if (s < 36 * 3600) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/**
 * How list_sessions describes a running conversational session. One that is
 * idle or waiting says since when - the time its status last changed, which
 * is when its turn ended or its question opened - in the same "(last active
 * … ago)" form as a session that is not running, so a single pattern reads
 * how long any session has been sitting there.
 */
function liveStatusText(live, dialog, now = Date.now(), activity = null) {
  if (dialog === "trust") return "stuck on the folder trust dialog, not connected to claude.ai/code";
  if (dialog) return "stuck on a startup dialog, not connected to claude.ai/code";
  if (!live) return "running";
  const since = live.statusUpdatedAt ? ` (last active ${ago(live.statusUpdatedAt, now)} ago)` : "";
  // Still "working…", so whatever treats working sessions as busy keeps doing
  // so - which they are - while saying that a prompt goes straight in.
  if (live.status === "busy" && activity?.state === "background") {
    return `working in the background: ${agentsText(activity.agents)} running, main conversation idle and accepting prompts`;
  }
  // The count the last turn closed on predates the agents this turn started.
  if (live.status === "busy" && activity?.yielding) {
    return `working in the background: ${agentsText(0)} running, main conversation waiting on them and accepting prompts`;
  }
  if (live.status === "busy") return "working";
  if (live.status === "waiting") return `waiting for input (${live.waitingFor || "dialog open"})${since}`;
  if (live.status === "shell") return `idle, background shell running${since}`;
  if (live.status === "idle") return `idle${since}`;
  return live.status || "running";
}

const SERVER_INSTRUCTIONS = `
This MCP launches and manages Claude Code Remote Control sessions on a remote
development server over SSH. Use it when the user asks to "open / start / launch
a remote (control) session", "spin up Claude on the dev server", "list my remote
sessions", "close / disconnect session X", or anything equivalent — including ambiguous asks
like "open Claude on <project>" once it is clear they mean the remote server,
not their local machine.

Usage guidance:
- Before calling \`start_session\`, prefer running \`list_projects\` to discover
  valid \`path\` values rather than guessing. The \`path\` is relative to the
  server's projects base directory.
- Call \`list_sessions\` first if the user might already have a session for the
  same project - reuse it instead of creating a duplicate. It also lists
  conversational sessions that are no longer running (disconnected, or the dev
  server restarted); those can be picked up again as they are.
- \`bypass_permissions\` appends \`--dangerously-skip-permissions\`. Only set it
  when the user has explicitly asked to skip permission prompts (e.g. "no
  approvals", "yolo mode", "bypass permissions"). Never enable it on your own
  initiative.
- Without a \`prompt\`, \`start_session\` opens an empty session: that is the
  answer to "open me an RC session on X" - the user goes and uses it at
  claude.ai/code, or drives it from here with \`send_prompt\`.
- \`prompt\` makes the session start working immediately on that instruction —
  use it whenever the user says what the session should *do* ("open a session
  on X and run the tests", "start one on Y and run /security-review"), not just
  where to open it. Slash commands are valid prompts. The session stays open
  after the task, so the user can take over from claude.ai/code.
- \`interactive\` and \`worktree\` are deprecated and ignored; leave them out.
- After \`start_session\` returns a URL, surface it to the user — that is the
  link they open to drive the session from claude.ai/code.
- \`send_prompt\` continues an existing conversation and returns the session's
  final answer; \`get_reply\` collects an answer that was not ready in time, or
  the answer to the \`prompt\` a session was started with. Prefer them over
  starting a second session on the same project — they keep the context and the
  user can still watch at claude.ai/code. Every session \`start_session\` opens
  works with them; only a legacy Remote Control server, from an older version
  of this server, does not (\`list_sessions\` marks it).
- A session that is not running is resumed automatically by \`send_prompt\` and
  \`get_reply\`, with its full conversation; \`resume_session\` does only that.
  Resuming a disconnected session unarchives it at claude.ai/code.
- \`send_prompt\` on a session whose main conversation is still running a turn
  the user started interrupts that turn first (like pressing Esc), then sends -
  one turn at a time. Background agents (sub-agents, teammates, workflows) do
  not count: while only they run, the main conversation takes the prompt
  straight away and they keep running, and a turn one of their notifications
  opened gets no Esc either: the prompt is answered in that turn or in one of
  its own right after. Nor does a turn in which the main conversation waits on
  them (Claude Code's Yield tool): the prompt ends the wait and is normally
  answered in that turn (a slash command still gets the Esc). \`list_sessions\` shows such a session as "working in the
  background: … main conversation idle and accepting prompts" (or "… waiting
  on them and accepting prompts"). \`get_reply\` returns the answer to the prompt that was
  sent, and notes the background agents still running and what the turns their
  notifications opened afterwards said.
- To stop without sending anything, use \`interrupt_session\`: it stops the
  main conversation's turn and its background agents (and the shells they
  started), and leaves the main conversation's background shells running.
  Pass \`keep_background_agents: true\` when the user wants only the current
  turn stopped. Stopping the agents also empties the session's queue of
  pending prompts and turns off Artifact comment auto-replies for the rest of
  that session (Claude Code's own stop shortcut does that); say so if it
  matters to the user.
- A question, tool-approval prompt or dialog open in a session blocks its turn,
  and \`send_prompt\` / \`get_reply\` will report it instead of an answer. Say so
  rather than retrying: it is answered at claude.ai/code, or dismissed with
  \`interrupt_session\`.
- Ending a session. "Close / end / terminate / archive / get rid of" a session
  means \`stop_session\`: it ends the process, archives the session at
  claude.ai/code and removes it from \`list_sessions\` for good. "Disconnect /
  pause / suspend / park it, keeping it resumable" means \`disconnect_session\`:
  the process ends and the session is archived as well, but it stays in
  \`list_sessions\`, and resuming it unarchives it under the same URL. Confirm
  with the user before calling either unless they named the id explicitly.
  Both say whether claude.ai/code confirmed the archive; when it did not, pass
  on the URL they give for archiving it by hand. \`interrupt_session\` is the
  one for "stop what you are doing" and "stop the agents".
- A project folder Claude Code does not trust yet would stop the session on
  its folder trust dialog, so \`start_session\` refuses it before launching
  anything and says what trusting it implies. Relay that and ask; set
  \`trust_folder\` only when the user explicitly says they trust that folder,
  never on your own initiative. A session reported as stuck on a startup
  dialog is not working on anything: say so instead of retrying.
`.trim();

function createMcpServer() {
  const server = new McpServer(
    { name: "claude-code-rc-mcp", version: VERSION },
    { instructions: SERVER_INSTRUCTIONS }
  );

  server.tool(
    "start_session",
    "Open a new Claude Code Remote Control session on a project on the remote dev server (over SSH, inside a detached tmux session) and return its URL. " +
      "Use when the user asks to start / open / spin up a remote (RC) Claude Code session on a project - 'open me an RC session on X' opens an empty session for them to use at claude.ai/code. " +
      "Pass `prompt` when the user wants the session to start working right away - 'open a session on X and run the tests', 'start a session and run /security-review'; the session stays open afterwards so they can take over from claude.ai/code. " +
      "Either way it is a conversation `send_prompt` / `get_reply` can drive from here too. " +
      "Prefer calling `list_projects` first to discover valid `path` values, and `list_sessions` to avoid duplicating a session for the same project. " +
      "Set `bypass_permissions` only when the user explicitly asks to skip approval prompts. " +
      "A folder Claude Code does not trust yet is refused before anything is launched; set `trust_folder` only when the user explicitly says they trust that folder.",
    {
      name: z.string().describe("Short label for the session, shown in claude.ai/code (1-41 chars, [a-zA-Z0-9_-])"),
      path: z.string().describe("Project directory, relative to PROJECTS_BASE_DIR (e.g. 'my-project'). Use list_projects to discover valid values."),
      prompt: z.string().optional().describe("Initial prompt or slash command to run as soon as the session opens (e.g. 'run the test suite' or '/security-review'). Omit it to open an empty session."),
      interactive: z.boolean().optional().describe("Deprecated and ignored: every session is now a conversation, empty unless `prompt` is given. It will be removed in the next version."),
      worktree: z.boolean().optional().describe("Deprecated and ignored: it applied to the Remote Control server form (`--spawn worktree`), which this server no longer launches. It will be removed in the next version."),
      bypass_permissions: z.boolean().optional().describe("If true, launch with --dangerously-skip-permissions so the session does not prompt for tool approvals. Use with care — but note that a session without it will stall mid-turn on approval prompts, which blocks `send_prompt` from ever getting an answer."),
      trust_folder: z.boolean().optional().describe("If true and Claude Code does not trust the project folder yet, answer its folder trust dialog with 'Yes, I trust this folder', which Claude Code then remembers for every later session there. Trusting a folder lets its hooks, .mcp.json servers and settings run without review. Only set it when the user explicitly says they trust this folder - never on your own initiative."),
    },
    async ({ name, path, prompt, bypass_permissions, trust_folder }) => {
      try {
        validateName(name);
        const rel = validateRelPath(path);
        const task = (prompt || "").trim();
        const id = `${name}-${randomBytes(3).toString("hex")}`;
        const S = await stateDir();

        // One launch shape: a single session, `claude --rc <name> ["<prompt>"]`,
        // with a conversation of its own to send later prompts to. Its
        // conversation id is chosen here rather than discovered afterwards, so
        // the transcript is always the one file named after it, and a resume
        // after a restart knows exactly what to reopen. (The Remote Control
        // server form, `claude remote-control`, is no longer launched: it never
        // archives its sessions at claude.ai/code - see closeServer.)
        const meta = {
          mode: "session",
          dir: `${PROJECTS_BASE_DIR}/${rel}`,
          name,
          sessionId: randomUUID(),
          bypass: Boolean(bypass_permissions),
          createdAt: new Date().toISOString(),
        };
        const result = await launchConversation(S, id, meta, { task, trustFolder: trust_folder === true });
        if (result.error) return fail(`Could not start session "${id}": ${result.error}.`);
        if (result.state === "untrusted") return fail(untrustedMessage(id, rel));
        if (result.state === "dialog") return fail(dialogMessage(id, result.dialog, { pane: result.pane }));
        const tail = logTail(result.log);

        if (result.state === "exited") {
          await sshExec(`rm -f ${recordFiles(S, id)}`);
          return fail(
            `Session "${id}" exited before becoming ready — likely a startup error ` +
            `(e.g. Claude Code not authenticated on the server).\n\nLog:\n${tail}`
          );
        }

        const header =
          `Session started: ${id}\n` +
          `Project: ${rel}  ·  mode: conversational` +
          (bypass_permissions ? `  ·  bypass: on` : "") + `\n` +
          (task ? `Running: ${task.length > 120 ? `${task.slice(0, 117)}...` : task}\n` : "") +
          (result.url ? `Session URL: ${result.url}\n` : "") +
          `\nIt should now appear in the session list at https://claude.ai/code` +
          `\nYou can also drive it from here: \`send_prompt\` with id "${id}"` +
          (task ? `, or \`get_reply\` to collect the answer to the initial prompt.` : `.`) +
          (result.state === "starting" ? `\n(still initialising — give it a few more seconds)` : "");
        return ok(`${header}\n\nLog:\n${tail}`);
      } catch (err) {
        return fail(`start_session error: ${err.message}`);
      }
    }
  );

  server.tool(
    "send_prompt",
    "Send a follow-up prompt to a Claude Code session on the remote server and return its final answer. " +
      "Use when the user wants to keep working in a session they (or you) already started — 'ask that session to also update the README', 'tell my remote session to run the tests', 'follow up on X' — instead of spinning up a new one. " +
      "The prompt is typed into the live conversation, so the session keeps all of its context and the exchange stays visible at claude.ai/code. " +
      "If the session is not running (e.g. the dev server restarted) it is resumed first; if its main conversation is still running a turn the user started, that turn is interrupted first (like pressing Esc) - one turn at a time. " +
      "Background agents do not stand in the way: while only they run, the prompt goes straight in and they keep running; a turn their notification opened gets no Esc, and the prompt is answered there or in a turn of its own right after; " +
      "neither does a turn waiting on them (Claude Code's Yield): the prompt ends the wait, and is normally answered in that turn (a slash command still gets the Esc). " +
      "Long turns do not block: if the answer is not ready within `wait_seconds`, the call returns and `get_reply` collects it afterwards. " +
      "Works on every session `start_session` opens (only a legacy Remote Control server cannot take prompts). Use `list_sessions` to find the id.",
    {
      id: z.string().describe("Full session id from start_session / list_sessions (e.g. 'my-project-a1b2c3')"),
      prompt: z.string().describe("What to ask the session. Slash commands work too. Multi-line text is fine — it is pasted, not typed."),
      wait_seconds: z.number().optional().describe("How long to wait for the final answer before returning (default 90, max 240). The session keeps working either way; collect the answer later with get_reply."),
    },
    async ({ id, prompt, wait_seconds }) => {
      try {
        validateId(id);
        const text = (prompt || "").trim();
        if (!text) return fail("prompt is empty.");
        const waitSeconds = Math.min(Math.max(wait_seconds ?? 90, 0), 240);
        const S = await stateDir();

        const opened = await openConversation(S, id);
        if (opened.error) return fail(opened.error);
        const { state } = opened;
        const notes = [];
        if (opened.resumed) {
          notes.push("the session was not running, so it was resumed first");
          if (!state.live) {
            return fail(`Session "${id}" was resumed but is still starting up. Send the prompt again in a few seconds.`);
          }
          // Whatever dialog a session opens on at startup is not one to wave away.
          if (state.live.status === "waiting") {
            return fail(
              `Session "${id}" was resumed, but opened on a dialog (${state.live.waitingFor}) that has to be ` +
              `answered first.${state.url ? `\n${state.url}` : ""}\n\nPane:\n${paneTail(state.pane)}`
            );
          }
        }

        // One turn at a time. A prompt pasted while a turn the user started is
        // running would be folded into it, and the new prompt supersedes the
        // old one; an open question, approval prompt or dialog would swallow
        // the paste outright. So either is interrupted first, exactly like
        // pressing Esc. Background agents keep running through that, and on
        // their own they do not stand in the way: the main conversation takes
        // a prompt while they work. A turn one of their notifications (or
        // messages) opened takes the prompt in and answers it, so it gets no
        // Esc, which would cut short the main conversation's work on the result.
        // Neither does a turn waiting in a Yield call for its background work:
        // the prompt ends the wait, and normally that turn answers it.
        // A slash command is not known to end a Yield's wait, so that turn is Esc'd for one.
        const activity = state.activity;
        const slash = text.startsWith("/");
        if (stillRunning(state, { takers: false, slash })) {
          const r = await interruptTurn(S, id, state, { takers: false, slash });
          if (!r.done) {
            return fail(`Session "${id}" is still busy after pressing Esc, so the prompt was not sent.\n\nPane:\n${paneTail(r.state.pane)}`);
          }
          notes.push(`the ${activity.state === "waiting" ? "open dialog was dismissed" : "turn that was still running was interrupted"} first`);
          const after = r.state.activity;
          if (r.assumed) notes.push("the session still read busy after one Esc, so the prompt was sent anyway; a turn still running takes it in");
          else if (after?.yielding) notes.push("the main conversation then read as waiting on its background work, so the prompt went in with no further Esc");
          else if (after?.state === "turn") notes.push("a turn a background agent's notification opened right after took the prompt in, and its answer is the reply");
          else if (after?.state === "background") notes.push(`${agentsText(after.agents)} kept running`);
        } else if (activity?.yielding) {
          notes.push(
            "the main conversation was waiting on its background work (Yield), so the prompt went straight in, with no Esc, " +
            "to end the wait; it is normally answered in that turn, and the background work keeps running"
          );
        } else if (activity?.state === "turn") {
          notes.push("a turn opened by a background agent's notification was running, so the prompt was handed to it, and its answer is the reply");
        } else if (activity?.state === "background") {
          notes.push(`${agentsText(activity.agents)} running in the background; the main conversation was free and took the prompt`);
        } else if (!state.live && startupDialog(state.pane)) {
          // The Enter that submits a prompt would answer it - on the trust dialog, with "No, exit".
          return fail(dialogMessage(id, startupDialog(state.pane), { pane: state.pane }));
        } else if (!state.live && PERMISSION_RE.test(state.pane)) {
          // No status file to go by: at least do not answer an approval prompt by accident.
          return fail(
            `Session "${id}" is waiting for a tool-approval answer and cannot accept a prompt until ` +
            `someone responds.${state.url ? `\n${state.url}` : ""}\n\nPane:\n${paneTail(state.pane)}`
          );
        }

        const sid = state.live?.sessionId || metaSessionId(state.meta);
        if (!sid) {
          return fail(`Session "${id}" has no recorded conversation id, so its reply cannot be located. Start a new session to use send_prompt.`);
        }

        // Paste rather than type: `send-keys` would turn every newline in a
        // multi-line prompt into a submit, and a long prompt into a very slow
        // keystroke replay. `-p` wraps it in bracketed-paste markers so the
        // TUI takes the whole thing as one block of text, and the explicit
        // Enter afterwards is what submits it. A raw paste would dodge the
        // <pasted_content> wrapping RC_SYSTEM_PROMPT has to explain, but only
        // below ~800 bytes, and typed input brings back the TUI's shortcuts:
        // a leading "!" switches to shell mode, a tab disappears, and an Enter
        // after an "@path" picks a file from the autocomplete instead.
        //
        // The "sent at" mark is stamped by the remote host, not by `new Date()`
        // here: it is compared against timestamps written by the session, and
        // a container clock a few seconds ahead of the dev server would put the
        // mark in their future — so the reply would never be recognised.
        // The transcript is also measured here, before the paste, so the poll
        // can start reading exactly where the new turn begins.
        const s = await sshExec(
          // Milliseconds where `date` has %N (GNU); whole seconds elsewhere.
          `SENT=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ); case "$SENT" in *N*) SENT=$(date -u +%Y-%m-%dT%H:%M:%S.000Z) ;; esac; ` +
          `SID=${sid}; ` + transcriptLookup(S, id) +
          `FROM=0; [ -n "$TR" ] && FROM=$(wc -l < "$TR" 2>/dev/null || echo 0); ` +
          `printf '%s %s %s' "$SENT" "$FROM" "$SID" > ${S}/${id}.pending; ` +
          `${remoteWrite(`${S}/${id}.send`, text)} && ` +
          `tmux load-buffer -b rcbuf-${id} ${S}/${id}.send && ` +
          `tmux paste-buffer -d -p -b rcbuf-${id} -t rc-${id} && ` +
          `sleep 0.4 && tmux send-keys -t rc-${id} Enter && ` +
          `echo "__SENT__$SENT $FROM"`
        );
        const sent = s.stdout.match(/__SENT__(\S+) (\d+)/);
        if (!sent) {
          return fail(`Failed to send the prompt to session "${id}" (exit ${s.code}).\n${s.stdout}\n${s.stderr}`.trim());
        }
        const [, sentAt, fromLine] = sent;

        const result = await waitForReply(S, id, state.meta, sentAt, {
          timeoutMs: waitSeconds * 1000,
          fromLine: Number(fromLine),
          sid,
        });
        return formatOutcome(id, result, { url: state.url, waitedSeconds: waitSeconds, notes });
      } catch (err) {
        return fail(`send_prompt error: ${err.message}`);
      }
    }
  );

  server.tool(
    "get_reply",
    "Collect the final answer from a Claude Code session on the remote server — the reply to the last `send_prompt`, or to the initial `prompt` a session was started with. " +
      "Use when a previous call reported the session was still working, or when the user asks 'is it done?', 'what did it say?', 'check on that session'. " +
      "Resumes the session first if it is not running. Waits up to `wait_seconds` for a turn that is still in progress, and reports if the session is instead waiting on a question, approval prompt or dialog, or if its turn was cut short. " +
      "The answer is always the one to the prompt that was sent, even when background agents' notifications opened turns after it; a note says how many background agents are still running and what the last of those turns said.",
    {
      id: z.string().describe("Full session id from start_session / list_sessions (e.g. 'my-project-a1b2c3')"),
      wait_seconds: z.number().optional().describe("How long to wait if the session is still working (default 90, max 240). Pass 0 to check without waiting."),
    },
    async ({ id, wait_seconds }) => {
      try {
        validateId(id);
        const waitSeconds = Math.min(Math.max(wait_seconds ?? 90, 0), 240);
        const S = await stateDir();

        const opened = await openConversation(S, id);
        if (opened.error) return fail(opened.error);
        const { state } = opened;
        const sid = state.live?.sessionId || metaSessionId(state.meta);
        if (!sid) return fail(`Session "${id}" has no recorded conversation id, so its reply cannot be located.`);

        // No pending marker means nothing was sent through send_prompt, so the
        // turn of interest is whatever the session ran last — typically the
        // prompt it was started with.
        // The reply is read from where its turn started, however much the
        // session did after it, as long as it is still in that conversation.
        const pending = state.pending;
        const fromLine = pending?.sid === sid ? pending.fromLine : null;
        const result = await waitForReply(S, id, state.meta, pending?.at || null, { timeoutMs: waitSeconds * 1000, fromLine, sid });
        const notes = opened.resumed ? ["the session was not running, so it was resumed first"] : [];
        return formatOutcome(id, result, { url: state.url, waitedSeconds: waitSeconds, notes });
      } catch (err) {
        return fail(`get_reply error: ${err.message}`);
      }
    }
  );

  server.tool(
    "interrupt_session",
    "Interrupt what a Claude Code session on the remote server is doing right now - like the stop button: the main conversation's turn (Esc) and its background agents. " +
      "Use when the user says 'stop', 'cancel that', 'esc', 'abort what it is doing', 'stop the agents', or to dismiss a question, approval prompt or dialog that is blocking a session. " +
      "Background agents (sub-agents, teammates, workflows) are stopped with Claude Code's own shortcut (ctrl+x ctrl+k), which also stops the shells they started; the main conversation's background shells (a dev server, say) keep running, and the reply says which shells stopped and which are still running. " +
      "Side effects of that shortcut, as Claude Code does them: the queue of pending prompts is emptied, and Artifact comment auto-replies stay off for the rest of the session. " +
      "Pass `keep_background_agents: true` when the user only wants the current turn stopped ('stop that turn but let the agents finish'). " +
      "The session stays open and keeps its context, ready for the next `send_prompt`. To end the session itself, use `stop_session` (for good) or `disconnect_session` (resumable).",
    {
      id: z.string().describe("Full session id from start_session / list_sessions (e.g. 'my-project-a1b2c3')"),
      keep_background_agents: z.boolean().optional().describe("Stop only the main conversation's turn (or dialog) and leave background agents running. Default false: they are stopped too."),
    },
    async ({ id, keep_background_agents = false }) => {
      try {
        validateId(id);
        const S = await stateDir();
        const state = await readState(S, id);
        if (!state.alive) return fail(`Session "${id}" is not running, so there is nothing to interrupt.`);
        if (!state.live && startupDialog(state.pane)) {
          // Esc would answer it: on the trust dialog, it exits the session.
          return fail(dialogMessage(id, startupDialog(state.pane), { pane: state.pane }));
        }
        if (!state.live) {
          // No status file to go by: press Esc once, the one press that is always safe.
          await sshExec(`tmux send-keys -t rc-${id} Escape`);
          await sleep(1500);
          const pane = stripAnsi((await sshExec(`tmux capture-pane -p -S -60 -t rc-${id} 2>/dev/null; true`)).stdout);
          return ok(`Pressed Esc in session "${id}" (its status could not be read to confirm the effect).\n\nPane:\n${paneTail(pane)}`);
        }
        const a = state.activity;
        if (a.state === "idle") {
          return ok(
            `Session "${id}" is idle - there was nothing to interrupt.` +
            (state.live.status === "shell" ? " Its background shells were left running." : "")
          );
        }
        const done = [];
        let current = state;
        if (stillRunning(current)) {
          const r = await interruptTurn(S, id, current);
          if (!r.done) return fail(`Session "${id}" is still busy after pressing Esc.\n\nPane:\n${paneTail(r.state.pane)}`);
          current = r.state;
          if (r.assumed) {
            return ok(
              `Pressed Esc in session "${id}". It still reads busy, and its debug log does not say whether a turn is ` +
              `running, so no second Esc went out (on an idle prompt it would open the rewind menu).\n\nPane:\n${paneTail(current.pane)}`
            );
          }
          done.push(
            a.state === "waiting"
              ? `dismissed what it was waiting for (${state.live.waitingFor || "dialog open"}), with Esc`
              : `stopped the turn the main conversation was running${a.yielding ? " (it was waiting on its background work)" : a.notification ? " (one a background agent's notification opened)" : ""}, with Esc`
          );
        }
        const background = current.activity?.state === "background";
        if (background && keep_background_agents && !done.length) {
          return ok(
            `Session "${id}" only has ${agentsText(current.activity.agents)} running, kept as asked - nothing was ` +
            `interrupted. Its main conversation is free and takes the next \`send_prompt\`.`
          );
        }
        if (background && keep_background_agents) {
          return ok(
            `Interrupted session "${id}": ${done.join("; ")}. ${agentsText(current.activity.agents)} kept running, ` +
            `as asked; the main conversation is free and takes the next \`send_prompt\`.`
          );
        }
        if (background) {
          const agents = current.activity.agents;
          const r = await stopBackgroundAgents(S, id, current);
          const sideEffects =
            "as Claude Code does on that shortcut, it also emptied the queue of pending prompts and turned off " +
            "Artifact comment auto-replies for the rest of this session (until Claude Code restarts)";
          const shells = [
            r.ended.length
              ? `shells that ended during the stop (an agent's own shells stop with it): ${shellList(r.ended)}`
              : "no shell ended during the stop",
            r.survived.length ? `background shells still running: ${shellList(r.survived)}` : "no background shell is running",
          ];
          if (!r.stopped) {
            const why = r.gone
              ? "the session exited, or its status could no longer be read, during the stop"
              : r.prompted
                ? "a new prompt started a turn in the main conversation before the stop could be confirmed; that turn was left running"
                : `the session still reads busy after ${STOP_WAIT_MS / 1000}s`;
            return fail(
              `Session "${id}": ${done.length ? `${done.join("; ")}; then ` : ""}pressed ctrl+x ctrl+k twice to stop ` +
              `${agentsText(agents)}, but ${why}.\n- ${[...shells, sideEffects].join("\n- ")}\n\nPane:\n${paneTail(r.state.pane)}`
            );
          }
          done.push(
            `stopped ${agentsText(agents)} with Claude Code's own shortcut (ctrl+x ctrl+k, twice)` +
            (!r.notificationTurns
              ? ""
              : r.escaped
                ? `; a turn that the stop's notification opened did not end within ${NOTIFY_GRACE_MS / 1000}s, so it got an Esc`
                : "; the turn that the stop's notification opened ended on its own")
          );
          done.push(...shells, sideEffects);
        }
        return ok(`Interrupted session "${id}":\n- ${done.join("\n- ")}\n\nIt is idle now, with its context intact.`);
      } catch (err) {
        return fail(`interrupt_session error: ${err.message}`);
      }
    }
  );

  server.tool(
    "resume_session",
    "Bring back a conversational Claude Code session that is no longer running - typically because the dev server restarted, or the session was disconnected - with its full conversation, under the same id and URL (unarchived at claude.ai/code). " +
      "Use when the user asks to reopen / reconnect / revive / resume a session that `list_sessions` shows as not running. " +
      "`send_prompt` and `get_reply` already do this on their own, so this is for when the user only wants the session back.",
    {
      id: z.string().describe("Full session id from list_sessions (e.g. 'my-project-a1b2c3')"),
      bypass_permissions: z.boolean().optional().describe("Override the permission mode the session was started with. Omit to keep it. Only set it when the user explicitly asks."),
    },
    async ({ id, bypass_permissions }) => {
      try {
        validateId(id);
        const S = await stateDir();
        const state = await readState(S, id);
        if (!state.meta) return fail(`No session with id "${id}" to resume. Use list_sessions to see what exists.`);
        if (state.meta.mode !== "session") {
          return fail(`Session "${id}" is a Remote Control server, which has no conversation to resume. Start a new one with start_session.`);
        }
        if (state.alive && !state.live && startupDialog(state.pane)) {
          return fail(dialogMessage(id, startupDialog(state.pane), { pane: state.pane }));
        }
        if (state.alive) return ok(`Session "${id}" is already running.${state.url ? `\nSession URL: ${state.url}` : ""}`);

        const meta = bypass_permissions === undefined ? state.meta : { ...state.meta, bypass: bypass_permissions };
        const result = await resumeConversation(S, id, meta);
        if (result.error) return fail(`Could not resume session "${id}": ${result.error}.`);
        if (result.state === "exited") {
          return fail(`Session "${id}" exited right after resuming.\n\nLog:\n${logTail(result.log)}`);
        }
        if (result.state === "untrusted") return fail(untrustedMessage(id, result.dir, { resuming: true }));
        if (result.state === "dialog") return fail(dialogMessage(id, result.dialog, { pane: result.pane }));
        return ok(
          `Session resumed: ${id}\n` +
          `Project: ${metaDir(meta).slice(PROJECTS_BASE_DIR.length + 1)}  ·  mode: conversational` +
          (meta.bypass ? `  ·  bypass: on` : "") + `\n` +
          (result.url ? `Session URL: ${result.url}\n` : "") +
          `\nIt carries on the same conversation; drive it with \`send_prompt\` / \`get_reply\` as before.` +
          (result.state === "starting" ? `\n(still initialising - give it a few more seconds)` : "")
        );
      } catch (err) {
        return fail(`resume_session error: ${err.message}`);
      }
    }
  );

  server.tool(
    "list_sessions",
    "List the Claude Code sessions on the remote server: the running ones, with their URL, mode and whether they are working, idle or waiting for input (and since when), " +
      "and whether one that is working is only working in the background - background agents running while its main conversation is idle, or waiting on them, and accepts prompts - " +
      "and the conversational ones that are no longer running (disconnected, or after a dev server restart), which `send_prompt` / `get_reply` / `resume_session` pick up again. " +
      "`conversational` sessions are the ones `send_prompt` / `get_reply` can talk to. " +
      "Use when the user asks 'what sessions are running', 'do I have a session for X', before `start_session` to avoid duplicates, " +
      `or to look up the id of the session they want to send a prompt to. A session not active for more than ${SESSION_RETENTION_DAYS} days is closed for good, like stop_session: ` +
      "archived at claude.ai/code first, then removed from the list; one that cannot be archived stays listed as NOT archived, with its URL, until stop_session removes it.",
    {},
    async () => {
      try {
        const S = await stateDir();
        // A busy session may be busy only with background agents: what its
        // main conversation is doing is read for those alone.
        const { nonce, section } = sectionMarker();
        const remote =
          `for f in ${S}/*.meta; do [ -f "$f" ] || continue; id=$(basename "$f" .meta); ` +
          `m=$(base64 < "$f" | tr -d '\\n'); u=$(cat ${S}/"$id".url 2>/dev/null); ` +
          `if tmux has-session -t "rc-$id" 2>/dev/null; then ` +
          `P=$(tmux display -p -t "rc-$id" '#{pane_pid} #{session_created}' 2>/dev/null); ` +
          `J=$(cat ${CLAUDE_DIR}/sessions/"\${P%% *}".json 2>/dev/null); ` +
          `L=$(printf %s "$J" | base64 | tr -d '\\n'); C=; A=; ` +
          `[ -z "$L" ] && C=$(tmux capture-pane -p -S -40 -t "rc-$id" 2>/dev/null | base64 | tr -d '\\n'); ` +
          `case "$J" in *'"status":"busy"'*) A=$( { ${activitySections(S, '"$id"', section)} } | base64 | tr -d '\\n');; esac; ` +
          `echo "ON $id \${P:-- -} \${L:--} $m \${u:--} \${C:--} \${A:--}"; ` +
          `else sid=$(grep -o '"sessionId": *"[0-9a-f-]*"' "$f" | cut -d'"' -f4); t=; ` +
          `[ -n "$sid" ] && t=$(find ${CLAUDE_PROJECTS_DIR} -maxdepth 2 -name "$sid.jsonl" -printf '%T@\\n' 2>/dev/null | head -n 1); ` +
          `echo "OFF $id \${sid:--} \${t:-0} $m \${u:--}"; fi; done; ` +
          `tmux list-sessions -F '#{session_name}' 2>/dev/null | sed -n 's/^rc-/TMUX /p'`;
        const r = await sshExec(remote);

        const sessions = [];
        const known = new Set();
        const stale = [];
        const followed = [];
        const toExpire = [];
        const retentionMs = SESSION_RETENTION_DAYS * 86400000;
        for (const line of r.stdout.split("\n")) {
          const [kind, id, ...f] = line.trim().split(" ");
          if (!ID_RE.test(id || "")) continue;
          if (kind === "ON") {
            const [pid, created, liveB64, metaB64, url, paneB64, activityB64] = f;
            const live = parseLive(`${pid} ${created}`, fromB64(liveB64));
            const activity = live ? activityOf(live, splitSections(fromB64(activityB64), nonce)) : null;
            const meta = parseMeta(fromB64(metaB64));
            const moved = followConversation(meta, live);
            if (moved) followed.push(remoteWrite(`${S}/${id}.meta`, JSON.stringify(moved)));
            const dialog = live ? null : startupDialog(stripAnsi(fromB64(paneB64)));
            const sessionUrl = live?.url || (url !== "-" ? url : null);
            // Resumed to be closed when this server restarted halfway through: finish the job.
            const expiringFor = Date.now() - Date.parse(meta?.expiringSince || "");
            if (meta?.mode === "session" && expiringFor > 120000 && !expiring.has(id)) {
              toExpire.push({ id, state: { alive: true, meta, live, url: sessionUrl } });
            }
            sessions.push({ id, running: true, meta, live, activity, dialog, url: sessionUrl, expiring: Boolean(meta?.expiringSince) });
            known.add(id);
          } else if (kind === "OFF") {
            const [sid, mtime, metaB64, url] = f;
            const meta = parseMeta(fromB64(metaB64));
            const lastActive = parseFloat(mtime) * 1000;
            known.add(id);
            // Only a conversation whose transcript still exists can come back.
            // "No transcript" only counts when the lookup searched for the id
            // the record holds: files are deleted on it, so a record the shell
            // could not read is kept rather than taken for a dead one.
            const searched = sid === metaSessionId(meta);
            const recordUrl = url !== "-" ? url : null;
            const action = expiryAction({ meta, searched, lastActive, url: recordUrl, now: Date.now(), retentionMs });
            if (action === "forget") {
              stale.push(id);
              continue;
            }
            if (action === "close") toExpire.push({ id, state: { alive: false, meta, live: null, url: recordUrl } });
            sessions.push({
              id, running: false, meta, lastActive, url: recordUrl,
              expiring: action === "close", flagged: action === "flag",
            });
          } else if (kind === "TMUX" && !known.has(id)) {
            sessions.push({ id, running: true, meta: null, live: null, url: null });
          }
        }
        const upkeep = [...followed, ...stale.map((id) => `rm -f ${recordFiles(S, id)}`)];
        if (upkeep.length) await sshExec(`${upkeep.join("; ")}; true`);
        for (const { id, state } of toExpire) expireSession(S, id, state);
        const reports = expiredReports.splice(0);
        const closedNote = reports.length
          ? `Closed for good after ${SESSION_RETENTION_DAYS} days without activity:\n` +
            reports.map((x) => `• ${x.id}  -  ${x.line}`).join("\n") + "\n\n"
          : "";
        if (!sessions.length) return ok(`${closedNote}No sessions.`);

        sessions.sort((a, b) => (b.running - a.running) || ((b.lastActive || 0) - (a.lastActive || 0)));
        const body = sessions
          .map((s) => {
            const kind = s.meta?.mode === "session" ? "conversational" : s.meta?.mode === "server" ? "legacy remote-control server" : "no metadata";
            const idle = s.lastActive ? ` (last active ${ago(s.lastActive)} ago)` : "";
            const state = s.expiring
              ? `not active for more than ${SESSION_RETENTION_DAYS} days${idle}: being closed for good (archived at claude.ai/code first)`
              : s.flagged
                ? `not running${idle}, NOT archived at claude.ai/code (${flagReason(s.meta)}). ` +
                  `Archive it by hand${s.url ? " at the URL below" : " at https://claude.ai/code"}; stop_session removes it from this list`
                : s.running
                  ? (s.meta?.mode === "session" ? liveStatusText(s.live, s.dialog, Date.now(), s.activity) : "running")
                  : `${s.meta?.archivedAt ? "disconnected (archived at claude.ai/code)" : "not running"}${idle}, resumable`;
            return `• ${s.id}  -  ${kind} · ${state}${s.url ? `\n    ${s.url}` : ""}`;
          })
          .join("\n");
        const running = sessions.filter((s) => s.running).length;
        return ok(
          `${closedNote}Sessions (${running} running, ${sessions.length - running} not running):\n${body}` +
          (sessions.some((s) => s.meta?.mode === "session")
            ? `\n\nConversational sessions accept \`send_prompt\` / \`get_reply\`; ones that are not running are resumed automatically ` +
              `(which also unarchives them at claude.ai/code). \`stop_session\` closes one for good.`
            : "")
        );
      } catch (err) {
        return fail(`list_sessions error: ${err.message}`);
      }
    }
  );

  /**
   * Shared by stop_session and disconnect_session, which differ only in what
   * happens to the record here: both end the tmux session and the process,
   * leave no status file behind, and see the session archived at claude.ai/code.
   */
  async function closeSession(id, { keep }) {
    const S = await stateDir();
    if (expiring.has(id)) {
      return { error: `Session "${id}" is already being closed for good, because it was not active for ${SESSION_RETENTION_DAYS} days. list_sessions reports the outcome.` };
    }
    const state = await readState(S, id);
    if (!state.meta && !state.alive) return { error: `No session with id "${id}".` };
    if (keep && state.meta?.mode !== "session") {
      return {
        error: state.meta
          ? `Session "${id}" is a Remote Control server, which cannot be resumed - there is nothing to keep. Use stop_session.`
          : `Session "${id}" has no metadata (started by an older version of this server), so it cannot be resumed. Use stop_session.`,
      };
    }
    let closed;
    if (state.meta?.mode === "session") {
      const followed = followConversation(state.meta, state.live);
      if (followed) {
        state.meta = followed;
        await saveMeta(S, id, followed);
      }
      closed = await closeConversation(S, id, state);
    } else {
      closed = await closeServer(S, id, state);
    }
    if (keep) {
      // A resume while closing rewrote the record (a later conversation, say): build on that one.
      const current = parseMeta((await sshExec(`cat ${S}/${id}.meta 2>/dev/null; true`)).stdout) || state.meta;
      const meta = { ...current };
      delete meta.expiringSince;
      if (closed.archive?.archived) {
        meta.archivedAt = new Date().toISOString();
        delete meta.archiveFailed;
      } else {
        delete meta.archivedAt;
      }
      await sshExec(`${remoteWrite(`${S}/${id}.meta`, JSON.stringify(meta))}; rm -f ${S}/${id}.send ${S}/${id}.prompt ${S}/${id}.debug`);
    } else {
      await sshExec(`rm -f ${recordFiles(S, id)}`);
    }
    return { closed, wasRunning: state.alive };
  }

  /** The reply of stop_session / disconnect_session: what was done, and anything that did not go to plan. */
  function closeReply(id, { closed, wasRunning }, { keep }) {
    const lines = [
      wasRunning ? `Session "${id}" ended: its process and tmux session are gone.` : `Session "${id}" was not running.`,
      archiveLine(closed),
      keep
        ? "It stays in list_sessions: resume_session, send_prompt or get_reply bring it back, unarchived, under the same URL."
        : "It is removed from this server's list.",
    ];
    if (closed.notes.length) lines.push(`(${closed.notes.join("; ")})`);
    if (!closed.ended) lines.push(`Its tmux session or process could not be confirmed gone: check rc-${id} on the server.`);
    const text = lines.join("\n");
    const failed = !closed.ended || (!closed.archive?.archived && !closed.neverConnected && !closed.notRunning);
    return failed ? fail(text) : ok(text);
  }

  server.tool(
    "stop_session",
    "Close a Claude Code session for good, by its full id: ends its process and tmux session, archives it at claude.ai/code, and removes it from `list_sessions`, so it can no longer be resumed from here. " +
      "Use when the user says close / end / finish / terminate / archive / get rid of a session. " +
      "A session that is no longer running is briefly resumed and ended again so that it is archived too. " +
      "Any turn in progress is lost. Confirm with the user before calling unless they explicitly named the id. " +
      "To end the process but keep the session resumable, use `disconnect_session`; to only stop what the session is doing, use `interrupt_session`. " +
      "Use `list_sessions` to look up the id if the user only referenced the session by name.",
    {
      id: z.string().describe("Full session id as returned by start_session / list_sessions (e.g. 'my-project-a1b2c3')"),
      forget: z.boolean().optional().describe("Deprecated and ignored: stop_session now always removes the session from list_sessions. It will be removed in the next version."),
    },
    async ({ id }) => {
      try {
        validateId(id);
        const r = await closeSession(id, { keep: false });
        if (r.error) return fail(r.error);
        return closeReply(id, r, { keep: false });
      } catch (err) {
        return fail(`stop_session error: ${err.message}`);
      }
    }
  );

  server.tool(
    "disconnect_session",
    "Disconnect a conversational Claude Code session, by its full id, while keeping it resumable: ends its process and tmux session, and the session is archived at claude.ai/code, " +
      "but it stays in `list_sessions` and `resume_session` / `send_prompt` / `get_reply` bring it back - unarchived, same conversation, same URL. " +
      "Use when the user wants to pause / suspend / disconnect / park a session to pick it up later. " +
      "Any turn in progress is lost. Confirm with the user before calling unless they explicitly named the id. " +
      "To close a session for good, use `stop_session`.",
    {
      id: z.string().describe("Full session id as returned by start_session / list_sessions (e.g. 'my-project-a1b2c3')"),
    },
    async ({ id }) => {
      try {
        validateId(id);
        const r = await closeSession(id, { keep: true });
        if (r.error) return fail(r.error);
        return closeReply(id, r, { keep: true });
      } catch (err) {
        return fail(`disconnect_session error: ${err.message}`);
      }
    }
  );

  server.tool(
    "list_projects",
    "List the project directories available on the remote server (only those containing a .git or .claude entry). " +
      "Call this before `start_session` whenever the user-supplied project name is ambiguous, abbreviated, or you would otherwise be guessing the `path`. " +
      "The returned names are the exact values to pass as `path`.",
    {},
    async () => {
      try {
        const remote =
          `for d in "${PROJECTS_BASE_DIR}"/*/; do [ -d "$d" ] || continue; ` +
          `if [ -e "$d/.git" ] || [ -e "$d/.claude" ]; then basename "$d"; fi; done`;
        const r = await sshExec(remote);
        const projects = r.stdout.split("\n").map((l) => l.trim()).filter(Boolean).sort();
        if (!projects.length) return ok(`No projects found under ${PROJECTS_BASE_DIR}.`);
        return ok(`Projects (${projects.length}):\n${projects.map((p) => `• ${p}`).join("\n")}`);
      } catch (err) {
        return fail(`list_projects error: ${err.message}`);
      }
    }
  );

  return server;
}

// --- Express App ---

const tokenStore = new TokenStore(TOKEN_STORE_PATH);
const provider = new OAuthProvider(tokenStore);
const app = express();
app.set("trust proxy", 1);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use((req, _res, next) => {
  console.log(`[http] ${req.method} ${req.path}`);
  next();
});

app.get("/health", (_, res) => res.json({ ok: true, version: VERSION }));

const issuerUrl = new URL(SERVER_URL);
app.use(mcpAuthRouter({
  provider,
  issuerUrl,
  scopesSupported: ["mcp:tools"],
}));

const transports = new Map();

/**
 * Sessions live in memory, so a restart forgets every one of them while the
 * clients still hold their ids. The spec's answer is 404, which tells a
 * client to initialize a new session. Handing the request to a fresh
 * transport instead gets a 400 "Server not initialized", and a claude.ai chat
 * that was open across the restart then fails its tool calls outright.
 */
const unknownSession = (res) =>
  res.status(404).json({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });

const authMiddleware = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    res.status(401).set("WWW-Authenticate", 'Bearer error="invalid_token"').json({ error: "Missing token" });
    return;
  }
  try {
    req.auth = await provider.verifyAccessToken(authHeader.slice(7));
    next();
  } catch (err) {
    res.status(401).set("WWW-Authenticate", 'Bearer error="invalid_token"').json({ error: err.message });
  }
};

app.post("/mcp", authMiddleware, async (req, res) => {
  try {
    const sessionId = req.headers["mcp-session-id"];
    if (sessionId && transports.has(sessionId)) {
      await transports.get(sessionId).handleRequest(req, res, req.body);
    } else if (sessionId) {
      unknownSession(res);
    } else {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
      });
      transport.onclose = () => {
        if (transport.sessionId) transports.delete(transport.sessionId);
      };
      const server = createMcpServer();
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      if (transport.sessionId) {
        transports.set(transport.sessionId, transport);
        console.log(`[mcp] new session: ${transport.sessionId}`);
      }
    }
  } catch (err) {
    console.error(`[mcp] POST error: ${err.message}\n${err.stack}`);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

app.get("/mcp", authMiddleware, async (req, res) => {
  const sessionId = req.headers["mcp-session-id"];
  if (!sessionId) return res.status(400).json({ error: "Missing session ID" });
  if (!transports.has(sessionId)) return unknownSession(res);
  await transports.get(sessionId).handleRequest(req, res);
});

app.delete("/mcp", authMiddleware, async (req, res) => {
  const sessionId = req.headers["mcp-session-id"];
  if (sessionId && transports.has(sessionId)) {
    await transports.get(sessionId).handleRequest(req, res);
    transports.delete(sessionId);
  } else {
    res.status(404).json({ error: "Session not found" });
  }
});

if (IS_MAIN) app.listen(PORT, "0.0.0.0", () => {
  console.log(`claude-code-rc-mcp listening on :${PORT}`);
  console.log(`OAuth issuer:        ${SERVER_URL}`);
  console.log(`OAuth client_id:     ${FIXED_CLIENT_ID}`);
  console.log(`OAuth client_secret: ${FIXED_CLIENT_SECRET}`);
  console.log(`MCP endpoint:        ${SERVER_URL}/mcp (Streamable HTTP)`);
  console.log(`SSH target:          ${SSH_USER}@${SSH_HOST}:${SSH_PORT}`);
  console.log(`Projects base dir:   ${PROJECTS_BASE_DIR}`);
});

// For the tests: the parts that need neither SSH nor a running server.
export {
  stripAnsi, extractSessionUrl, parseLive, parseJsonl, turnAfter, outcomeOf,
  startupDialog, TRUST_YES_SELECTED_RE, dialogMessage, untrustedMessage, trustedBy,
  archiveOutcome, serverArchiveOutcome, bridgeConnected, archiveLine, formatOutcome,
  expiryAction, flagReason, ago, liveStatusText,
  parseEngine, mainActivity, afterNotes, parseShells, parsePending, restoredDraft, clearDraftPairs,
  stillRunning, activitySections, activityOf, sectionMarker, splitSections, readPage,
  waitForReply, setExecForTests, parseYield, waitingInYield,
};
