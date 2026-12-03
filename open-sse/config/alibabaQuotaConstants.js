export const ALIBABA_QUOTA_PROVIDERS = new Set(["alitp-intl", "qwencloud"]);

export const QUOTA_COOKIE_KEYS = [
  "quotaCookie",
  "alibabaConsoleCookie",
  "qwenCloudCookie",
  "cookie",
];

export const ALIBABA_SEC_TOKEN_KEYS = [
  "alibabaConsoleSecToken",
  "qwenCloudSecToken",
];

export const USAGE_TTL_MS = 5 * 60 * 1000;
export const TIER_TTL_MS = 60 * 60 * 1000;
export const NEGATIVE_TTL_MS = 5 * 60 * 1000;
export const EMPTY_TOKEN_RETRY_TTL_MS = 60 * 1000;
export const LAST_GOOD_TTL_MS = 20 * 60 * 1000;
export const REQUEST_TIMEOUT_MS = 12_000;
export const OVERALL_DEADLINE_MS = 25_000;
export const MAX_RESPONSE_BYTES = 512 * 1024;
export const MAP_CAP = 200;

export const GATEWAY_PRODUCT = "sfm_bailian";
export const GATEWAY_ACTION = "IntlBroadScopeAspnGateway";
export const GATEWAY_REGION = "ap-southeast-1";
export const COMMODITY_CODE = "sfm_tokenplansolo_public_intl";
export const API_PREFIX = "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/";
export const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

export const SITE = {
  ALIYUN: {
    key: "ALIYUN",
    consoleSitePrimary: "MODELSTUDIO_ALBABACLOUD",
    consoleSiteFallback: "ALIYUN",
    domain: "modelstudio.console.alibabacloud.com",
    gatewayHost: "https://bailian-singapore-cs.alibabacloud.com",
    dashboardUrl:
      "https://modelstudio.console.alibabacloud.com/ap-southeast-1/?tab=plan#/efm/subscription/token-plan/personal",
    refererUrl:
      "https://modelstudio.console.alibabacloud.com/ap-southeast-1/?tab=plan#/efm/subscription/token-plan/personal",
    secTokenKey: "alibabaConsoleSecToken",
    includeCommodityOnQuotaConfig: false,
    includeUserFields: true,
    planLabel: "Alibaba Token Plan",
    missingCookieMessage:
      "Cole o cookie de sessão do console em modelstudio.console.alibabacloud.com (aba Token Plan) no campo Cookie do Console desta conexão.",
  },
  QWENCLOUD: {
    key: "QWENCLOUD",
    consoleSitePrimary: "QWENCLOUD",
    consoleSiteFallback: "QWENCLOUD",
    domain: "home.qwencloud.com",
    gatewayHost: "https://cs-data.qwencloud.com",
    dashboardUrl: "https://home.qwencloud.com/billing/subscription/token-plan-individual",
    refererUrl: "https://home.qwencloud.com/",
    secTokenKey: "qwenCloudSecToken",
    includeCommodityOnQuotaConfig: true,
    includeUserFields: false,
    planLabel: "QwenCloud Token Plan",
    missingCookieMessage:
      "Cole o cookie de sessão do console em home.qwencloud.com (Token Plan individual) no campo Cookie do Console desta conexão.",
  },
};

export const WINDOW_SPECS = [
  {
    label: "5-hour window",
    pairs: [["per5HourPercentage", "per5HourResetTime"]],
    tierKeys: ["five_hour", "fiveHour"],
  },
  {
    label: "Weekly window",
    pairs: [["per1WeekPercentage", "per1WeekResetTime"]],
    tierKeys: ["weekly"],
  },
  {
    label: "Monthly window",
    pairs: [
      ["perBillMonthPercentage", "perBillMonthResetTime"],
      ["perMonthPercentage", "perMonthResetTime"],
      ["per1MonthPercentage", "per1MonthResetTime"],
    ],
    tierKeys: ["monthly"],
  },
];

export const SAFE_TIER_RE = /^[A-Za-z0-9 ._/-]{1,40}$/;

const LOGIN_REDIRECT_HOSTS = new Set([
  "account.alibabacloud.com",
  "signin.alibabacloud.com",
  "login.alibabacloud.com",
  "passport.aliyun.com",
  "account.aliyun.com",
  "login.aliyun.com",
  "login.qwencloud.com",
  "auth.qwencloud.com",
]);

const LOGIN_REDIRECT_PATH_RE = /(?:^|\/)(?:login|signin|sign-in|oauth)(?:[/?#]|$)/i;

/**
 * Determine whether a redirect target URL points to an authentication/login endpoint.
 * @param {URL} urlObj
 * @returns {boolean}
 */
export function isLoginRedirectUrl(urlObj) {
  if (!urlObj || typeof urlObj.hostname !== "string") return false;
  const host = urlObj.hostname.toLowerCase();
  if (LOGIN_REDIRECT_HOSTS.has(host)) return true;
  if (host.startsWith("login.") || host.startsWith("signin.") || host.startsWith("account.")) {
    return true;
  }
  return LOGIN_REDIRECT_PATH_RE.test(urlObj.pathname || "");
}

/**
 * Validate raw cookie input strictly before strip/trim so control bytes or non-ASCII
 * at boundaries cannot be silently trimmed or passed to Undici Headers.
 * @param {unknown} raw
 * @returns {{ kind: "absent" | "empty" | "blank" | "invalid" | "valid", value: string }}
 */
export function validateQuotaCookieInput(raw) {
  if (raw === undefined || raw === null) {
    return { kind: "absent", value: "" };
  }
  if (typeof raw !== "string") {
    return { kind: "invalid", value: "" };
  }
  if (raw === "") {
    return { kind: "empty", value: "" };
  }
  if (/[^\x20-\x7E]/.test(raw)) {
    return { kind: "invalid", value: "" };
  }
  const normalized = raw.replace(/^cookie:\s*/i, "").trim();
  if (!normalized) {
    return { kind: "blank", value: "" };
  }
  return { kind: "valid", value: normalized };
}
