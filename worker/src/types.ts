export interface Env {
  DB: D1Database;
  API_TOKEN: string;
  /** "direct" | "relay". Inferred from what's configured when unset. */
  PUSH_MODE?: string;
  /** Base URL of an OpenPager Relay (relay mode). */
  RELAY_URL?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_PRIVATE_KEY?: string;
  APNS_BUNDLE_ID?: string;
  /** Override the APNs origin (testing only), e.g. http://127.0.0.1:9999 */
  APNS_ORIGIN_OVERRIDE?: string;
  CF_API_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  /** Override the Cloudflare API origin (testing only). */
  CF_API_ORIGIN_OVERRIDE?: string;
}

export const SEVERITIES = ["critical", "high", "warning", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const ALERT_STATUSES = ["triggered", "acknowledged", "resolved"] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];

export type InterruptionLevel = "critical" | "time-sensitive" | "active" | "passive";

export interface Link {
  label: string;
  url: string;
}

export interface Alert {
  id: string;
  dedup_key: string;
  status: AlertStatus;
  severity: Severity;
  title: string;
  body: string;
  source: string;
  service: string | null;
  links: Link[];
  details: Record<string, unknown>;
  monitor_id: string | null;
  occurrences: number;
  notify_count: number;
  silenced: boolean;
  created_at: number;
  updated_at: number;
  last_occurred_at: number;
  last_notified_at: number | null;
  acknowledged_at: number | null;
  resolved_at: number | null;
  snoozed_until: number | null;
}

export interface AlertEvent {
  id: number;
  alert_id: string;
  created_at: number;
  type: string;
  message: string;
  actor: string;
}

export interface Device {
  id: string;
  token: string;
  name: string;
  environment: "production" | "sandbox";
  enabled: boolean;
  created_at: number;
  last_seen_at: number;
  last_error: string | null;
  /** Base64 AES-256 key generated on the device; push content is sealed with it. */
  push_key: string | null;
}

export const MONITOR_TYPES = [
  "http",
  "heartbeat",
  "cf_worker",
  "cf_zone_http",
  "cf_analytics_engine",
  "cf_graphql",
] as const;
export type MonitorType = (typeof MONITOR_TYPES)[number];

export interface Monitor {
  id: string;
  name: string;
  type: MonitorType;
  config: Record<string, unknown>;
  enabled: boolean;
  interval_seconds: number;
  failure_threshold: number;
  recovery_threshold: number;
  severity: Severity;
  service: string | null;
  auto_resolve: boolean;
  state: "unknown" | "ok" | "failing";
  consecutive_failures: number;
  consecutive_successes: number;
  last_checked_at: number | null;
  next_check_at: number;
  last_value: number | null;
  last_message: string | null;
  heartbeat_token: string | null;
  last_heartbeat_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface SilenceMatcher {
  service?: string;
  source?: string;
  severity?: Severity;
  monitor_id?: string;
  title_contains?: string;
}

export interface Silence {
  id: string;
  comment: string;
  matcher: SilenceMatcher;
  starts_at: number;
  ends_at: number;
  created_at: number;
}

export interface IntegrationKey {
  id: string;
  name: string;
  key_prefix: string;
  default_severity: Severity;
  default_service: string | null;
  created_at: number;
  last_used_at: number | null;
}

export interface Settings {
  /** Re-page triggered (un-acknowledged) alerts until someone acks them. */
  escalation: {
    enabled: boolean;
    repeat_interval_minutes: number;
    /** 0 = keep paging until acknowledged. */
    max_repeats: number;
    severities: Severity[];
  };
  /** During quiet hours, alerts below `min_severity` are delivered silently and never re-paged. */
  quiet_hours: {
    enabled: boolean;
    start: string; // "HH:MM"
    end: string; // "HH:MM"
    timezone: string; // IANA, e.g. "America/New_York"
    min_severity: Severity;
  };
  /** Maps severity -> iOS interruption level. `critical` requires Apple's Critical Alerts entitlement. */
  routing: Record<Severity, InterruptionLevel>;
  /** Set true only once Apple has granted the Critical Alerts entitlement. Otherwise critical is downgraded to time-sensitive. */
  critical_alerts_enabled: boolean;
  /** Volume for critical alerts (0.0 – 1.0). */
  critical_volume: number;
  /** Sound file bundled in the iOS app. */
  sound: string;
  /** Send a quiet "Resolved" notification that replaces the original page. */
  notify_on_resolve: boolean;
  /** Storm protection: max pushes per minute across all alerts. */
  max_pushes_per_minute: number;
}

export interface TriggerInput {
  dedup_key?: string;
  title: string;
  body?: string;
  severity?: Severity;
  source: string;
  service?: string | null;
  links?: Link[];
  details?: Record<string, unknown>;
  monitor_id?: string | null;
}

export interface Actor {
  kind: "admin" | "integration" | "system";
  name: string;
}
