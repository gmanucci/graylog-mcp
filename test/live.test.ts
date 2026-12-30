/** Runs against the seeded demo Graylog (see demo/). Skipped unless GRAYLOG_LIVE_TOKEN is set. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const token = process.env.GRAYLOG_LIVE_TOKEN;
const url = process.env.GRAYLOG_LIVE_URL ?? "http://127.0.0.1:9000";
const options = { skip: token ? false : "GRAYLOG_LIVE_TOKEN is not set" };
const client = new Client({ name: "live-test", version: "1" });

async function call(name: string, args: object = {}): Promise<any> {
  const r: any = await client.callTool({ name, arguments: args as any });
  if (r.isError) throw new Error(r.content[0].text);
  if (process.env.VERBOSE) console.log(name, r.content[0].text.slice(0, 700));
  return JSON.parse(r.content[0].text);
}

before(async () => {
  if (!token) return;
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dirname, "../dist/graylog-mcp.js")],
      env: { PATH: process.env.PATH!, GRAYLOG_MCP_CONFIG: "/nonexistent", GRAYLOG_URL: url, GRAYLOG_API_TOKEN: token },
    }),
  );
});
after(() => client.close());

const errors = { query: "service:checkout AND level:3", range_seconds: 86400 };

test("live: connection", options, async () => {
  const [instance] = await call("list_instances", { check: true });
  assert.equal(instance.ok, true, instance.error);
});

test("live: messages", options, async () => {
  const page = await call("search_messages", { ...errors, limit: 3, fields: ["timestamp", "message", "http_status"] });
  assert.equal(page.total_results, 40);
  assert.equal(page.messages.length, 3);
  assert.equal(page.messages[0].http_status, 504);
  assert.ok(page.messages[0].timestamp > page.messages[2].timestamp);
  const { _index: index, _id: id } = page.messages[0];
  assert.equal((await call("get_message", { index, id })).message.service, "checkout");
  const all = await call("search_messages", { keyword: "last 24 hours", limit: 1 });
  assert.equal(all.total_results, 600);
});

test("live: streams restrict the search", options, async () => {
  const { streams } = await call("list_streams");
  assert.equal(streams.length, 1);
  assert.equal((await call("search_messages", { ...errors, streams: [streams[0].id] })).total_results, 40);
  await assert.rejects(call("search_messages", { ...errors, streams: ["000000000000000000000002"] }));
});

test("live: aggregations", options, async () => {
  const top = await call("aggregate_messages", {
    range_seconds: 86400,
    group_by: [{ field: "service" }],
    metrics: [
      { function: "avg", field: "took_ms", sort: "desc" },
      { function: "count" },
      { function: "percentile", field: "took_ms", percentile: 95 },
      { function: "card", field: "source" },
      { function: "latest", field: "message" },
    ],
  });
  assert.deepEqual(top.columns, ["service", "avg(took_ms)", "count()", "percentile(took_ms,95)", "card(source)", "latest(message)"]);
  assert.equal(top.rows.length, 3);
  assert.equal(top.rows[0][0], "checkout");
  assert.ok(top.rows[0][1] > 1000);
  assert.equal(top.rows[0][2], 200);
  assert.ok(top.rows[0][3] > 5000);
  assert.equal(top.rows[0][4], 2);
  assert.equal(typeof top.rows[0][5], "string");

  const trend = await call("aggregate_messages", { ...errors, group_by: [{ field: "timestamp", interval: "5m" }, { field: "service" }] });
  assert.equal(trend.rows.reduce((n: number, r: any[]) => n + r[2], 0), 40);
  const total = await call("aggregate_messages", errors);
  assert.deepEqual(total.rows, [[40]]);
});

test("live: a broken query is an error", options, async () => {
  await assert.rejects(call("search_messages", { query: "level:(" }), /Graylog could not run the search/);
});

test("live: fields, inputs, index sets, events and status", options, async () => {
  assert.ok("took_ms" in (await call("list_fields", { name: "took" })).fields);
  assert.equal((await call("list_inputs")).inputs[0].port, 12201);
  const events = await call("search_events", { range_seconds: 86400, alerts: "only" });
  assert.match(JSON.stringify(events), /Demo: checkout errors/);
  assert.equal((await call("list_event_definitions")).event_definitions[0].config.query, "service:checkout AND level:3");
  await call("list_index_sets").catch((e) => assert.match(e.message, /HTTP 403/));
  const status = await call("get_system_status");
  assert.equal(status.nodes.length, 1);
  assert.match(status.indexer.status, /green|yellow/);
});
