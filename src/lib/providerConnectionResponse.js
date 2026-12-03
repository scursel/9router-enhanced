import { AI_PROVIDERS } from "@/shared/constants/providers";
import { QUOTA_COOKIE_KEYS, validateQuotaCookieInput } from "open-sse/config/alibabaQuotaConstants.js";

export function usesAwsCredentialForm(provider) {
  return AI_PROVIDERS[provider]?.credentialForm === "aws";
}

export const SECRET_PROVIDER_SPECIFIC_KEYS = new Set([
  "cookie",
  "quotaCookie",
  "clientSecret",
  "copilotToken",
  "storageState",
  "mimoPassToken",
  "opendesignControlKey",
  "sessionToken",
  "alibabaConsoleCookie",
  "qwenCloudCookie",
  "alibabaConsoleSecToken",
  "qwenCloudSecToken",
]);

export function hasQuotaCookieInPsd(providerSpecificData) {
  if (!providerSpecificData || typeof providerSpecificData !== "object") return false;
  return QUOTA_COOKIE_KEYS.some(
    (k) => validateQuotaCookieInput(providerSpecificData[k]).kind === "valid",
  );
}

export function toProviderConnectionResponse(connection) {
  const { apiKey, accessToken, refreshToken, idToken, providerSpecificData, ...safe } = connection;

  // Redact secret keys and derived flags from nested providerSpecificData
  let sanitizedProviderSpecificData = providerSpecificData;
  if (providerSpecificData && typeof providerSpecificData === "object") {
    sanitizedProviderSpecificData = { ...providerSpecificData };
    delete sanitizedProviderSpecificData.hasQuotaCookie;
    for (const key of SECRET_PROVIDER_SPECIFIC_KEYS) {
      delete sanitizedProviderSpecificData[key];
    }
  }

  return { ...safe, hasQuotaCookie: hasQuotaCookieInPsd(providerSpecificData), ...(sanitizedProviderSpecificData && Object.keys(sanitizedProviderSpecificData).length > 0 ? { providerSpecificData: sanitizedProviderSpecificData } : {}) };
}
