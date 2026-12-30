import type { GraylogClient } from "./client.ts";
import { UserError } from "./config.ts";

export type TimeInput = { range_seconds?: number; from?: string; to?: string; keyword?: string };

export const DEFAULT_RANGE_SECONDS = 3600;

export function toTimeRange(t: TimeInput): Record<string, unknown> {
  const absolute = t.from !== undefined || t.to !== undefined;
  const given = [t.range_seconds !== undefined, absolute, t.keyword !== undefined].filter(Boolean).length;
  if (given > 1) throw new UserError("Use only one of range_seconds, from/to, or keyword");
  if (absolute) {
    if (t.from === undefined) throw new UserError('"to" also needs "from"');
    const from = new Date(t.from);
    const to = t.to === undefined ? new Date() : new Date(t.to);
    if (from >= to) throw new UserError('"from" must be before "to"');
    return { type: "absolute", from: from.toISOString(), to: to.toISOString() };
  }
  if (t.keyword !== undefined) return { type: "keyword", keyword: t.keyword };
  return { type: "relative", range: t.range_seconds ?? DEFAULT_RANGE_SECONDS };
}

const QUERY_ID = "q";
const SEARCH_TYPE_ID = "r";

/**
 * Runs one search type through the endpoint Graylog's own UI is built on. Unlike /search/universal it
 * needs no admin-only permission, and unlike /search/messages it exists in 5.0 and returns ids and totals.
 */
export async function runSearch(
  client: GraylogClient,
  params: { query?: string; streams?: string[]; time: TimeInput },
  searchType: Record<string, unknown>,
): Promise<any> {
  const streams = params.streams ?? [];
  const response = await client.post("/views/search/sync", {
    queries: [
      {
        id: QUERY_ID,
        query: { type: "elasticsearch", query_string: params.query || "*" },
        timerange: toTimeRange(params.time),
        ...(streams.length > 0 && {
          filter: { type: "or", filters: streams.map((id) => ({ type: "stream", id })) },
        }),
        search_types: [{ ...searchType, id: SEARCH_TYPE_ID }],
      },
    ],
  });
  // Failures come back as HTTP 200 with an errors list.
  const query = response?.results?.[QUERY_ID];
  const errors = [...(response?.errors ?? []), ...(query?.errors ?? [])];
  const result = query?.search_types?.[SEARCH_TYPE_ID];
  if (errors.length > 0 || !result) {
    const messages = [...new Set(errors.map((e: any) => e.description))].filter(Boolean);
    throw new UserError(`Graylog could not run the search: ${messages.join("; ") || "no result returned"}`);
  }
  return result;
}

const MAX_VALUE_CHARS = 2000;
const MAX_TOTAL_CHARS = 60_000;

function shorten(value: unknown): unknown {
  if (typeof value !== "string" || value.length <= MAX_VALUE_CHARS) return value;
  return `${value.slice(0, MAX_VALUE_CHARS)}… [${value.length - MAX_VALUE_CHARS} more characters; use get_message]`;
}

/** Internal bookkeeping fields that cost context without helping an analysis. */
function isNoise(field: string): boolean {
  return field === "_id" || field.startsWith("gl2_");
}

export function formatMessages(result: any, fields?: string[]) {
  const messages: Record<string, unknown>[] = [];
  let size = 0;
  for (const { message, index } of result.messages) {
    const names = fields?.length ? fields.filter((f) => message[f] !== undefined) : Object.keys(message).filter((f) => !isNoise(f));
    const row: Record<string, unknown> = { _id: message._id, _index: index };
    for (const name of names) row[name] = shorten(message[name]);
    size += JSON.stringify(row).length;
    if (size > MAX_TOTAL_CHARS && messages.length > 0) break;
    messages.push(row);
  }
  const omitted = result.messages.length - messages.length;
  return {
    total_results: result.total_results,
    returned: messages.length,
    ...(omitted > 0 && {
      note: `${omitted} more messages were left out to keep the answer small. Request specific fields, or continue with a higher offset.`,
    }),
    timerange: pickRange(result.effective_timerange),
    messages,
  };
}

export type Grouping = { field: string; limit?: number; interval?: string };
export type Metric = { function: string; field?: string; percentile?: number; sort?: "asc" | "desc" };

function metricLabel(m: Metric): string {
  const args = [m.field, m.function === "percentile" ? m.percentile : undefined].filter((a) => a !== undefined);
  return `${m.function}(${args.join(",")})`;
}

export function buildPivot(groups: Grouping[], metrics: Metric[]): Record<string, unknown> {
  for (const g of groups) {
    if (g.interval !== undefined && g.limit !== undefined) {
      throw new UserError(`Group "${g.field}": use either limit or interval, not both`);
    }
  }
  for (const m of metrics) {
    if (m.function !== "count" && !m.field) throw new UserError(`Metric "${m.function}" needs a field`);
    if (m.function === "percentile" && m.percentile === undefined) {
      throw new UserError('Metric "percentile" needs a percentile, such as 95');
    }
    if (m.sort && (m.function === "percentile" || m.function === "latest")) {
      throw new UserError(`Graylog cannot sort by ${m.function}`);
    }
  }
  return {
    type: "pivot",
    rollup: groups.length === 0,
    row_groups: groups.map((g) =>
      g.interval !== undefined
        ? { type: "time", field: g.field, interval: { type: "timeunit", timeunit: g.interval } }
        : { type: "values", field: g.field, limit: g.limit ?? 10 },
    ),
    column_groups: [],
    series: metrics.map((m) => ({
      type: m.function,
      id: metricLabel(m),
      ...(m.field && { field: m.field }),
      ...(m.function === "percentile" && { percentile: m.percentile }),
    })),
    sort: metrics
      .filter((m) => m.sort)
      .map((m) => ({ type: "series", field: metricLabel(m), direction: m.sort === "asc" ? "Ascending" : "Descending" })),
  };
}

export function formatPivot(result: any, groups: Grouping[], metrics: Metric[]) {
  const labels = metrics.map(metricLabel);
  const rows: unknown[][] = [];
  let size = 0;
  let omitted = 0;
  for (const row of result.rows) {
    if (row.source !== "leaf") continue;
    // A value's key is its column path followed by the series id; there are no column groups here.
    const values = new Map(row.values.map((v: any) => [v.key.at(-1), v.value]));
    const line = [...groups.map((_, i) => row.key[i] ?? null), ...labels.map((l) => values.get(l) ?? null)];
    size += JSON.stringify(line).length;
    if (size > MAX_TOTAL_CHARS) omitted++;
    else rows.push(line);
  }
  return {
    total_messages: result.total,
    timerange: pickRange(result.effective_timerange),
    ...(omitted > 0 && { note: `${omitted} rows were left out. Use a lower limit or a longer interval.` }),
    columns: [...groups.map((g) => g.field), ...labels],
    rows,
  };
}

function pickRange(range: any) {
  return range && { from: range.from, to: range.to };
}
