// Fills the demo Graylog with sample logs, an alert rule and a read-only user, then prints that user's API token.
const GRAYLOG = "http://127.0.0.1:9000/api";
const GELF = "http://127.0.0.1:12201/gelf";
const ALL_MESSAGES = "000000000000000000000001";

async function api(method, path, body) {
  const res = await fetch(GRAYLOG + path, {
    method,
    headers: {
      Authorization: "Basic " + Buffer.from("admin:admin").toString("base64"),
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Requested-By": "demo",
    },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
}

async function retry(what, run) {
  for (let i = 0; ; i++) {
    try {
      return await run();
    } catch (e) {
      if (i === 60) throw new Error(`${what} did not become ready`, { cause: e });
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

await retry("Graylog", () => api("GET", "/system/cluster/nodes"));
const major = Number.parseInt((await api("GET", "/")).version);

const { inputs } = await api("GET", "/system/inputs");
if (inputs.some((i) => i.title === "Demo GELF")) throw new Error("Already seeded. Start over with: docker compose down -v");
await api("POST", "/system/inputs", {
  title: "Demo GELF",
  global: true,
  type: "org.graylog2.inputs.gelf.http.GELFHttpInput",
  configuration: { bind_address: "0.0.0.0", port: 12201, recv_buffer_size: 1048576, max_chunk_size: 65536, idle_writer_timeout: 60, decompress_size_limit: 8388608, number_worker_threads: 2, override_source: null, enable_cors: false, tcp_keepalive: false, tls_enable: false },
});

// A payment outage 20 to 10 minutes ago makes checkout slow and failing; everything else is healthy.
const now = Date.now() / 1000;
const messages = [];
for (let i = 0; i < 600; i++) {
  const age = 3000 - i * 5;
  const service = ["web", "checkout", "search"][i % 3];
  const failing = service === "checkout" && age <= 1200 && age > 600;
  messages.push({
    version: "1.1",
    host: `${service}-${1 + (Math.floor(i / 3) % 2)}`,
    timestamp: now - age,
    level: failing ? 3 : 6,
    short_message: failing ? "Payment provider timed out" : "Request completed",
    _service: service,
    _http_status: failing ? 504 : 200,
    _took_ms: failing ? 5000 + i : 20 + (i % 50),
  });
}
const send = (m) =>
  fetch(GELF, { method: "POST", body: JSON.stringify(m) }).then((r) => {
    if (r.status !== 202) throw new Error(`GELF input answered HTTP ${r.status}`);
  });
await retry("The GELF input", () => send(messages[0]));
for (let i = 1; i < messages.length; i += 50) await Promise.all(messages.slice(i, i + 50).map(send));

await retry("Indexing", async () => {
  const { total_results } = await api("GET", "/search/universal/relative?query=*&range=0&limit=1");
  if (total_results < messages.length) throw new Error(`${total_results} messages indexed`);
});

const definition = {
  title: "Demo: checkout errors",
  description: "Fires when the checkout service logs an error",
  priority: 3,
  alert: true,
  config: { type: "aggregation-v1", query: "service:checkout AND level:3", query_parameters: [], streams: [], group_by: [], series: [], conditions: null, search_within_ms: 3600000, execute_every_ms: 3600000, event_limit: 10 },
  field_spec: {},
  key_spec: [],
  notification_settings: { grace_period_ms: 0, backlog_size: 0 },
  notifications: [],
};
// Graylog 7 wraps new entities together with their sharing settings.
const { id: definitionId } = await api("POST", "/events/definitions?schedule=true", major >= 7 ? { entity: definition } : definition);

const password = crypto.randomUUID();
await api("POST", "/users", { username: "ai-reader", password, email: "ai-reader@example.com", first_name: "AI", last_name: "Reader", roles: ["Reader"], permissions: [] });
const user = await api("GET", "/users/ai-reader");
for (const entity of [`stream:${ALL_MESSAGES}`, `event_definition:${definitionId}`]) {
  await api("POST", `/authz/shares/entities/grn::::${entity}`, {
    selected_grantee_capabilities: { [`grn::::user:${user.id}`]: "view" },
  });
}
const { token } = await api("POST", `/users/${user.id}/tokens/demo`, {});

console.log(`The demo is ready at http://127.0.0.1:9000 (admin / admin).
URL:   http://127.0.0.1:9000
Token: ${token}   (read-only user "ai-reader")`);
