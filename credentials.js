// The OAuth client credentials, derived from MCP_SECRET. The server uses them
// and never logs them. Run as a script, this prints them, for the connector's
// settings: `node credentials.js` where MCP_SECRET is in the environment (the
// server's container), or `node --env-file=.env credentials.js`.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** The client_id and client_secret of the one OAuth client. Changing this unlinks every connector. */
export function clientCredentials(secret) {
  const hash = (label) => createHash("sha256").update(`${secret}:${label}`).digest("hex");
  return { clientId: hash("client_id").slice(0, 36), clientSecret: hash("client_secret") };
}

const IS_MAIN = Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;

if (IS_MAIN) {
  const secret = process.env.MCP_SECRET;
  if (!secret) {
    console.error("Error: MCP_SECRET is not set");
    process.exit(1);
  }
  const { clientId, clientSecret } = clientCredentials(secret);
  process.stdout.write(`client_id:     ${clientId}\nclient_secret: ${clientSecret}\n`);
}
