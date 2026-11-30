import type { Env } from "./types";
import { getPath } from "./util";

/** Thin client for the Cloudflare GraphQL Analytics API and the Workers Analytics Engine SQL API. */

function apiOrigin(env: Env): string {
  return env.CF_API_ORIGIN_OVERRIDE || "https://api.cloudflare.com";
}

function requireToken(env: Env): string {
  if (!env.CF_API_TOKEN) throw new Error("CF_API_TOKEN secret is not set (needs Account Analytics: Read)");
  return env.CF_API_TOKEN;
}

export async function cfGraphql(env: Env, query: string, variables: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`${apiOrigin(env)}/client/v4/graphql`, {
    method: "POST",
    headers: { authorization: `Bearer ${requireToken(env)}`, "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await res.json().catch(() => null)) as { data?: unknown; errors?: { message: string }[] | null } | null;
  if (!res.ok || !body) throw new Error(`Cloudflare GraphQL HTTP ${res.status}`);
  if (body.errors && body.errors.length) throw new Error(`Cloudflare GraphQL: ${body.errors.map((e) => e.message).join("; ")}`);
  return body.data;
}

/**
 * Run a Workers Analytics Engine SQL query. The result value is the `value` column of the first row,
 * or the first numeric column if there is no `value` column.
 */
export async function analyticsEngineValue(env: Env, accountId: string, sql: string): Promise<number> {
  const res = await fetch(`${apiOrigin(env)}/client/v4/accounts/${accountId}/analytics_engine/sql`, {
    method: "POST",
    headers: { authorization: `Bearer ${requireToken(env)}` },
    body: sql,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Analytics Engine SQL HTTP ${res.status}: ${text.slice(0, 300)}`);
  let body: { data?: Record<string, unknown>[] };
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error("Analytics Engine SQL returned non-JSON (don't add a FORMAT clause other than JSON)");
  }
  const row = body.data?.[0];
  if (!row) return 0; // no rows = nothing happened in the window
  return toNumber("value" in row ? row.value : Object.values(row).find((v) => toNumber(v) !== null), "value");
}

function toNumber(v: unknown, what: string): number;
function toNumber(v: unknown): number | null;
function toNumber(v: unknown, what?: string): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (Number.isFinite(n)) return n;
  if (what) throw new Error(`Could not read a numeric ${what} from the query result`);
  return null;
}

function windowVars(windowMinutes: number) {
  const end = new Date();
  const start = new Date(end.getTime() - windowMinutes * 60_000);
  return { start: start.toISOString(), end: end.toISOString() };
}

const WORKER_QUERY = `query OpenPagerWorker($accountTag: string!, $script: string!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      workersInvocationsAdaptive(limit: 10000, filter: { scriptName: $script, datetime_geq: $start, datetime_leq: $end }) {
        sum { requests errors subrequests }
        quantiles { cpuTimeP50 cpuTimeP99 }
      }
    }
  }
}`;

export type WorkerMetric = "errors" | "error_rate" | "requests" | "cpu_p99_ms";

export async function workerMetric(
  env: Env,
  accountId: string,
  script: string,
  metric: WorkerMetric,
  windowMinutes: number,
): Promise<number> {
  const data = await cfGraphql(env, WORKER_QUERY, { accountTag: accountId, script, ...windowVars(windowMinutes) });
  const groups = (getPath(data, "viewer.accounts.0.workersInvocationsAdaptive") as Array<{
    sum: { requests: number; errors: number };
    quantiles?: { cpuTimeP99?: number };
  }>) ?? [];
  let requests = 0;
  let errors = 0;
  let cpuP99 = 0;
  for (const g of groups) {
    requests += Number(g.sum?.requests ?? 0);
    errors += Number(g.sum?.errors ?? 0);
    cpuP99 = Math.max(cpuP99, Number(g.quantiles?.cpuTimeP99 ?? 0));
  }
  switch (metric) {
    case "errors":
      return errors;
    case "requests":
      return requests;
    case "error_rate":
      return requests === 0 ? 0 : (errors / requests) * 100;
    case "cpu_p99_ms":
      return cpuP99 / 1000; // microseconds -> ms
  }
}

const ZONE_QUERY = `query OpenPagerZone($zoneTag: string!, $start: Time!, $end: Time!) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      total: httpRequestsAdaptiveGroups(limit: 1, filter: { datetime_geq: $start, datetime_lt: $end }) { count }
      s5xx: httpRequestsAdaptiveGroups(limit: 1, filter: { datetime_geq: $start, datetime_lt: $end, edgeResponseStatus_geq: 500, edgeResponseStatus_lt: 600 }) { count }
      s4xx: httpRequestsAdaptiveGroups(limit: 1, filter: { datetime_geq: $start, datetime_lt: $end, edgeResponseStatus_geq: 400, edgeResponseStatus_lt: 500 }) { count }
    }
  }
}`;

export type ZoneMetric = "requests" | "5xx_count" | "5xx_rate" | "4xx_count" | "4xx_rate";

export async function zoneMetric(env: Env, zoneTag: string, metric: ZoneMetric, windowMinutes: number): Promise<number> {
  const data = await cfGraphql(env, ZONE_QUERY, { zoneTag, ...windowVars(windowMinutes) });
  const zone = getPath(data, "viewer.zones.0") as Record<string, Array<{ count: number }>> | undefined;
  const sum = (k: string) => (zone?.[k] ?? []).reduce((acc, g) => acc + Number(g.count ?? 0), 0);
  const total = sum("total");
  switch (metric) {
    case "requests":
      return total;
    case "5xx_count":
      return sum("s5xx");
    case "4xx_count":
      return sum("s4xx");
    case "5xx_rate":
      return total === 0 ? 0 : (sum("s5xx") / total) * 100;
    case "4xx_rate":
      return total === 0 ? 0 : (sum("s4xx") / total) * 100;
  }
}

/**
 * Run an arbitrary GraphQL Analytics query. Variables may use the placeholders
 * "{{start}}", "{{end}}" and "{{accountTag}}".
 */
export async function customGraphqlValue(
  env: Env,
  query: string,
  variables: Record<string, unknown>,
  valuePath: string,
  windowMinutes: number,
  accountId: string,
): Promise<number> {
  const w = windowVars(windowMinutes);
  const subst = (v: unknown): unknown => {
    if (typeof v === "string") return v.replace("{{start}}", w.start).replace("{{end}}", w.end).replace("{{accountTag}}", accountId);
    if (Array.isArray(v)) return v.map(subst);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x)]));
    return v;
  };
  const data = await cfGraphql(env, query, subst(variables) as Record<string, unknown>);
  const value = getPath(data, valuePath);
  if (value === undefined || value === null) return 0;
  return toNumber(value, `value at "${valuePath}"`);
}
