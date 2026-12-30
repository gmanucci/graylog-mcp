import { readFileSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { type Instance, normalizeUrl, resolveToken, UserError } from "./config.ts";

const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_SECONDS = 70; // Graylog itself gives up on a synchronous search after 60s.

export type Query = Record<string, string | number | boolean | undefined>;

export class GraylogClient {
  readonly instance: Instance;
  readonly baseUrl: string;

  constructor(instance: Instance) {
    this.instance = instance;
    this.baseUrl = normalizeUrl(instance.url);
  }

  get(path: string, query: Query = {}): Promise<any> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) params.set(key, String(value));
    }
    const suffix = params.size > 0 ? `?${params}` : "";
    return this.request("GET", path + suffix);
  }

  /** Only used for endpoints that search; Graylog models those as POST. */
  post(path: string, body: unknown): Promise<any> {
    return this.request("POST", path, JSON.stringify(body));
  }

  private async request(method: string, path: string, body?: string): Promise<any> {
    const { name, caFile, insecureSkipVerify, timeoutSeconds = DEFAULT_TIMEOUT_SECONDS } = this.instance;
    const url = new URL(`${this.baseUrl}/api${path}`);
    const headers: Record<string, string | number> = {
      // Graylog access tokens are sent as basic auth with the literal password "token".
      Authorization: "Basic " + Buffer.from(`${resolveToken(this.instance)}:token`).toString("base64"),
      Accept: "application/json",
      "X-Requested-By": "graylog-mcp",
      "User-Agent": "graylog-mcp",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(body);
    }

    const options: https.RequestOptions = {
      method,
      headers,
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    };
    if (url.protocol === "https:") {
      if (insecureSkipVerify) options.rejectUnauthorized = false;
      if (caFile) {
        try {
          options.ca = readFileSync(caFile);
        } catch (e) {
          throw new UserError(`Instance "${name}": cannot read caFile: ${(e as Error).message}`);
        }
      }
    }

    let status: number;
    let text: string;
    try {
      ({ status, text } = await send(url, options, body));
    } catch (e) {
      throw new UserError(`Instance "${name}": ${describeNetworkError(e, timeoutSeconds)}`);
    }

    const where = `${method} ${url.pathname} on instance "${name}"`;
    // Redirects are not followed, so the token only ever goes to the configured host.
    if (status >= 300 && status < 400) {
      throw new UserError(`${where} was redirected (HTTP ${status}). Check the configured URL, including http vs https.`);
    }
    if (status >= 400) throw new UserError(`${where} failed: ${describeStatus(status, text)}`);
    if (text === "") return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw new UserError(`${where} did not return JSON. Check that the configured URL points at Graylog.`);
    }
  }
}

function send(url: URL, options: https.RequestOptions, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    const req = transport.request(url, options, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          res.destroy(new Error("the response is too large; request fewer messages"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

function describeNetworkError(e: unknown, timeoutSeconds: number): string {
  const err = e as Error & { code?: string; cause?: unknown };
  if (err.name === "TimeoutError" || (err.cause as Error | undefined)?.name === "TimeoutError") {
    return `no answer within ${timeoutSeconds}s. Try a shorter time range.`;
  }
  const code = err.code ?? "";
  if (/CERT|SELF_SIGNED|UNABLE_TO/.test(code)) {
    return `TLS certificate not trusted (${code}). Set caFile to the CA certificate that signed it.`;
  }
  return `request failed: ${err.message || code}`;
}

function describeStatus(status: number, text: string): string {
  let detail = "";
  try {
    const { message } = JSON.parse(text);
    if (message) detail = typeof message === "string" ? message : JSON.stringify(message);
  } catch {
    // Not a Graylog error body (a proxy's HTML page, for example): the status alone is clearer.
  }
  const hint =
    status === 401
      ? "the API token was rejected. It may be wrong, expired or deleted."
      : status === 403
        ? "the token's user lacks the permission for this."
        : "";
  return [`HTTP ${status}`, hint, detail.slice(0, 1000)].filter(Boolean).join(" - ");
}
