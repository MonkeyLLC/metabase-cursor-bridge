import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { Agent } from "@cursor/sdk";
import { config, cursorEnabled } from "../config.js";
import { MetabaseClient, type MetabaseAuth } from "../metabase-client.js";
import type { SseWriter } from "../sse/aisdk.js";
import {
  buildMetabaseCustomTools,
  profileSystemPrompt,
} from "../tools/metabase-tools.js";

export type AgentRequest = {
  message: string;
  profileId: string;
  conversationId: string;
  context?: unknown;
  auth: MetabaseAuth;
  assistantMessageId?: string;
  userMessageId?: string;
  signal?: AbortSignal;
};

function summarizeContext(context: unknown): string {
  if (!context || typeof context !== "object") return "";
  try {
    const raw = JSON.stringify(context);
    return raw.length > 6000 ? `${raw.slice(0, 6000)}…` : raw;
  } catch {
    return "";
  }
}

async function runMockAgent(req: AgentRequest, sse: SseWriter): Promise<void> {
  const client = new MetabaseClient(config.metabaseUrl, req.auth);
  const tools = buildMetabaseCustomTools(client);
  const messageId = sse.startMessage({
    messageId: req.assistantMessageId,
    userMessageId: req.userMessageId,
  });

  sse.text(
    `[mock] Cursor bridge is running without CURSOR_API_KEY. Conversation ${req.conversationId}, profile ${req.profileId}, messageId ${messageId}.\n`,
  );

  try {
    const user = await client.currentUser();
    sse.text(`Signed in as ${user.common_name ?? user.email}. `);
  } catch (err) {
    sse.text(
      `Could not read /api/user/current (${err instanceof Error ? err.message : String(err)}). `,
    );
  }

  const toolCallId = randomUUID();
  sse.toolStart(toolCallId, "list_databases");
  sse.toolInput(toolCallId, "list_databases", {});
  try {
    const out = await tools.list_databases.execute({});
    sse.toolOutput(toolCallId, out);
    sse.text(`Found databases: ${JSON.stringify(out)}. `);
  } catch (err) {
    sse.toolError(
      toolCallId,
      err instanceof Error ? err.message : String(err),
    );
  }

  if (req.profileId === "sql") {
    const sqlToolId = randomUUID();
    const demoSql =
      "SELECT 1 AS ok -- replace with a real query after setting CURSOR_API_KEY";
    sse.toolStart(sqlToolId, "propose_sql_edit");
    sse.toolInput(sqlToolId, "propose_sql_edit", {
      buffer_id: "qb",
      sql: demoSql,
    });
    const proposed = await tools.propose_sql_edit.execute({
      buffer_id: "qb",
      sql: demoSql,
      explanation: "Mock SQL proposal from bridge",
    });
    sse.toolOutput(sqlToolId, proposed);
    sse.data("code_edit", {
      buffer_id: "qb",
      mode: "rewrite",
      value: demoSql,
    });
  }

  sse.text(
    "Set CURSOR_API_KEY and restart the bridge to use the real Cursor agent.",
  );
  sse.finish("stop");
  sse.done();
}

/** Cursor wraps customTools as MCP: result is often {status,value} or {content,structuredContent}. */
function unwrapToolResult(output: unknown): unknown {
  if (!output || typeof output !== "object") return output;
  const o = output as Record<string, unknown>;

  if (o.status === "success" && "value" in o) {
    return unwrapToolResult(o.value);
  }
  if (o.structuredContent && typeof o.structuredContent === "object") {
    return o.structuredContent;
  }
  if (Array.isArray(o.content)) {
    for (const item of o.content) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const text =
        typeof row.text === "string"
          ? row.text
          : row.text &&
              typeof row.text === "object" &&
              typeof (row.text as { text?: unknown }).text === "string"
            ? (row.text as { text: string }).text
            : typeof row.type === "string" &&
                row.type === "text" &&
                typeof row.text === "string"
              ? row.text
              : null;
      if (text) {
        try {
          return JSON.parse(text);
        } catch {
          /* keep scanning */
        }
      }
    }
  }
  if (typeof o.kind === "string") return o;
  return output;
}

function resolveStreamToolName(name: string, args: unknown): string {
  if (name && name !== "mcp" && name !== "CallMcpTool") return name;
  if (args && typeof args === "object") {
    const a = args as Record<string, unknown>;
    if (typeof a.toolName === "string" && a.toolName) return a.toolName;
    if (typeof a.name === "string" && a.name) return a.name;
    const nested = a.args;
    if (nested && typeof nested === "object") {
      const n = nested as Record<string, unknown>;
      if (typeof n.toolName === "string" && n.toolName) return n.toolName;
    }
  }
  return name;
}

function applySideEffects(
  toolName: string,
  output: unknown,
  sse: SseWriter,
  emittedUiParts: Set<string>,
  toolCallId?: string,
): void {
  const unwrapped = unwrapToolResult(output);
  if (!unwrapped || typeof unwrapped !== "object") return;
  const obj = unwrapped as Record<string, unknown>;
  const name = toolName.includes("show_chart")
    ? "show_chart"
    : toolName.includes("propose_sql_edit")
      ? "propose_sql_edit"
      : toolName.includes("navigate_to")
        ? "navigate_to"
        : toolName;

  if (name === "propose_sql_edit" || obj.kind === "code_edit") {
    const value = typeof obj.value === "string" ? obj.value : "";
    const bufferId = typeof obj.buffer_id === "string" ? obj.buffer_id : "qb";
    const dedupe = `code_edit:${bufferId}:${value}`;
    if (!emittedUiParts.has(dedupe)) {
      emittedUiParts.add(dedupe);
      sse.data("code_edit", {
        buffer_id: bufferId,
        mode: typeof obj.mode === "string" ? obj.mode : "rewrite",
        value,
      });
    }
  }
  if (name === "navigate_to" || obj.kind === "navigate_to") {
    if (typeof obj.path === "string" && obj.path) {
      const dedupe = `navigate_to:${obj.path}`;
      if (!emittedUiParts.has(dedupe)) {
        emittedUiParts.add(dedupe);
        sse.data("navigate_to", obj.path);
      }
    }
  }
  // Native Metabot streams create_chart as data-generated_entity; FE renders MetabotInlineChart.
  if (name === "show_chart" || obj.kind === "generated_entity") {
    const entity = obj.entity;
    if (
      entity &&
      typeof entity === "object" &&
      (entity as { type?: string }).type === "card"
    ) {
      const entityId = String((entity as { id?: string }).id ?? "");
      const dedupe = `generated_entity:${entityId || toolCallId || JSON.stringify(entity).slice(0, 120)}`;
      if (emittedUiParts.has(dedupe)) return;
      emittedUiParts.add(dedupe);
      const payload = {
        ...(entity as Record<string, unknown>),
        ...(toolCallId ? { tool_call_id: toolCallId } : {}),
      };
      console.log("[agent] emit data-generated_entity", {
        id: (entity as { id?: string }).id,
        display: (entity as { display?: string }).display,
        title: (entity as { title?: string }).title,
      });
      sse.data("generated_entity", payload);
    } else {
      console.warn("[agent] show_chart result missing card entity", {
        toolName,
        keys: Object.keys(obj),
      });
    }
  }
}

async function runCursorAgent(req: AgentRequest, sse: SseWriter): Promise<void> {
  mkdirSync(config.workspaceDir, { recursive: true });
  const client = new MetabaseClient(config.metabaseUrl, req.auth);
  // Emit UI side-effects inside execute(): Cursor wraps customTools as MCP and
  // stream `event.result` is nested, so waiting only on stream events misses charts.
  const emittedUiParts = new Set<string>();
  const customTools = buildMetabaseCustomTools(client, (name, output, toolCallId) => {
    applySideEffects(name, output, sse, emittedUiParts, toolCallId);
  });

  sse.startMessage({
    messageId: req.assistantMessageId,
    userMessageId: req.userMessageId,
  });

  const contextBlock = summarizeContext(req.context);
  // This account may not allow custom systemPrompt — put instructions in the user turn.
  const userPrompt = [
    profileSystemPrompt(req.profileId),
    "",
    "User request:",
    req.message,
    contextBlock
      ? `\n<metabase_context>\n${contextBlock}\n</metabase_context>`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  console.log("[agent] creating Cursor local agent", {
    model: config.cursorModel,
    profileId: req.profileId,
    conversationId: req.conversationId,
  });

  let agent;
  try {
    agent = await Agent.create({
      apiKey: config.cursorApiKey,
      model: { id: config.cursorModel },
      // Keep MCP capability so customTools are offered; block host coding tools.
      tools: ["mcp"],
      disallowedTools: ["shell", "edit", "read", "grep", "glob", "ls", "task"],
      local: {
        cwd: config.workspaceDir,
        // customTools shape matches SDKCustomTool; cast keeps our lighter local type.
        customTools: customTools as never,
      },
    });
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    console.error("[agent] Agent.create failed", text);
    sse.error(`Cursor Agent.create failed: ${text}`);
    sse.finish("error");
    sse.done();
    return;
  }

  console.log("[agent] send()", { agentId: agent.agentId });
  const run = await agent.send(userPrompt);
  if (req.signal) {
    const onAbort = () => {
      console.warn("[agent] abort → run.cancel()");
      void run.cancel();
    };
    if (req.signal.aborted) onAbort();
    else req.signal.addEventListener("abort", onAbort, { once: true });
  }

  const seenToolStarts = new Set<string>();

  for await (const event of run.stream()) {
    if (req.signal?.aborted) break;
    switch (event.type) {
      case "assistant": {
        for (const block of event.message.content) {
          if (block.type === "text") {
            sse.text(block.text);
          }
          if (block.type === "tool_use") {
            if (!seenToolStarts.has(block.id)) {
              seenToolStarts.add(block.id);
              sse.toolStart(block.id, block.name);
              sse.toolInput(block.id, block.name, block.input);
            }
          }
        }
        break;
      }
      case "tool_call": {
        const id = event.call_id || randomUUID();
        const toolName = resolveStreamToolName(event.name, event.args);
        if (!seenToolStarts.has(id)) {
          seenToolStarts.add(id);
          sse.toolStart(id, toolName);
          if (event.args !== undefined) {
            sse.toolInput(id, toolName, event.args);
          }
        }
        if (event.status === "completed") {
          console.log("[agent] tool_call completed", {
            name: event.name,
            resolved: toolName,
            call_id: id,
          });
          sse.toolOutput(id, event.result ?? {});
          // Backup path if execute-hook missed (deduped by emittedUiParts).
          applySideEffects(toolName, event.result, sse, emittedUiParts, id);
        } else if (event.status === "error") {
          sse.toolError(
            id,
            typeof event.result === "string"
              ? event.result
              : JSON.stringify(event.result ?? "tool error"),
          );
        }
        break;
      }
      default:
        break;
    }
  }

  const result = await run.wait();
  if (result.status === "cancelled") {
    sse.error("Cancelled");
    sse.finish("other");
  } else if (result.status === "error") {
    const errText =
      result.error?.message ??
      (typeof result.error === "string" ? result.error : "Cursor agent failed");
    sse.error(errText);
    sse.finish("error");
  } else {
    sse.finish("stop");
  }
  sse.done();

  await agent[Symbol.asyncDispose]();
}

export async function runAgentTurn(
  req: AgentRequest,
  sse: SseWriter,
): Promise<void> {
  if (!cursorEnabled()) {
    if (!config.allowMock) {
      sse.startMessage({
        messageId: req.assistantMessageId,
        userMessageId: req.userMessageId,
      });
      sse.error("CURSOR_API_KEY is not configured");
      sse.finish("error");
      sse.done();
      return;
    }
    await runMockAgent(req, sse);
    return;
  }
  await runCursorAgent(req, sse);
}
