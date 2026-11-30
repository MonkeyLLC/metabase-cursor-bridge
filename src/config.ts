import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Load local `.env` into process.env when keys are not already set (no dotenv dep). */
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
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadDotEnv();

export const config = {
  port: Number(process.env.BRIDGE_PORT ?? 3100),
  proxyPort: Number(process.env.PROXY_PORT ?? 3001),
  metabaseUrl: (process.env.MB_URL ?? "http://127.0.0.1:3000").replace(
    /\/$/,
    "",
  ),
  // Prefer AGENT_API_KEY for Cursor hosting (CURSOR_* env names are reserved there).
  // Local .env may still use CURSOR_API_KEY.
  cursorApiKey:
    process.env.AGENT_API_KEY ?? process.env.CURSOR_API_KEY ?? "",
  cursorModel:
    process.env.AGENT_MODEL ?? process.env.CURSOR_MODEL ?? "composer-2.5",
  /** When no API key, stream a deterministic mock agent (sample mode). */
  allowMock: process.env.BRIDGE_ALLOW_MOCK !== "0",
  workspaceDir:
    process.env.BRIDGE_WORKSPACE_DIR ??
    "/tmp/metabase-cursor-bridge-workspace",
};

export function cursorEnabled(): boolean {
  return Boolean(config.cursorApiKey);
}
