import { mergeSettings } from "./db";
import { SEVERITIES, type InterruptionLevel, type Settings } from "./types";
import { HttpError, clampInt, isSeverity, parseHHMM } from "./util";

const LEVELS: InterruptionLevel[] = ["critical", "time-sensitive", "active", "passive"];

/** Merge a partial settings patch into the current settings and validate the result. */
export function applySettingsPatch(current: Settings, patch: unknown): Settings {
  const s = mergeSettings(current, patch);

  s.escalation.enabled = Boolean(s.escalation.enabled);
  s.escalation.repeat_interval_minutes = clampInt(s.escalation.repeat_interval_minutes, 1, 1440, 5);
  s.escalation.max_repeats = clampInt(s.escalation.max_repeats, 0, 1000, 12);
  if (!Array.isArray(s.escalation.severities) || !s.escalation.severities.every(isSeverity)) {
    throw new HttpError(400, `escalation.severities must be a list of ${SEVERITIES.join(", ")}`);
  }
  s.escalation.severities = [...new Set(s.escalation.severities)];

  const q = s.quiet_hours;
  q.enabled = Boolean(q.enabled);
  if (parseHHMM(String(q.start)) === null || parseHHMM(String(q.end)) === null) {
    throw new HttpError(400, "quiet_hours.start and quiet_hours.end must be HH:MM");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: q.timezone });
  } catch {
    throw new HttpError(400, `quiet_hours.timezone "${q.timezone}" is not a valid IANA time zone`);
  }
  if (!isSeverity(q.min_severity)) throw new HttpError(400, "quiet_hours.min_severity is invalid");

  for (const sev of SEVERITIES) {
    if (!LEVELS.includes(s.routing[sev])) throw new HttpError(400, `routing.${sev} must be one of ${LEVELS.join(", ")}`);
  }

  s.critical_alerts_enabled = Boolean(s.critical_alerts_enabled);
  const vol = Number(s.critical_volume);
  s.critical_volume = Number.isFinite(vol) ? Math.min(1, Math.max(0, vol)) : 1;
  if (typeof s.sound !== "string" || !/^[\w.-]{1,64}$/.test(s.sound)) throw new HttpError(400, "sound must be a file name");
  s.notify_on_resolve = Boolean(s.notify_on_resolve);
  s.max_pushes_per_minute = clampInt(s.max_pushes_per_minute, 0, 1000, 30);
  return s;
}
