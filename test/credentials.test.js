// The OAuth client credentials: credentials.js prints them, and the server
// never writes them to its output, whatever it is asked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const SECRET = "test";
// The derivation as connectors already hold it: a change here unlinks every connector.
const sha = (s) => createHash("sha256").update(s).digest("hex");
const ID = sha(`${SECRET}:client_id`).slice(0, 36);
const CLIENT_SECRET = sha(`${SECRET}:client_secret`);
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

const credentialsScript = (args, env) =>
  execFileSync(process.execPath, [...args, "credentials.js"], {
    cwd: ROOT, encoding: "utf-8", env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
const parseCredentials = (out) => ({
  id: out.match(/^client_id: +(\S+)$/m)?.[1],
  secret: out.match(/^client_secret: +(\S+)$/m)?.[1],
});

test("credentials.js prints the client_id and client_secret derived from MCP_SECRET in its environment", () => {
  assert.deepEqual(parseCredentials(credentialsScript([], { MCP_SECRET: SECRET })), { id: ID, secret: CLIENT_SECRET });
  // The local form, with the secret read from an env file.
  const dir = mkdtempSync(join(tmpdir(), "rc-mcp-cred-"));
  try {
    writeFileSync(join(dir, ".env"), `MCP_SECRET=${SECRET}\n`);
    assert.deepEqual(parseCredentials(credentialsScript([`--env-file=${join(dir, ".env")}`], {})), { id: ID, secret: CLIENT_SECRET });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("credentials.js without MCP_SECRET fails and prints nothing on stdout", () => {
  let err;
  try {
    credentialsScript([], {});
  } catch (e) {
    err = e;
  }
  assert.ok(err, "it exits non-zero");
  assert.equal(err.stdout, "");
  assert.match(err.stderr, /MCP_SECRET/);
});

/** The server as a process, with a dummy MCP_SECRET; resolves once it listens, with its port and its output so far. */
function startServer(tokenStore) {
  const child = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH, PORT: "0", MCP_SECRET: SECRET, SERVER_URL: "http://localhost",
      SSH_HOST: "127.0.0.1", SSH_USER: "nobody", PROJECTS_BASE_DIR: "/nonexistent",
      SSH_PRIVATE_KEY: "-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----",
      TOKEN_STORE_PATH: tokenStore, REMOTE_STATE_DIR: "/nonexistent/state",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const server = { child, output: "" };
  child.stdout.on("data", (d) => { server.output += d; });
  child.stderr.on("data", (d) => { server.output += d; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the server did not start within 10s")), 10000);
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`the server exited with ${code}`)); });
    child.stdout.on("data", () => {
      const m = server.output.match(/listening on :(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve({ ...server, port: Number(m[1]), output: () => server.output });
      }
    });
  });
}

const stop = (child) => new Promise((resolve) => {
  if (child.exitCode !== null || child.signalCode !== null) return resolve();
  child.removeAllListeners("exit");
  child.on("exit", resolve);
  child.kill();
});

/**
 * Assertions that never quote the output, which they are about. A JSON parse
 * error quotes 8 characters of the body after the place it fails, so a prefix
 * of that length counts as a leak too.
 */
function assertNoCredentials(output, where) {
  for (const [name, value] of [["client_id", ID], ["client_secret", CLIENT_SECRET]]) {
    assert.ok(!output.includes(value.slice(0, 8)), `the ${name}, or its start, is in the server's output (${where})`);
  }
}

test("the server writes neither client credential to its output: startup, OAuth flow, errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rc-mcp-cred-"));
  const tokenStore = join(dir, "tokens.json");
  // A token store that no longer parses, holding the client id: its load error must not quote it.
  writeFileSync(tokenStore, `{"tokens":{"t":{"clientId":x"${ID}"}}}`);
  let server;
  try {
    server = await startServer(tokenStore);
    const base = `http://127.0.0.1:${server.port}`;

    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authorize = (clientId) => fetch(`${base}/authorize?${new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge,
      code_challenge_method: "S256", state: "s",
    })}`, { redirect: "manual" });
    const form = (path, fields) => fetch(`${base}${path}`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields),
    });

    // The credentials the script prints are the ones the server accepts.
    const printed = parseCredentials(credentialsScript([], { MCP_SECRET: SECRET }));
    const auth = await authorize(printed.id);
    assert.equal(auth.status, 302);
    const code = new URL(auth.headers.get("location")).searchParams.get("code");
    assert.ok(code);
    const token = await form("/token", {
      grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT,
      client_id: printed.id, client_secret: printed.secret,
    });
    assert.equal(token.status, 200);
    const { access_token: accessToken, refresh_token: refreshToken } = await token.json();
    assert.ok(accessToken && refreshToken);
    const refreshed = await form("/token", {
      grant_type: "refresh_token", refresh_token: refreshToken, client_id: printed.id, client_secret: printed.secret,
    });
    assert.equal(refreshed.status, 200);
    const revoke = await form("/revoke", { token: accessToken, client_id: printed.id, client_secret: printed.secret });
    assert.equal(revoke.status, 200);

    // Refusals and broken requests, each with the credentials in it.
    assert.equal((await authorize(`${printed.id}x`)).status, 400);
    const wrong = await form("/token", {
      grant_type: "authorization_code", code: "nope", code_verifier: verifier, redirect_uri: REDIRECT,
      client_id: printed.id, client_secret: `${printed.secret}x`,
    });
    assert.ok(wrong.status >= 400 && wrong.status < 500, String(wrong.status));
    const badCode = await form("/token", {
      grant_type: "authorization_code", code: "nope", code_verifier: verifier, redirect_uri: REDIRECT,
      client_id: printed.id, client_secret: printed.secret,
    });
    // The SDK answers an error the provider throws with a 500.
    assert.ok(badCode.status >= 400, String(badCode.status));
    // A body parser's error message quotes the body, here the start of each credential.
    for (const body of [`{"client_id":x"${printed.id}"}`, `{"client_id":"${printed.id}","client_secret":x"${printed.secret}"}`]) {
      const broken = await fetch(`${base}/token`, { method: "POST", headers: { "content-type": "application/json" }, body });
      assert.equal(broken.status, 400);
      assert.doesNotMatch(await broken.text(), /client_secret|client_id|x"/);
    }
    const mcp = await fetch(`${base}/mcp`, {
      method: "POST", headers: { authorization: `Bearer ${CLIENT_SECRET}`, "content-type": "application/json" }, body: "{}",
    });
    assert.equal(mcp.status, 401);

    // Let the last lines reach the pipe before the process goes.
    await new Promise((r) => setTimeout(r, 200));
    await stop(server.child);
    assertNoCredentials(server.output(), "the whole run");
    // The output itself is never quoted, here either.
    assert.ok(/node credentials\.js/.test(server.output()), "the banner says how to get the credentials");
    assert.ok(/\[oauth\] authorize/.test(server.output()), "the OAuth flow is still logged");
    assert.ok(/\[tokenstore\] Failed to load .*: SyntaxError, starting fresh/.test(server.output()), "the broken token store is reported");
    assert.ok(/\[http\] POST \/token: 400 entity\.parse\.failed/.test(server.output()), "the broken body is reported");
  } finally {
    if (server) await stop(server.child);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the error handler logs type or name and code, never the message or stack, and drops a started reply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rc-mcp-cred-"));
  process.env.TOKEN_STORE_PATH = join(dir, "tokens.json");
  const { httpErrorHandler } = await import("../server.js");
  const logged = [];
  const original = console.error;
  console.error = (...a) => logged.push(a.join(" "));
  try {
    const quoting = (extra) => Object.assign(new Error(`bad body {"client_secret":"${CLIENT_SECRET}"} for ${ID}`), extra);
    const run = (err, headersSent) => {
      const calls = { json: null, status: null, destroyed: false, next: false };
      const res = { headersSent, status(s) { calls.status = s; return this; }, json(b) { calls.json = b; } };
      const req = { method: "POST", path: "/token", socket: { destroy() { calls.destroyed = true; } } };
      httpErrorHandler(err, req, res, () => { calls.next = true; });
      return calls;
    };
    const plain = run(quoting({ type: "entity.parse.failed", status: 400 }), false);
    assert.deepEqual([plain.status, plain.json], [400, { error: "invalid_request" }]);
    const coded = run(quoting({ name: "Error", code: "ECONNRESET" }), false);
    assert.equal(coded.status, 500);
    const started = run(quoting({ type: "request.aborted", code: "ECONNABORTED", status: 400 }), true);
    assert.deepEqual([started.destroyed, started.next, started.status], [true, false, null]);
    assert.deepEqual(logged, [
      "[http] POST /token: 400 entity.parse.failed",
      "[http] POST /token: 500 Error ECONNRESET",
      "[http] POST /token: 400 request.aborted ECONNABORTED",
    ]);
    assertNoCredentials(logged.join("\n"), "the handler's log");
  } finally {
    console.error = original;
    rmSync(dir, { recursive: true, force: true });
  }
});
