import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { GraylogClient } from "./client.ts";
import { defaultName, loadConfig, resolveInstance, UserError } from "./config.ts";
import { buildPivot, formatMessages, formatPivot, runSearch, toTimeRange } from "./search.ts";

const instance = z.string().optional().describe("Graylog instance name from list_instances. Omit to use the default instance.");

const timeFields = {
  range_seconds: z.number().int().min(0).optional().describe("Look back this many seconds from now (0 = all time, slow). Default 3600."),
  from: z.iso.datetime({ offset: true }).optional().describe("Absolute start, ISO 8601 with timezone, e.g. 2025-01-31T08:00:00Z"),
  to: z.iso.datetime({ offset: true }).optional().describe("Absolute end, ISO 8601 with timezone. Defaults to now when from is given."),
  keyword: z.string().min(1).optional().describe('Natural-language range understood by Graylog, e.g. "yesterday" or "last 2 days"'),
};

const searchFields = {
  instance,
  query: z.string().optional().describe('Graylog (Lucene) query, e.g. source:web01 AND level:<=3 AND message:"timed out". Default: all messages.'),
  streams: z.array(z.string().regex(/^[\w-]+$/, "expected a stream ID, not a title")).optional().describe("Restrict to these stream IDs (see list_streams)"),
  ...timeFields,
};

const pageFields = {
  query: z.string().optional().describe("Filter, e.g. part of the title"),
  page: z.number().int().min(1).default(1),
  per_page: z.number().int().min(1).max(200).default(50),
};

function client(name?: string): GraylogClient {
  // The configuration is re-read on every call so that added instances work without a restart.
  return new GraylogClient(resolveInstance(loadConfig(), name));
}

function pick(source: any, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((k) => source?.[k] !== undefined && source[k] !== null).map((k) => [k, source[k]]));
}

export async function checkInstance(c: GraylogClient): Promise<{ version: string }> {
  // GET / answers without authentication, so the version alone does not prove that the token works.
  const [hello] = await Promise.all([c.get("/"), c.get("/streams/paginated", { page: 1, per_page: 1 })]);
  return { version: hello?.version ?? "unknown" };
}

export function registerTools(server: McpServer): void {
  function tool<S extends z.ZodRawShape>(
    name: string,
    title: string,
    description: string,
    inputSchema: S,
    run: (args: z.output<z.ZodObject<S>>) => Promise<unknown>,
  ): void {
    const callback = async (args: unknown) => {
      try {
        const result = await run(args as z.output<z.ZodObject<S>>);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (e) {
        if (!(e instanceof UserError)) console.error(e);
        return { isError: true, content: [{ type: "text" as const, text: (e as Error).message }] };
      }
    };
    server.registerTool(
      name,
      { title, description, inputSchema: inputSchema as z.ZodRawShape, annotations: { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
      callback,
    );
  }

  tool(
    "list_instances",
    "List Graylog instances",
    "List the configured Graylog instances, with their descriptions and which one is the default.",
    { check: z.boolean().default(false).describe("Also connect to each instance to verify the token and get its version") },
    async ({ check }) => {
      const config = loadConfig();
      const fallback = defaultName(config);
      const names = Object.keys(config.instances);
      if (names.length === 0) resolveInstance(config); // throws the setup instructions
      return Promise.all(
        names.map(async (name) => {
          const resolved = resolveInstance(config, name);
          const entry = { name, default: name === fallback, ...pick(resolved, ["url", "description"]) };
          if (!check) return entry;
          try {
            return { ...entry, ok: true, ...(await checkInstance(new GraylogClient(resolved))) };
          } catch (e) {
            return { ...entry, ok: false, error: (e as Error).message };
          }
        }),
      );
    },
  );

  tool(
    "search_messages",
    "Search log messages",
    "Search log messages with a Graylog query. Returns the total match count and one page of messages. For counts, top values or trends use aggregate_messages instead, which is far cheaper.",
    {
      ...searchFields,
      fields: z.array(z.string()).optional().describe("Return only these fields. Recommended, as messages can be large. Default: all non-internal fields."),
      limit: z.number().int().min(1).max(500).default(20),
      offset: z.number().int().min(0).default(0),
      sort_field: z.string().default("timestamp"),
      sort_order: z.enum(["asc", "desc"]).default("desc"),
    },
    async (a) => {
      const result = await runSearch(client(a.instance), { query: a.query, streams: a.streams, time: a }, {
        type: "messages",
        limit: a.limit,
        offset: a.offset,
        sort: [{ field: a.sort_field, order: a.sort_order.toUpperCase() }],
      });
      return formatMessages(result, a.fields);
    },
  );

  tool(
    "get_message",
    "Get one log message",
    "Get a single message with every field untruncated, using the _index and _id returned by search_messages.",
    { instance, index: z.string().min(1), id: z.string().min(1) },
    async (a) => {
      const result = await client(a.instance).get(`/messages/${encodeURIComponent(a.index)}/${encodeURIComponent(a.id)}`);
      return { index: result.index, message: result.message?.fields ?? result.message };
    },
  );

  tool(
    "aggregate_messages",
    "Aggregate log messages",
    'Compute metrics over matching messages, optionally grouped. Examples: top sources = group_by [{field:"source"}] with metrics [{function:"count",sort:"desc"}]; error rate over time = group_by [{field:"timestamp",interval:"5m"}].',
    {
      ...searchFields,
      group_by: z
        .array(
          z.object({
            field: z.string().min(1),
            limit: z.number().int().min(1).max(1000).optional().describe("Number of top values (default 10)"),
            interval: z.string().regex(/^[1-9]\d*[smhdwM]$/).optional().describe("Time bucket for date fields: 30s, 5m, 1h, 1d, 1w, 1M"),
          }),
        )
        .max(5)
        .default([]),
      metrics: z
        .array(
          z.object({
            function: z
              .enum(["count", "avg", "min", "max", "sum", "card", "percentile", "stddev", "variance", "sumofsquares", "latest"])
              .describe("card = number of distinct values"),
            field: z.string().min(1).optional().describe("Required for everything except count"),
            percentile: z.number().gt(0).max(100).optional(),
            sort: z.enum(["asc", "desc"]).optional().describe("Order the groups by this metric"),
          }),
        )
        .min(1)
        .default([{ function: "count" }]),
    },
    async (a) => {
      const pivot = buildPivot(a.group_by, a.metrics);
      const result = await runSearch(client(a.instance), { query: a.query, streams: a.streams, time: a }, pivot);
      return formatPivot(result, a.group_by, a.metrics);
    },
  );

  tool(
    "list_streams",
    "List streams",
    "List streams, whose IDs can be used to narrow searches.",
    { instance, ...pageFields },
    async (a) => {
      const result = await client(a.instance).get("/streams/paginated", pick(a, ["query", "page", "per_page"]) as any);
      const streams: any[] = result.elements ?? result.streams ?? []; // renamed between Graylog versions
      return {
        total: result.pagination?.total ?? result.total,
        streams: streams.map((s) => pick(s, ["id", "title", "description", "disabled", "is_default", "index_set_id"])),
      };
    },
  );

  tool(
    "list_fields",
    "List message fields",
    "List the message fields that exist, with their types. Use it to find correct field names before searching.",
    {
      instance,
      streams: searchFields.streams,
      name: z.string().optional().describe("Only fields whose name contains this text"),
      limit: z.number().int().min(1).max(2000).default(300),
    },
    async (a) => {
      const all: any[] = await client(a.instance).post("/views/fields", { streams: a.streams ?? [] });
      const wanted = a.name?.toLowerCase();
      const matches = all
        .filter((f) => !wanted || f.name.toLowerCase().includes(wanted))
        .sort((x, y) => x.name.localeCompare(y.name));
      return {
        total: matches.length,
        fields: Object.fromEntries(matches.slice(0, a.limit).map((f) => [f.name, f.type?.type ?? "unknown"])),
      };
    },
  );

  tool(
    "search_events",
    "Search events and alerts",
    "Search events and alerts that Graylog's event definitions have triggered.",
    {
      instance,
      query: z.string().optional().describe("Query over event fields, e.g. message:login"),
      ...timeFields,
      alerts: z.enum(["include", "exclude", "only"]).default("include").describe('"only" returns alerts, "exclude" returns plain events'),
      event_definition_ids: z.array(z.string()).optional(),
      page: pageFields.page,
      per_page: z.number().int().min(1).max(100).default(20),
    },
    async (a) => {
      const result = await client(a.instance).post("/events/search", {
        query: a.query ?? "",
        page: a.page,
        per_page: a.per_page,
        timerange: toTimeRange(a),
        filter: { alerts: a.alerts, event_definitions: a.event_definition_ids ?? [] },
        sort_by: "timestamp",
        sort_direction: "desc",
      });
      return {
        total: result.total_events,
        events: result.events.map(({ event }: any) => ({
          ...pick(event, ["id", "timestamp", "message", "alert", "priority", "source", "key", "fields", "group_by_fields", "timerange_start", "timerange_end", "event_definition_id"]),
          event_definition: result.context?.event_definitions?.[event.event_definition_id]?.title,
        })),
      };
    },
  );

  tool(
    "list_event_definitions",
    "List event definitions",
    "List the event definitions (alert rules), including the query and conditions of each.",
    { instance, ...pageFields },
    async (a) => {
      const result = await client(a.instance).get("/events/definitions", pick(a, ["query", "page", "per_page"]) as any);
      const definitions: any[] = result.event_definitions ?? result.elements ?? [];
      return {
        total: result.total,
        event_definitions: definitions.map((d) => pick(d, ["id", "title", "description", "priority", "alert", "state", "config"])),
      };
    },
  );

  tool("list_inputs", "List inputs", "List the inputs that receive log data, with type and port.", { instance }, async (a) => {
    const result = await client(a.instance).get("/system/inputs");
    return {
      total: result.total,
      inputs: result.inputs.map((i: any) => ({
        ...pick(i, ["id", "title", "name", "global", "node", "created_at"]),
        // Graylog returns other attributes unmasked to users who may edit inputs, and those can hold passwords.
        ...pick(i.attributes, ["bind_address", "port"]),
      })),
    };
  });

  tool("list_index_sets", "List index sets", "List index sets with their prefix, sharding and retention settings.", { instance }, async (a) => {
    const result = await client(a.instance).get("/system/indices/index_sets", { skip: 0, limit: 0, stats: false });
    return {
      total: result.total,
      index_sets: result.index_sets.map((s: any) =>
        pick(s, ["id", "title", "description", "index_prefix", "default", "writable", "shards", "replicas", "rotation_strategy", "retention_strategy", "data_tiering"]),
      ),
    };
  });

  tool(
    "get_system_status",
    "Get system status",
    "Get the health of a Graylog instance: version, nodes, indexer health, active notifications and indexing failures in the last 24 hours. Parts the token may not read are reported as errors.",
    { instance },
    async (a) => {
      const c = client(a.instance);
      const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
      const parts: Record<string, Promise<unknown>> = {
        version: c.get("/").then((r) => r.version),
        nodes: c.get("/cluster").then((r) =>
          Object.values(r).map((n: any) => n && pick(n, ["hostname", "node_id", "version", "is_leader", "is_processing", "lifecycle", "lb_status", "started_at"])),
        ),
        indexer: c.get("/system/indexer/cluster/health"),
        notifications: c.get("/system/notifications").then((r) => r.notifications),
        indexing_failures_24h: c.get("/system/indexer/failures/count", { since }).then((r) => r.count),
      };
      const names = Object.keys(parts);
      const settled = await Promise.allSettled(Object.values(parts));
      if (settled.every((s) => s.status === "rejected")) throw (settled[0] as PromiseRejectedResult).reason;
      return Object.fromEntries(
        settled.map((s, i) => [names[i], s.status === "fulfilled" ? s.value : { error: (s.reason as Error).message }]),
      );
    },
  );
}
