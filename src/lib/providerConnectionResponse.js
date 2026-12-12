import { AI_PROVIDERS } from "@/shared/constants/providers";
import {
  ALIBABA_QUOTA_PROVIDERS,
  QUOTA_COOKIE_KEYS,
  validateQuotaCookieInput,
} from "open-sse/config/alibabaQuotaConstants.js";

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
  // DPoP private key bound to a Google AI plan refresh token (upstream 17427458);
  // never a client-displayed field.
  "dpopJwk",
  "alibabaConsoleCookie",
  "qwenCloudCookie",
  "alibabaConsoleSecToken",
  "qwenCloudSecToken",
]);

export function hasQuotaCookieInPsd(providerSpecificData, provider) {
  if (provider !== undefined && !ALIBABA_QUOTA_PROVIDERS.has(provider)) return false;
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

  return {
    ...safe,
    ...(ALIBABA_QUOTA_PROVIDERS.has(connection.provider)
      ? { hasQuotaCookie: hasQuotaCookieInPsd(providerSpecificData, connection.provider) }
      : {}),
    ...(sanitizedProviderSpecificData && Object.keys(sanitizedProviderSpecificData).length > 0
      ? { providerSpecificData: sanitizedProviderSpecificData }
      : {}),
  };
}
