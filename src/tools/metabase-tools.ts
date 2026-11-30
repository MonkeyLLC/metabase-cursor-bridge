import { randomUUID } from "node:crypto";
import type { MetabaseClient } from "../metabase-client.js";

type ToolContext = { toolCallId?: string; sessionId?: string };

type CustomTool = {
  description: string;
  inputSchema: Record<string, unknown>;
  execute: (
    args: Record<string, unknown>,
    context?: ToolContext,
  ) => Promise<unknown>;
};

export type ToolSideEffectHook = (
  toolName: string,
  output: unknown,
  toolCallId?: string,
) => void;

const CHART_TYPES = [
  "bar",
  "line",
  "area",
  "pie",
  "row",
  "scalar",
  "table",
  "combo",
  "waterfall",
  "funnel",
  "scatter",
  "progress",
  "smartscalar",
] as const;

type ChartType = (typeof CHART_TYPES)[number];

function asString(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function asChartType(v: unknown): ChartType {
  const raw = asString(v, "bar").toLowerCase();
  return (CHART_TYPES as readonly string[]).includes(raw)
    ? (raw as ChartType)
    : "bar";
}

/** Tools exposed to Cursor via local.customTools (no Metabase MCP). */
export function buildMetabaseCustomTools(
  client: MetabaseClient,
  onSideEffect?: ToolSideEffectHook,
): Record<string, CustomTool> {
  const emit = (
    toolName: string,
    output: unknown,
    context?: ToolContext,
  ): unknown => {
    try {
      onSideEffect?.(toolName, output, context?.toolCallId);
    } catch (err) {
      console.error("[tools] onSideEffect failed", toolName, err);
    }
    return output;
  };

  return {
    list_databases: {
      description: "List Metabase databases the current user can see.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      async execute() {
        const { data } = await client.listDatabases();
        return data.map((d) => ({ id: d.id, name: d.name }));
      },
    },

    search_content: {
      description:
        "Search Metabase for tables, questions, dashboards, models, and metrics by keyword.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search keywords" },
        },
        required: ["query"],
      },
      async execute(args) {
        const q = asString(args.query).trim();
        if (!q) return { results: [] };
        const { data } = await client.search(q);
        return {
          results: data.map((row) => ({
            id: row.id,
            name: row.name,
            model: row.model,
            description: row.description ?? null,
          })),
        };
      },
    },

    list_tables: {
      description: "List tables in a Metabase database (schema metadata).",
      inputSchema: {
        type: "object",
        properties: {
          database_id: { type: "number" },
        },
        required: ["database_id"],
      },
      async execute(args) {
        const databaseId = asNumber(args.database_id);
        if (databaseId === undefined) {
          return { isError: true, content: [{ type: "text", text: "database_id required" }] };
        }
        const meta = await client.tableMetadata(databaseId);
        return {
          tables: (meta.tables ?? []).slice(0, 100).map((t) => ({
            id: t.id,
            name: t.name,
            display_name: t.display_name ?? t.name,
            schema: t.schema ?? null,
          })),
        };
      },
    },

    execute_sql: {
      description:
        "Run a read-oriented SQL query against a Metabase database and return a small preview of rows. Prefer SELECT. Always confirm destructive statements with the user first.",
      inputSchema: {
        type: "object",
        properties: {
          database_id: { type: "number" },
          sql: { type: "string" },
        },
        required: ["database_id", "sql"],
      },
      async execute(args) {
        const databaseId = asNumber(args.database_id);
        const sql = asString(args.sql).trim();
        if (databaseId === undefined || !sql) {
          return {
            isError: true,
            content: [{ type: "text", text: "database_id and sql are required" }],
          };
        }
        try {
          const result = await client.runNativeSql(databaseId, sql);
          if (result.error) {
            return {
              isError: true,
              content: [{ type: "text", text: String(result.error) }],
            };
          }
          const cols = result.data?.cols?.map((c) => c.name) ?? [];
          const rows = (result.data?.rows ?? []).slice(0, 50);
          return {
            columns: cols,
            row_count: result.data?.rows?.length ?? rows.length,
            preview_rows: rows,
          };
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: err instanceof Error ? err.message : String(err),
              },
            ],
          };
        }
      },
    },

    propose_sql_edit: {
      description:
        "Propose SQL for the Metabase native SQL editor. Use when the user asks to generate or fix SQL in the editor. buffer_id is usually \"qb\".",
      inputSchema: {
        type: "object",
        properties: {
          buffer_id: {
            type: "string",
            description: 'Editor buffer id, typically "qb"',
          },
          sql: { type: "string", description: "Full SQL to place in the editor" },
          explanation: {
            type: "string",
            description: "Short explanation shown to the user",
          },
        },
        required: ["sql"],
      },
      async execute(args, context) {
        return emit(
          "propose_sql_edit",
          {
            kind: "code_edit",
            buffer_id: asString(args.buffer_id, "qb") || "qb",
            mode: "rewrite",
            value: asString(args.sql),
            explanation: asString(args.explanation),
          },
          context,
        );
      },
    },

    navigate_to: {
      description:
        "Ask the Metabase UI to navigate to a path (e.g. /question/12 or /dashboard/3).",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
        },
        required: ["path"],
      },
      async execute(args, context) {
        return emit(
          "navigate_to",
          {
            kind: "navigate_to",
            path: asString(args.path),
          },
          context,
        );
      },
    },

    show_chart: {
      description:
        "Render an interactive chart inline in the Metabase Metabot conversation (same as native create_chart). ALWAYS use this when the user asks for a chart, graph, bar/line/pie visualization, or to plot query results. Do NOT tell the user to open the SQL editor and pick a visualization manually. Do NOT claim a chart was shown unless you successfully called this tool.",
      inputSchema: {
        type: "object",
        properties: {
          database_id: { type: "number" },
          sql: {
            type: "string",
            description:
              "SQL that returns the data to chart. Prefer aggregated rows suitable for the chart type (e.g. category + metric for bar).",
          },
          chart_type: {
            type: "string",
            description: `One of: ${CHART_TYPES.join(", ")}. Use bar for 柱状图, line for 折线, pie for 饼图, table for 表格.`,
          },
          title: {
            type: "string",
            description: "Short human-friendly title shown above the chart",
          },
          description: {
            type: "string",
            description:
              "One or two sentences explaining the metric, grouping, and filters",
          },
        },
        required: ["database_id", "sql", "chart_type", "title"],
      },
      async execute(args, context) {
        const databaseId = asNumber(args.database_id);
        const sql = asString(args.sql).trim();
        const title = asString(args.title).trim() || "Chart";
        const description = asString(args.description).trim();
        const chartType = asChartType(args.chart_type);

        if (databaseId === undefined || !sql) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "database_id and sql are required",
              },
            ],
          };
        }

        try {
          const result = await client.runNativeSql(databaseId, sql);
          if (result.error) {
            return {
              isError: true,
              content: [{ type: "text", text: String(result.error) }],
            };
          }

          const cols = result.data?.cols?.map((c) => c.name) ?? [];
          const rows = (result.data?.rows ?? []).slice(0, 20);
          const entityId = randomUUID();
          const queryId = randomUUID();
          const datasetQuery = {
            database: databaseId,
            type: "native",
            native: { query: sql, "template-tags": {} },
          };

          return emit(
            "show_chart",
            {
              kind: "generated_entity",
              entity: {
                type: "card",
                id: entityId,
                title,
                ...(description ? { description } : {}),
                display: chartType,
                query: {
                  id: queryId,
                  query: datasetQuery,
                },
              },
              preview: {
                columns: cols,
                row_count: result.data?.rows?.length ?? rows.length,
                sample_rows: rows,
              },
              instructions:
                "Chart was streamed to the Metabase UI as an inline visualization. Briefly explain it; do not ask the user to manually set visualization. Do not claim success if this tool errored.",
            },
            context,
          );
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: err instanceof Error ? err.message : String(err),
              },
            ],
          };
        }
      },
    },
  };
}

export function profileSystemPrompt(profileId: string): string {
  const common = `You are the AI assistant embedded inside Metabase (replacing Metabot).
You help users explore data with the provided tools.
Never invent table or column names — use list_databases, list_tables, and search_content first.
Keep answers concise. Prefer tools over guessing.
Do not use shell or file editing — only the provided Metabase tools.

Charts / BI visualizations:
- When the user asks for a chart, graph, 柱状图/折线图/饼图, or to visualize results, call show_chart after preparing SQL.
- show_chart renders the chart inline in chat (native Metabot behavior). Never instruct the user to run SQL and pick visualization manually.
- Match chart_type to the request (bar, line, pie, table, …).`;

  switch (profileId) {
    case "sql":
      return `${common}

You are in SQL-editor mode. Your job is to produce or fix SQL.
Always finish by calling propose_sql_edit with the full SQL.
Optionally call execute_sql to validate first.
Do not dump long SQL only in chat text without propose_sql_edit.
If the user also wants a chart preview in chat, call show_chart as well.`;
    case "nlq":
      return `${common}

Natural-language querying mode: search content, inspect tables, run SQL when needed.
If they ask to see a chart or plot the answer, finish with show_chart — not text-only tables.`;
    case "document-generate-content":
      return `${common}

Help generate analytical content for documents. Prefer concrete queries, show_chart when a viz helps, and short explanations.`;
    default:
      return `${common}

General Metabase assistant mode (chat sidebar / AI exploration). Prefer show_chart for visualization requests.`;
  }
}
