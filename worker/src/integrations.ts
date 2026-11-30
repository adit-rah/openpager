import { acknowledgeByDedup, resolveByDedup, triggerAlert } from "./alerts";
import type { Env, Link, Severity } from "./types";
import { HttpError, normalizeSeverity, str } from "./util";

/** Normalised inbound event, produced by each integration adapter. */
export interface InboundEvent {
  action: "trigger" | "acknowledge" | "resolve";
  dedup_key?: string;
  title: string;
  body?: string;
  severity: Severity;
  source: string;
  service?: string | null;
  links?: Link[];
  details?: Record<string, unknown>;
}

export interface IngestDefaults {
  severity: Severity;
  service: string | null;
  actor: string;
}

export interface IngestOutcome {
  action: InboundEvent["action"];
  dedup_key: string | null;
  alert_id: string | null;
  created: boolean;
}

export async function processEvents(env: Env, events: InboundEvent[], actor: string): Promise<IngestOutcome[]> {
  const out: IngestOutcome[] = [];
  for (const e of events) {
    if (e.action === "trigger") {
      const r = await triggerAlert(env, e, actor);
      out.push({ action: e.action, dedup_key: r.alert.dedup_key, alert_id: r.alert.id, created: r.created });
    } else {
      if (!e.dedup_key) throw new HttpError(400, `dedup_key is required to ${e.action}`);
      const a =
        e.action === "resolve" ? await resolveByDedup(env, e.dedup_key, actor) : await acknowledgeByDedup(env, e.dedup_key, actor);
      out.push({ action: e.action, dedup_key: e.dedup_key, alert_id: a?.id ?? null, created: false });
    }
  }
  return out;
}

function normLinks(v: unknown): Link[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((l) => {
      if (typeof l === "string") return { label: l, url: l };
      if (l && typeof l === "object") {
        const o = l as Record<string, unknown>;
        const url = str(o.url ?? o.href, 2000);
        if (!url) return null;
        return { label: str(o.label ?? o.text ?? o.title, 200) ?? url, url };
      }
      return null;
    })
    .filter((l): l is Link => l !== null && /^https?:\/\//i.test(l.url))
    .slice(0, 10);
}

function normAction(v: unknown): InboundEvent["action"] {
  const s = typeof v === "string" ? v.toLowerCase() : "trigger";
  if (["resolve", "resolved", "ok", "recovered", "close", "closed"].includes(s)) return "resolve";
  if (["acknowledge", "ack", "acknowledged"].includes(s)) return "acknowledge";
  return "trigger";
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

// ---------------------------------------------------------------------------
// Native OpenPager format
// ---------------------------------------------------------------------------

/**
 * {
 *   "action": "trigger" | "acknowledge" | "resolve",   // default trigger
 *   "dedup_key": "db-primary-down",                     // optional; same key = same incident
 *   "title": "Primary DB unreachable",
 *   "body": "Connection refused from api-worker",
 *   "severity": "critical" | "high" | "warning" | "info",
 *   "service": "api",
 *   "source": "my-app",
 *   "links": [{ "label": "Dashboard", "url": "https://..." }],
 *   "details": { "any": "json" }
 * }
 * A JSON array of these is also accepted.
 */
export function parseNative(body: unknown, d: IngestDefaults): InboundEvent[] {
  const list = Array.isArray(body) ? body : Array.isArray(obj(body).events) ? (obj(body).events as unknown[]) : [body];
  if (list.length === 0) throw new HttpError(400, "No events");
  if (list.length > 100) throw new HttpError(400, "At most 100 events per request");
  return list.map((raw) => {
    const e = obj(raw);
    const action = normAction(e.action ?? e.event_action ?? e.status);
    const title = str(e.title ?? e.summary ?? e.name, 300);
    if (action === "trigger" && !title) throw new HttpError(400, "title is required");
    return {
      action,
      dedup_key: str(e.dedup_key ?? e.dedupKey ?? e.id, 255),
      title: title ?? "",
      body: str(e.body ?? e.message ?? e.description ?? e.text, 4000),
      severity: normalizeSeverity(e.severity ?? e.priority, d.severity),
      source: str(e.source, 100) ?? "api",
      service: str(e.service, 200) ?? d.service,
      links: normLinks(e.links),
      details: obj(e.details),
    };
  });
}

// ---------------------------------------------------------------------------
// PagerDuty Events API v2 compatible
// ---------------------------------------------------------------------------

export function parsePagerDuty(body: unknown, d: IngestDefaults): InboundEvent[] {
  const e = obj(body);
  const p = obj(e.payload);
  const action = normAction(e.event_action);
  const title = str(p.summary, 300);
  if (action === "trigger" && !title) throw new HttpError(400, "payload.summary is required");
  const extra = [p.component, p.group, p.class].filter(Boolean).map(String);
  return [
    {
      action,
      dedup_key: str(e.dedup_key, 255),
      title: title ?? "",
      body: [str(p.source), ...extra].filter(Boolean).join(" · ") || undefined,
      severity: normalizeSeverity(p.severity, d.severity),
      source: "pagerduty-compat",
      service: str(p.component ?? p.group, 200) ?? d.service,
      links: normLinks(e.links),
      details: obj(p.custom_details),
    },
  ];
}

// ---------------------------------------------------------------------------
// Prometheus Alertmanager / Grafana alerting webhook
// ---------------------------------------------------------------------------

export function parseAlertmanager(body: unknown, d: IngestDefaults): InboundEvent[] {
  const b = obj(body);
  const alerts = Array.isArray(b.alerts) ? (b.alerts as unknown[]) : [];
  if (alerts.length === 0) throw new HttpError(400, "No alerts in payload");
  return alerts.slice(0, 100).map((raw) => {
    const a = obj(raw);
    const labels = { ...obj(b.commonLabels), ...obj(a.labels) } as Record<string, string>;
    const ann = { ...obj(b.commonAnnotations), ...obj(a.annotations) } as Record<string, string>;
    const fingerprint = str(a.fingerprint, 200) ?? JSON.stringify(Object.entries(labels).sort());
    const links: Link[] = [];
    for (const [label, key] of [
      ["Source", "generatorURL"],
      ["Dashboard", "dashboardURL"],
      ["Panel", "panelURL"],
      ["Silence", "silenceURL"],
    ] as const) {
      const u = str(a[key], 2000);
      if (u) links.push({ label, url: u });
    }
    if (ann.runbook_url) links.push({ label: "Runbook", url: ann.runbook_url });
    return {
      action: (a.status ?? b.status) === "resolved" ? "resolve" : "trigger",
      dedup_key: `am:${fingerprint}`.slice(0, 255),
      title: str(ann.summary ?? labels.alertname ?? b.title, 300) ?? "Alertmanager alert",
      body: str(ann.description ?? ann.message ?? b.message, 4000),
      severity: normalizeSeverity(labels.severity ?? labels.priority, d.severity),
      source: "alertmanager",
      service: str(labels.service ?? labels.job ?? labels.namespace, 200) ?? d.service,
      links: normLinks(links),
      details: { labels, annotations: ann },
    } satisfies InboundEvent;
  });
}

// ---------------------------------------------------------------------------
// Cloudflare Notifications (generic webhook destination)
// ---------------------------------------------------------------------------

const CF_RESOURCE_KEYS = [
  "alert_correlation_id",
  "health_check_id",
  "pool_id",
  "origin_id",
  "monitor_id",
  "tunnel_id",
  "script_name",
  "worker_name",
  "zone_id",
  "zone_name",
  "hostname",
  "load_balancer_id",
  "target_hostname",
];

const CF_RESOLVED = /(^|_)(end|ended|resolved|recovered)$|^(healthy|up|ok|resolved|recovered|online|active)$/i;
const CF_STATE_KEYS = ["alert_event", "event", "status", "state", "new_health", "health", "health_status", "current_status"];

/**
 * Cloudflare sends `{ name, text, data, ts, account_id, policy_id, policy_name, alert_type, ... }` — the
 * exact fields vary by alert type, so this adapter is deliberately defensive. Recovery-style states
 * (e.g. a health check returning to "Healthy") resolve the open alert for the same resource.
 */
export function parseCloudflare(body: unknown, d: IngestDefaults): InboundEvent[] {
  const b = obj(body);
  const data = obj(b.data);
  const text = str(b.text, 4000);

  // Cloudflare's "Test" button sends just a `text` field.
  if (!b.alert_type && !b.policy_id && !b.name && text) {
    return [
      {
        action: "trigger",
        title: "Cloudflare webhook test",
        body: text,
        severity: "info",
        source: "cloudflare",
        service: d.service,
        details: b,
      },
    ];
  }

  const kind = str(b.alert_type ?? b.policy_name ?? b.name, 200) ?? "cloudflare";
  let resource = "";
  for (const k of CF_RESOURCE_KEYS) {
    const v = data[k] ?? b[k];
    if (v !== undefined && v !== null && v !== "") {
      resource = String(v);
      break;
    }
  }
  const scope = str(b.policy_id, 200) ?? kind;
  const dedup = `cf:${scope}${resource ? `:${resource}` : ""}`.slice(0, 255);

  let resolved = false;
  for (const k of CF_STATE_KEYS) {
    const v = data[k] ?? b[k];
    if (typeof v === "string" && CF_RESOLVED.test(v.trim())) {
      resolved = true;
      break;
    }
  }

  const title = str(b.name ?? b.policy_name ?? b.alert_type, 300) ?? "Cloudflare alert";
  const links: Link[] = [];
  const dashboard = str(data.dashboard_link ?? data.url ?? b.url, 2000);
  if (dashboard) links.push({ label: "Cloudflare", url: dashboard });
  links.push({ label: "Cloudflare dashboard", url: "https://dash.cloudflare.com/" });

  return [
    {
      action: resolved ? "resolve" : "trigger",
      dedup_key: dedup,
      title,
      body: text ?? (Object.keys(data).length ? JSON.stringify(data).slice(0, 1000) : undefined),
      severity: normalizeSeverity(data.severity ?? b.severity, d.severity),
      source: "cloudflare",
      service: str(data.zone_name ?? data.script_name ?? data.worker_name, 200) ?? d.service,
      links: normLinks(links),
      details: { ...b },
    },
  ];
}
