// Per-provider daily health-sweep rules + global health settings, mirroring
// src/lib/modelImport/rules.js (same promise-chain write lock and
// full-object read-modify-write through settings).
import { getSettings, updateSettings } from "@/lib/db/index.js";

let writeChain = Promise.resolve();
function withRulesLock(fn) {
  const run = writeChain.then(fn, fn);
  writeChain = run.catch(() => {});
  return run;
}

export async function getHealthRule(providerId) {
  const settings = await getSettings();
  const rules = settings.autoModelHealthRules || {};
  return Object.hasOwn(rules, providerId) ? rules[providerId] : null;
}

export async function listHealthRules() {
  const settings = await getSettings();
  return settings.autoModelHealthRules || {};
}

export function saveHealthRule(providerId, { enabled } = {}) {
  return withRulesLock(async () => {
    const settings = await getSettings();
    const rules = { ...(settings.autoModelHealthRules || {}) };
    const rule = {
      enabled: enabled === true,
      updatedAt: new Date().toISOString(),
    };
    rules[providerId] = rule;
    await updateSettings({ autoModelHealthRules: rules });
    return rule;
  });
}

const HEALTH_SETTINGS_DEFAULTS = { enabled: false, lastRunAt: null, lastResult: null };

export async function getHealthSettings() {
  const settings = await getSettings();
  return { ...HEALTH_SETTINGS_DEFAULTS, ...(settings.autoModelHealth || {}) };
}

export function saveHealthSettings(patch = {}) {
  return withRulesLock(async () => {
    const current = await getHealthSettings();
    const next = { ...current };
    if (Object.hasOwn(patch, "enabled")) next.enabled = patch.enabled === true;
    if (Object.hasOwn(patch, "lastRunAt")) next.lastRunAt = patch.lastRunAt ?? null;
    if (Object.hasOwn(patch, "lastResult")) next.lastResult = patch.lastResult ?? null;
    await updateSettings({ autoModelHealth: next });
    return next;
  });
}
