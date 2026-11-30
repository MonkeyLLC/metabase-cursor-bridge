import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Keys that must follow the project `.env` (shell leftovers often stale after key rotation). */
const ENV_FILE_WINS = new Set([
  "CURSOR_API_KEY",
  "AGENT_API_KEY",
  "CURSOR_MODEL",
  "AGENT_MODEL",
]);

/** Load local `.env` into process.env (no dotenv dep). API keys in `.env` override the shell. */
function loadDotEnv(filePath = resolve(process.cwd(), ".env")): void {
  if (!existsSync(filePath)) return;
  for (const raw of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (ENV_FILE_WINS.has(key) || process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadDotEnv();

function resolveCursorApiKey(): { key: string; source: string } {
  // Use || (not ??) so empty AGENT_API_KEY in .env does not block CURSOR_API_KEY.
  // Prefer CURSOR_API_KEY on self-hosted; fall back to AGENT_API_KEY (Cursor app hosting
  // reserves CURSOR_* names).
  const cursor = (process.env.CURSOR_API_KEY ?? "").trim();
  const agent = (process.env.AGENT_API_KEY ?? "").trim();
  if (cursor) return { key: cursor, source: "CURSOR_API_KEY" };
  if (agent) return { key: agent, source: "AGENT_API_KEY" };
  return { key: "", source: "none" };
}

const resolvedKey = resolveCursorApiKey();

export const config = {
  port: Number(process.env.BRIDGE_PORT ?? 3100),
  proxyPort: Number(process.env.PROXY_PORT ?? 3001),
  metabaseUrl: (process.env.MB_URL ?? "http://127.0.0.1:3000").replace(
    /\/$/,
    "",
  ),
  cursorApiKey: resolvedKey.key,
  cursorApiKeySource: resolvedKey.source,
  cursorModel: (
    process.env.AGENT_MODEL ||
    process.env.CURSOR_MODEL ||
    "composer-2.5"
  ).trim(),
  /** When no API key, stream a deterministic mock agent (sample mode). */
  allowMock: process.env.BRIDGE_ALLOW_MOCK !== "0",
  workspaceDir:
    process.env.BRIDGE_WORKSPACE_DIR ??
    "/tmp/metabase-cursor-bridge-workspace",
};

export function cursorEnabled(): boolean {
  return Boolean(config.cursorApiKey);
}

/** Safe fingerprint for logs (never the full secret). */
export function cursorApiKeyFingerprint(): string {
  const k = config.cursorApiKey;
  if (!k) return "(none)";
  if (k.length <= 12) return `${k.slice(0, 4)}…`;
  return `${k.slice(0, 8)}…${k.slice(-4)}`;
}
