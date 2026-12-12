// Display-only API key masking (upstream ea51fca8): short keys are fully
// hidden; longer keys show only the first 6 and last 4 characters.
export function maskApiKey(key) {
  if (typeof key !== "string" || !key) return "";
  return key.length <= 12 ? "••••" : `${key.slice(0, 6)}…${key.slice(-4)}`;
}

export default maskApiKey;
