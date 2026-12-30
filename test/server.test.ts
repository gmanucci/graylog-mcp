import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const BIN = join(import.meta.dirname, "../dist/graylog-mcp.js");
const RANGE = { type: "absolute", from: "2025-01-01T00:00:00.000Z", to: "2025-01-01T01:00:00.000Z" };

type Req = { method: string; path: string; query: URLSearchParams; body: any; headers: Record<string, any> };
type Handler = (req: Req) => { status?: number; body?: unknown; headers?: Record<string, string> };

/** A fake Graylog that accepts one token and records what it is asked. */
class FakeGraylog {
  server!: Server;
  url = "";
  requests: Req[] = [];
  routes: Record<string, Handler> = {};
  token: string;
  constructor(token: string) {
    this.token = token;
  }

  async start() {
    this.server = createServer(async (req, res) => {
      let text = "";
      for await (const chunk of req) text += chunk;
      const url = new URL(req.url!, "http://x");
      const r: Req = { method: req.method!, path: url.pathname, query: url.searchParams, body: text && JSON.parse(text), headers: req.headers };
      this.requests.push(r);
      const authorized = req.headers.authorization === "Basic " + Buffer.from(`${this.token}:token`).toString("base64");
      const handler = this.routes[`${r.method} ${r.path}`];
      const out = !authorized
        ? { status: 401, body: undefined }
        : handler
          ? handler(r)
          : { status: 404, body: { type: "ApiError", message: `HTTP 404 ${r.path}` } };
      res.writeHead(out.status ?? 200, { "Content-Type": "application/json", ...("headers" in out ? out.headers : {}) });
      res.end(out.body === undefined ? "" : JSON.stringify(out.body));
    });
    await new Promise<void>((ok) => this.server.listen(0, "127.0.0.1", ok));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  reset() {
    this.requests = [];
    this.routes = {
      "GET /api/": () => ({ body: { version: "6.1.0+abc" } }),
      "GET /api/streams/paginated": () => ({
        body: { pagination: { total: 1 }, elements: [{ id: "s1", title: "Web", rules: [1, 2], disabled: false }] },
      }),
    };
  }

  onSearch(result: unknown, errors?: unknown[]) {
    this.routes["POST /api/views/search/sync"] = () => ({
      body: { execution: { done: true }, results: { q: { search_types: result ? { r: result } : {}, errors: errors ?? [] } } },
    });
  }
}

const prod = new FakeGraylog("prod-secret");
const staging = new FakeGraylog("staging-secret");
const dir = mkdtempSync(join(tmpdir(), "graylog-mcp-"));
const config = join(dir, "config.json");
const env = { PATH: process.env.PATH!, GRAYLOG_MCP_CONFIG: config, STAGING_TOKEN: "staging-secret" };
const client = new Client({ name: "test", version: "1" });

function writeConfig(extra: object = {}) {
  writeFileSync(
    config,
    JSON.stringify({
      defaultInstance: "prod",
      instances: {
        prod: { url: prod.url, token: "prod-secret", description: "Production" },
        staging: { url: `${staging.url}/api/`, tokenEnv: "STAGING_TOKEN" },
      },
      ...extra,
    }),
  );
}

async function call(name: string, args: object = {}): Promise<{ error: boolean; text: string; data: any }> {
  const r: any = await client.callTool({ name, arguments: args as any });
  const text = r.content[0].text;
  return { error: r.isError === true, text, data: r.isError ? undefined : JSON.parse(text) };
}

function cli(args: string[], input = "", extraEnv: object = {}): Promise<{ code: number; out: string }> {
  return new Promise((ok) => {
    const p = spawn(process.execPath, [BIN, ...args], { env: { ...env, ...extraEnv } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => ok({ code: code!, out }));
    p.stdin.end(input);
  });
}

before(async () => {
  await Promise.all([prod.start(), staging.start()]);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BIN], env }));
});
after(async () => {
  await client.close();
  prod.server.close();
  staging.server.close();
  rmSync(dir, { recursive: true });
});
beforeEach(() => {
  prod.reset();
  staging.reset();
  writeConfig();
});

test("every tool is marked read-only", async () => {
  const { tools } = await client.listTools();
  assert.equal(tools.length, 11);
  for (const t of tools) {
    assert.equal(t.annotations?.readOnlyHint, true, t.name);
    assert.equal(t.annotations?.destructiveHint, false, t.name);
    assert.ok(t.annotations?.title, t.name);
  }
});

test("list_instances checks every instance and never reveals tokens", async () => {
  staging.token = "rotated";
  const { data, text } = await call("list_instances", { check: true });
  staging.token = "staging-secret";
  assert.deepEqual(data[0], { name: "prod", default: true, url: prod.url, description: "Production", ok: true, version: "6.1.0+abc" });
  assert.equal(data[1].ok, false);
  assert.match(data[1].error, /token was rejected/);
  assert.doesNotMatch(text, /secret/);
});

test("calls go to the named instance with that instance's token, else to the default", async () => {
  await call("list_streams", { instance: "staging" });
  assert.equal(prod.requests.length, 0);
  assert.equal(staging.requests[0]!.path, "/api/streams/paginated");
  assert.equal(staging.requests[0]!.headers["x-requested-by"], "graylog-mcp");
  const { data } = await call("list_streams");
  assert.equal(prod.requests.length, 1);
  assert.deepEqual(data, { total: 1, streams: [{ id: "s1", title: "Web", disabled: false }] });
});

test("without a default, an instance must be named; unknown names are refused", async () => {
  writeConfig({ defaultInstance: undefined });
  const missing = await call("list_streams");
  assert.ok(missing.error);
  assert.match(missing.text, /prod, staging/);
  for (const name of ["nope", "constructor"]) assert.match((await call("list_streams", { instance: name })).text, /Unknown instance/);
  assert.equal(prod.requests.length + staging.requests.length, 0);
});

test("a missing or broken configuration is explained", async () => {
  writeFileSync(config, '{"instances": {}}');
  assert.match((await call("list_instances")).text, /graylog-mcp add/);
  writeFileSync(config, '{"token": "prod-secret" oops');
  const broken = await call("list_instances");
  assert.match(broken.text, /not valid JSON/);
  assert.doesNotMatch(broken.text, /secret/);
  writeFileSync(config, JSON.stringify({ instances: { a: { url: prod.url } } }));
  assert.match((await call("list_instances")).text, /exactly one of token or tokenEnv/);
});

test("search_messages sends the query and trims the answer", async () => {
  prod.onSearch({
    total_results: 42,
    effective_timerange: RANGE,
    messages: [{ index: "graylog_1", message: { _id: "m1", gl2_source_node: "n", message: "x".repeat(3000), source: "web" } }],
  });
  const { data } = await call("search_messages", {
    query: "level:3",
    streams: ["s1", "s2"],
    from: "2025-01-01T01:00:00+01:00",
    to: "2025-01-01T01:00:00Z",
    limit: 5,
    sort_order: "asc",
  });
  assert.deepEqual(prod.requests[0]!.body.queries, [
    {
      id: "q",
      query: { type: "elasticsearch", query_string: "level:3" },
      timerange: RANGE,
      filter: { type: "or", filters: [{ type: "stream", id: "s1" }, { type: "stream", id: "s2" }] },
      search_types: [{ id: "r", type: "messages", limit: 5, offset: 0, sort: [{ field: "timestamp", order: "ASC" }] }],
    },
  ]);
  assert.equal(data.total_results, 42);
  assert.deepEqual(Object.keys(data.messages[0]), ["_id", "_index", "message", "source"]);
  assert.match(data.messages[0].message, /1000 more characters/);
});

test("search_messages caps the total size and says so", async () => {
  const big = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}`, "y".repeat(1500)]));
  prod.onSearch({ total_results: 20, messages: Array.from({ length: 20 }, () => ({ index: "i", message: { _id: "a", ...big } })) });
  const { data, text } = await call("search_messages");
  assert.ok(text.length < 70_000);
  assert.ok(data.returned < 20);
  assert.match(data.note, new RegExp(`^${20 - data.returned} more`));
});

test("time parameters are validated", async () => {
  assert.match((await call("search_messages", { range_seconds: 5, keyword: "today" })).text, /only one/);
  assert.match((await call("search_messages", { to: "2025-01-01T00:00:00Z" })).text, /also needs/);
  assert.match((await call("search_messages", { from: "2025-01-02T00:00:00Z", to: "2025-01-01T00:00:00Z" })).text, /before/);
  assert.ok((await call("search_messages", { from: "2025-01-01T00:00:00" })).error, "a timezone is required");
  assert.equal(prod.requests.length, 0);
});

test("a search that fails inside an HTTP 200 answer is an error", async () => {
  prod.onSearch(null, [{ type: "query", description: "Cannot parse query" }]);
  const r = await call("search_messages", { query: "((" });
  assert.ok(r.error);
  assert.match(r.text, /Cannot parse query/);
});

test("aggregate_messages builds a pivot and returns a table", async () => {
  prod.onSearch({
    total: 9,
    effective_timerange: RANGE,
    rows: [
      { key: ["2025-01-01T00:00:00.000Z", "web"], source: "leaf", values: [
        { key: ["percentile(ms,95)"], value: 120.5 },
        { key: ["count()"], value: 9 },
      ] },
      { key: [], source: "non-leaf", values: [{ key: ["count()"], value: 9 }] },
    ],
  });
  const { data } = await call("aggregate_messages", {
    group_by: [{ field: "timestamp", interval: "5m" }, { field: "source" }],
    metrics: [{ function: "count", sort: "desc" }, { function: "percentile", field: "ms", percentile: 95 }],
  });
  const pivot = prod.requests[0]!.body.queries[0].search_types[0];
  assert.deepEqual(pivot.row_groups, [
    { type: "time", field: "timestamp", interval: { type: "timeunit", timeunit: "5m" } },
    { type: "values", field: "source", limit: 10 },
  ]);
  assert.deepEqual(pivot.sort, [{ type: "series", field: "count()", direction: "Descending" }]);
  assert.deepEqual(data.columns, ["timestamp", "source", "count()", "percentile(ms,95)"]);
  assert.deepEqual(data.rows, [["2025-01-01T00:00:00.000Z", "web", 9, 120.5]]);
});

test("aggregate_messages rejects metrics Graylog would refuse", async () => {
  assert.match((await call("aggregate_messages", { metrics: [{ function: "avg" }] })).text, /needs a field/);
  assert.match((await call("aggregate_messages", { metrics: [{ function: "latest", field: "a", sort: "asc" }] })).text, /cannot sort/);
});

test("list_inputs leaves out attributes that may hold secrets", async () => {
  prod.routes["GET /api/system/inputs"] = () => ({
    body: { total: 1, inputs: [{ id: "i", title: "Beats", attributes: { port: 5044, tls_key_password: "hunter2" } }] },
  });
  const { data, text } = await call("list_inputs");
  assert.equal(data.inputs[0].port, 5044);
  assert.doesNotMatch(text, /hunter2/);
});

test("get_message escapes its path; search_events names the definition", async () => {
  prod.routes["GET /api/messages/graylog_1/a%2Fb"] = () => ({ body: { index: "graylog_1", message: { id: "a/b", fields: { source: "web" } } } });
  assert.deepEqual((await call("get_message", { index: "graylog_1", id: "a/b" })).data.message, { source: "web" });
  prod.routes["POST /api/events/search"] = () => ({
    body: { total_events: 1, events: [{ event: { id: "e", event_definition_id: "d" } }], context: { event_definitions: { d: { title: "Too many errors" } } } },
  });
  assert.equal((await call("search_events", { alerts: "only" })).data.events[0].event_definition, "Too many errors");
  assert.equal(prod.requests.at(-1)!.body.filter.alerts, "only");
});

test("get_system_status reports the parts it may not read", async () => {
  prod.routes["GET /api/cluster"] = () => ({ body: { n1: { hostname: "g1", operating_system: "Linux" }, n2: null } });
  prod.routes["GET /api/system/notifications"] = () => ({ status: 403, body: { message: "Not authorized" } });
  const { data } = await call("get_system_status");
  assert.equal(data.version, "6.1.0+abc");
  assert.deepEqual(data.nodes, [{ hostname: "g1" }, null]);
  assert.match(data.notifications.error, /HTTP 403.*Not authorized/);
});

test("redirects are not followed", async () => {
  prod.routes["GET /api/streams/paginated"] = () => ({ status: 302, headers: { Location: `${staging.url}/api/streams/paginated` } });
  assert.match((await call("list_streams")).text, /redirected/);
  assert.equal(staging.requests.length, 0);
});

test("the CLI manages instances and the running server picks them up", async () => {
  rmSync(config);
  const added = await cli(["add", "eu", "--url", `${prod.url}/`, "--description", "EU"], "prod-secret\n");
  assert.equal(added.code, 0, added.out);
  assert.match(added.out, /eu: OK, Graylog 6\.1\.0/);
  assert.doesNotMatch(added.out, /secret/);
  assert.equal(statSync(config).mode & 0o777, 0o600);
  assert.equal((await call("list_instances")).data[0].name, "eu");

  assert.equal((await cli(["add", "us", "--url", staging.url, "--token-env", "STAGING_TOKEN", "--default"])).code, 0);
  assert.equal(JSON.parse(readFileSync(config, "utf8")).instances.us.token, undefined);
  assert.match((await cli(["list"])).out, /us \(default\)/);
  assert.equal((await cli(["remove", "us"])).code, 0);
  assert.equal((await call("list_streams")).error, false, "the only remaining instance is the default");

  assert.equal((await cli(["add", "bad", "--url", "https://user:pw@example.com"], "t")).code, 1);
  assert.equal((await cli(["remove", "toString"])).code, 1);
});

test("GRAYLOG_URL defines an instance without a file", async () => {
  rmSync(config);
  const r = await cli(["test"], "", { GRAYLOG_URL: prod.url, GRAYLOG_API_TOKEN: "prod-secret" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /main: OK/);
  const noToken = await cli(["test"], "", { GRAYLOG_URL: prod.url, GRAYLOG_API_TOKEN: "" });
  assert.match(noToken.out, /no API token/);
  // Unset plugin options arrive as empty strings.
  assert.match((await cli(["list"], "", { GRAYLOG_URL: "", GRAYLOG_API_TOKEN: "" })).out, /No instances/);
});

test("plugin, package and marketplace manifests agree", () => {
  const read = (f: string) => JSON.parse(readFileSync(join(import.meta.dirname, "..", f), "utf8"));
  const plugin = read(".claude-plugin/plugin.json");
  assert.equal(plugin.version, read("package.json").version);
  assert.equal(plugin.name, read(".claude-plugin/marketplace.json").plugins[0].name);
});
