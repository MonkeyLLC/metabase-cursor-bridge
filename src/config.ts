export const config = {
  port: Number(process.env.BRIDGE_PORT ?? 3100),
  proxyPort: Number(process.env.PROXY_PORT ?? 3001),
  metabaseUrl: (process.env.MB_URL ?? "http://127.0.0.1:3000").replace(
    /\/$/,
    "",
  ),
  cursorApiKey: process.env.CURSOR_API_KEY ?? "",
  cursorModel: process.env.CURSOR_MODEL ?? "composer-2.5",
  /** When no CURSOR_API_KEY, stream a deterministic mock agent. */
  allowMock: process.env.BRIDGE_ALLOW_MOCK !== "0",
  workspaceDir:
    process.env.BRIDGE_WORKSPACE_DIR ??
    "/tmp/metabase-cursor-bridge-workspace",
};

export function cursorEnabled(): boolean {
  return Boolean(config.cursorApiKey);
}
