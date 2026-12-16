// Shared "is the daily run due?" check for the auto-import and model-health
// routines: once per local calendar day, at/after the configured hour.
// `now`'s LOCAL calendar day is what "already ran today" is measured
// against, matching the hour also being read in local time.
const DEFAULT_DAILY_HOUR = 4;

export function isDailyRunDue(cfg, hour, now = new Date()) {
  if (!cfg || cfg.enabled !== true) return false;
  const h = Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : DEFAULT_DAILY_HOUR;
  if (now.getHours() < h) return false;
  if (!cfg.lastRunAt) return true;

  const last = new Date(cfg.lastRunAt);
  if (Number.isNaN(last.getTime())) return true;

  const sameLocalDay =
    last.getFullYear() === now.getFullYear() &&
    last.getMonth() === now.getMonth() &&
    last.getDate() === now.getDate();

  return !sameLocalDay;
}
