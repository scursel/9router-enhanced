import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import {
  parseQuotaData,
  getRemainingPercentage,
  formatQuotaUsage,
  getConnectionQuotaRemaining,
} from "@/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";
import { USAGE_IMPLEMENTED_PROVIDERS } from "../../open-sse/services/usage.js";
import { isUsageEligible } from "@/lib/usageEligibility";

const proxyAwareFetch = vi.hoisted(() => vi.fn());
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch }));

const COOKIE_ALI = "login_aliyunid_ticket=x; cna=anon1";
const COOKIE_QC = "login_qwencloud_ticket=x; cna=anon2";

const CODEXBAR_USAGE_FIXTURE = {
  code: "200",
  data: {
    DataV2: {
      data: {
        data: {
          per5HourPercentage: 0.00099,
          per5HourResetTime: 1_776_100_000_000,
          per1WeekPercentage: 0.0125,
          per1WeekResetTime: 1_776_400_000_000,
          per1MonthPercentage: 0.004,
          per1MonthResetTime: 1_778_000_000_000,
        },
        success: true,
        httpStatus: 200,
      },
      success: true,
      httpStatus: 200,
    },
  },
  successResponse: true,
};

const CODEXBAR_SUBSCRIPTION_FIXTURE = {
  code: "200",
  data: {
    DataV2: {
      data: {
        data: { specCode: "lite" },
        success: true,
        httpStatus: 200,
      },
    },
  },
  successResponse: true,
};

const CODEXBAR_QUOTA_CONFIG_FIXTURE = {
  code: "200",
  data: {
    DataV2: {
      data: {
        data: {
          lite: { five_hour: 80, weekly: 2500, monthly: 10000 },
        },
        success: true,
        httpStatus: 200,
      },
    },
  },
  successResponse: true,
};

function envelopeOk(inner) {
  return {
    successResponse: true,
    data: { DataV2: { data: { success: true, data: inner } } },
  };
}

function jsonResp(body, status = 200, extraHeaders = {}) {
  const hdrs = new Map(Object.entries(extraHeaders).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => hdrs.get(String(k).toLowerCase()) ?? null },
    body: { cancel: vi.fn(async () => {}) },
    text: async () => JSON.stringify(body),
    json: async () => body,
  };
}

function htmlResp(html, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    body: { cancel: vi.fn(async () => {}) },
    text: async () => html,
    json: async () => null,
  };
}

function redirectResp(location, status = 302) {
  const cancel = vi.fn(async () => {});
  return {
    ok: false,
    status,
    headers: { get: (k) => (String(k).toLowerCase() === "location" ? location : null) },
    body: { cancel },
    text: async () => "",
    json: async () => null,
  };
}

function installGateway({ site = "ALIYUN", usage = null, subscription = null, quotaConfig = null } = {}) {
  proxyAwareFetch.mockImplementation(async (url, options = {}) => {
    const u = String(url);
    const method = options.method || "GET";
    if (method === "GET" && (u.includes("token-plan/personal") || u.includes("token-plan-individual"))) {
      return htmlResp('<script>SEC_TOKEN="tok-scrape"</script>');
    }
    if (method === "GET" && u.includes("/tool/user/info.json")) {
      return jsonResp({ secToken: "tok-info" });
    }
    if (method === "POST" && u.includes("/data/api.json")) {
      const api = new URL(u).searchParams.get("api") || "";
      if (api.endsWith("/usage")) {
        return jsonResp(usage ?? (site === "ALIYUN" ? CODEXBAR_USAGE_FIXTURE : envelopeOk({
          per5HourPercentage: 0.1,
          per5HourResetTime: 1_700_000_000_000,
          per1WeekPercentage: 0.25,
          per1WeekResetTime: 1_700_000_000_000,
        })));
      }
      if (api.endsWith("/quota-config")) {
        return jsonResp(quotaConfig ?? CODEXBAR_QUOTA_CONFIG_FIXTURE);
      }
      if (api.endsWith("/subscription")) {
        return jsonResp(subscription ?? CODEXBAR_SUBSCRIPTION_FIXTURE);
      }
    }
    return jsonResp({}, 404);
  });
}

async function loadModule() {
  return import("../../open-sse/services/usage/alibabaTokenPlan.js");
}

describe("alibaba token plan cookie quota", () => {
  beforeAll(() => {
    // Even if env vars are exported in a developer shell, collector must never fall back to them.
    vi.stubEnv("ALIBABA_QUOTA_COOKIE", "login_aliyunid_ticket=env_x");
    vi.stubEnv("QWEN_CLOUD_COOKIE", "login_qwencloud_ticket=env_y");
  });
  afterAll(() => vi.unstubAllEnvs());

  beforeEach(() => {
    proxyAwareFetch.mockReset();
    delete globalThis.__9rAlibabaQuotaCache;
  });
  afterEach(() => {
    vi.useRealTimers();
    delete globalThis.__9rAlibabaQuotaCache;
  });

  describe("resolveConsoleSite and env isolation", () => {
    it("respects cookie-pair boundaries, resolves ambiguity by provider, and ignores env cookies", async () => {
      const { resolveConsoleSite, getAlibabaTokenPlanUsage } = await loadModule();
      expect(resolveConsoleSite(COOKIE_ALI, "qwencloud").key).toBe("ALIYUN");
      expect(resolveConsoleSite(COOKIE_QC, "alitp-intl").key).toBe("QWENCLOUD");
      expect(resolveConsoleSite("note=login_aliyunid_ticket=x", "qwencloud").key).toBe("QWENCLOUD");
      expect(resolveConsoleSite(`${COOKIE_ALI}; ${COOKIE_QC}`, "qwencloud").key).toBe("QWENCLOUD");
      expect(resolveConsoleSite(`${COOKIE_ALI}; ${COOKIE_QC}`, "alitp-intl").key).toBe("ALIYUN");

      const missingAli = await getAlibabaTokenPlanUsage({ provider: "alitp-intl", connectionId: "no-env-1" });
      const missingQc = await getAlibabaTokenPlanUsage({ provider: "qwencloud", connectionId: "no-env-2" });
      expect(proxyAwareFetch).not.toHaveBeenCalled();
      expect(missingAli.message).toMatch(/modelstudio\.console\.alibabacloud\.com/);
      expect(missingQc.message).toMatch(/home\.qwencloud\.com/);
      expect(missingAli.message).not.toMatch(/^(Usage API not implemented|Usage not available)/);
    });
  });

  describe("parseAlibabaGatewayEnvelope", () => {
    it("accepts CodexBar fixtures without inner code SUCCESS and expands embedded JSON", async () => {
      const { parseAlibabaGatewayEnvelope } = await loadModule();
      expect(parseAlibabaGatewayEnvelope(CODEXBAR_USAGE_FIXTURE).ok).toBe(true);
      expect(parseAlibabaGatewayEnvelope(CODEXBAR_SUBSCRIPTION_FIXTURE).payload.specCode).toBe("lite");
      expect(parseAlibabaGatewayEnvelope(CODEXBAR_QUOTA_CONFIG_FIXTURE).payload.lite.weekly).toBe(2500);

      const embedded = parseAlibabaGatewayEnvelope({
        successResponse: true,
        data: {
          DataV2: {
            data: JSON.stringify({
              success: "true",
              data: JSON.stringify({ per1WeekPercentage: 0.2 }),
            }),
          },
        },
      });
      expect(embedded.ok).toBe(true);
      expect(embedded.payload.per1WeekPercentage).toBe(0.2);
    });

    it("prefers actionable inner/outer error codes over benign 200 or generic messages", async () => {
      const { parseAlibabaGatewayEnvelope } = await loadModule();
      const parsed = parseAlibabaGatewayEnvelope({
        code: "200",
        successResponse: false,
        data: { DataV2: { data: { success: false, errorCode: "NotLogined", errorMsg: "expired" } } },
      });
      expect(parsed.ok).toBe(false);
      expect(parsed.error.code).toBe("NotLogined");

      const outerWins = parseAlibabaGatewayEnvelope({
        code: "PostonlyOrTokenError",
        successResponse: false,
        data: { DataV2: { data: { success: false, message: "generic inner failure" } } },
      });
      expect(outerWins.ok).toBe(false);
      expect(outerWins.error.code).toBe("PostonlyOrTokenError");
    });
  });

  describe("cookie validation", () => {
    it.each([
      ["alitp-intl", ".alibabacloud.com", "login_aliyunid_ticket"],
      ["qwencloud", ".qwencloud.com", "login_qwencloud_ticket"],
    ])("normalizes stored browser exports before fetching %s quota", async (provider, domain, name) => {
      installGateway({ site: provider === "qwencloud" ? "QWENCLOUD" : "ALIYUN" });
      const entry = { domain, name, value: "sample", path: "/", hostOnly: false };
      const quotaCookie = JSON.stringify([
        entry,
        { ...entry, name: "outside", domain: ".example.org" },
        { ...entry, name: "old", expirationDate: 1 },
        { ...entry, name: "private", path: "/private" },
        { ...entry, name: "single_host", hostOnly: true },
      ], null, 2);
      const { getAlibabaTokenPlanUsage } = await loadModule();
      const result = await getAlibabaTokenPlanUsage({ provider, providerSpecificData: { quotaCookie } });
      expect(result.status).toBe("ok");
      const post = proxyAwareFetch.mock.calls.find(([, options]) => options.method === "POST");
      expect(post[1].headers.Cookie).toBe(name + "=sample");
    });

    it("rejects leading/trailing CRLF, embedded control bytes, >0xFF, non-strings, and blank cookies before fetch", async () => {
      const { getAlibabaTokenPlanUsage } = await loadModule();
      const badInputs = [
        "\r\nlogin_aliyunid_ticket=x",
        "login_aliyunid_ticket=x\r\n",
        "login_aliyunid_ticket=x\u0100",
        "\tlogin_aliyunid_ticket=x",
        "   ",
        "Cookie:   ",
        "[invalid json]",
        '{"cookies":[]}',
        "[]",
        JSON.stringify([{ name: "login_aliyunid_ticket", value: "x;y=z", domain: ".alibabacloud.com", path: "/" }]),
        12345,
        { raw: "x" },
      ];
      for (const bad of badInputs) {
        proxyAwareFetch.mockClear();
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const res = await getAlibabaTokenPlanUsage({
          provider: "alitp-intl",
          connectionId: "c-bad",
          providerSpecificData: { quotaCookie: bad, alibabaConsoleCookie: COOKIE_ALI },
        });
        expect(proxyAwareFetch).not.toHaveBeenCalled();
        expect(res.quotas).toEqual({});
        expect(res.message).toMatch(/inválido/i);
        expect(JSON.stringify(res)).not.toContain("login_aliyunid_ticket");
        expect(JSON.stringify(warn.mock.calls)).not.toContain("login_aliyunid_ticket");
        warn.mockRestore();
      }
    });

    it("strips Cookie: prefix and handles raw % in cookie pairs without throwing URIError", async () => {
      installGateway();
      const { getAlibabaTokenPlanUsage } = await loadModule();
      const res = await getAlibabaTokenPlanUsage({
        provider: "alitp-intl",
        connectionId: "c-pct",
        providerSpecificData: {
          quotaCookie: "Cookie: login_aliyunid_ticket=x; cna=100%abc; login_aliyunid_csrf=%ZZ",
        },
      });
      expect(res.status).toBe("ok");
      const postCall = proxyAwareFetch.mock.calls.find((c) => c[1]?.method === "POST");
      expect(postCall[1].headers.Cookie).toBe("login_aliyunid_ticket=x; cna=100%abc; login_aliyunid_csrf=%ZZ");
      expect(postCall[1].headers["x-xsrf-token"]).toBe("%ZZ");
    });
  });

  describe("upstream wire contracts and transport flags", () => {
    it("sends full CodexBar/OmniRoute cornerstone contract, redirect:manual, and strictTls:true on ALIYUN", async () => {
      installGateway({ site: "ALIYUN" });
      const { getAlibabaTokenPlanUsage } = await loadModule();
      const res = await getAlibabaTokenPlanUsage({
        provider: "alitp-intl",
        connectionId: "conn-ali-wire",
        providerSpecificData: { quotaCookie: `${COOKIE_ALI}; login_aliyunid_csrf=csrf1` },
      });
      expect(res.status).toBe("ok");
      expect(res.plan).toBe("Alibaba Token Plan (lite)");
      expect(res.quotas["Weekly window"].used).toBe(31.25);

      for (const [, opts] of proxyAwareFetch.mock.calls) {
        expect(opts.redirect).toBe("manual");
        expect(opts.strictTls).toBe(true);
      }

      const posts = proxyAwareFetch.mock.calls.filter((c) => c[1]?.method === "POST");
      const usagePost = posts.find((c) => String(c[0]).includes("usage"));
      const quotaCfgPost = posts.find((c) => String(c[0]).includes("quota-config"));
      const subPost = posts.find((c) => String(c[0]).includes("subscription"));

      const usageParams = JSON.parse(new URLSearchParams(String(usagePost[1].body)).get("params"));
      const cs = usageParams.Data.cornerstoneParam;
      expect(cs.console).toBe("ONE_CONSOLE");
      expect(cs.protocol).toBe("V2");
      expect(cs.productCode).toBe("p_efm");
      expect(cs.xsp_lang).toBe("en-US");
      expect(cs.consoleSite).toBe("MODELSTUDIO_ALBABACLOUD");
      expect(cs.switchUserType).toBe(3);
      expect(cs.userNickName).toBe("");
      expect(cs.userPrincipalName).toBe("");
      expect(cs.feURL).toBe(
        "https://modelstudio.console.alibabacloud.com/ap-southeast-1/?tab=plan#/efm/subscription/token-plan/personal",
      );
      expect(cs["X-Anonymous-Id"]).toBe("anon1");
      expect(cs.switchAgent).toBeUndefined();
      expect(usagePost[1].headers.Referer).toBe(cs.feURL);
      expect(usagePost[1].headers["x-xsrf-token"]).toBe("csrf1");
      expect(usagePost[1].headers["x-csrf-token"]).toBe("csrf1");
      expect(usageParams.Data.commodityCode).toBe("sfm_tokenplansolo_public_intl");

      const qcParams = JSON.parse(new URLSearchParams(String(quotaCfgPost[1].body)).get("params"));
      expect(qcParams.Data.commodityCode).toBeUndefined();
      const subParams = JSON.parse(new URLSearchParams(String(subPost[1].body)).get("params"));
      expect(subParams.Data.commodityCode).toBe("sfm_tokenplansolo_public_intl");
    });

    it("sends QWENCLOUD contract including commodityCode on quota-config and home.qwencloud.com navigation", async () => {
      installGateway({ site: "QWENCLOUD" });
      const { getAlibabaTokenPlanUsage } = await loadModule();
      const res = await getAlibabaTokenPlanUsage({
        provider: "qwencloud",
        connectionId: "conn-qc-wire",
        providerSpecificData: { quotaCookie: COOKIE_QC },
      });
      expect(res.status).toBe("ok");
      expect(res.plan).toBe("QwenCloud Token Plan (lite)");
      const getCall = proxyAwareFetch.mock.calls.find((c) => c[1]?.method === "GET");
      expect(String(getCall[0])).toBe("https://home.qwencloud.com/billing/subscription/token-plan-individual");

      const qcPost = proxyAwareFetch.mock.calls.find(
        (c) => c[1]?.method === "POST" && String(c[0]).includes("quota-config"),
      );
      const qcParams = JSON.parse(new URLSearchParams(String(qcPost[1].body)).get("params"));
      expect(qcParams.Data.commodityCode).toBe("sfm_tokenplansolo_public_intl");
      expect(qcParams.Data.cornerstoneParam.console).toBe("ONE_CONSOLE");
      expect(qcParams.Data.cornerstoneParam.consoleSite).toBe("QWENCLOUD");
      expect(qcParams.Data.cornerstoneParam.switchUserType).toBeUndefined();
      expect(qcPost[1].headers.Referer).toBe("https://home.qwencloud.com/");
    });
  });

  describe("window validation, monthly pairing, clamp, and sanitization", () => {
    it("pairs each monthly alias with its own reset, sanitizes specCode, and preserves limitReached", async () => {
      proxyAwareFetch.mockImplementation(async (url, options = {}) => {
        if (options.method === "GET") return htmlResp('<script>SEC_TOKEN="tok"</script>');
        const body = String(options.body || "");
        if (body.includes("usage")) {
          return jsonResp(
            envelopeOk({
              perBillMonthPercentage: 1.2,
              perBillMonthResetTime: 1_700_000_000,
              per1MonthResetTime: 1_800_000_000_000, // belongs to another alias and must not mix
              per5HourPercentage: 0.25,
              per5HourResetTime: 1_700_000_000_000,
            }),
          );
        }
        if (body.includes("subscription")) {
          return jsonResp(envelopeOk({ spec_code: "pro<script>alert(1)" }));
        }
        return jsonResp(envelopeOk({ configMap: {} }));
      });
      const { getAlibabaTokenPlanUsage } = await loadModule();
      const res = await getAlibabaTokenPlanUsage({
        provider: "alitp-intl",
        connectionId: "conn-pair",
        providerSpecificData: { quotaCookie: COOKIE_ALI },
      });
      expect(res.plan).toBe("Alibaba Token Plan");
      expect(res.quotas["Monthly window"].used).toBe(100);
      expect(res.quotas["Monthly window"].remainingPercentage).toBe(0);
      expect(res.quotas["Monthly window"].limitReached).toBe(true);
      expect(res.quotas["Monthly window"].resetAt).toBe("2023-11-14T22:13:20.000Z");
      expect(res.quotas["Monthly window"]).not.toHaveProperty("remaining");

      const rows = parseQuotaData("alitp-intl", res);
      const monthly = rows.find((r) => r.name === "Monthly window");
      expect(monthly.limitReached).toBe(true);
      expect(getRemainingPercentage(monthly)).toBe(0);
      expect(formatQuotaUsage(monthly)).toContain("100");
      expect(getConnectionQuotaRemaining({ id: "c" }, { c: { quotas: [monthly] } })).toBe(0);
    });

    it("never caches malformed window payloads as status ok and does not trigger H8 on retry failure", async () => {
      let attempt = 0;
      proxyAwareFetch.mockImplementation(async (url, options = {}) => {
        if (options.method === "GET") return htmlResp("");
        const body = String(options.body || "");
        if (body.includes("usage")) {
          attempt += 1;
          if (attempt === 1) {
            return jsonResp(envelopeOk({ per1WeekPercentage: "abc", per5HourPercentage: true }));
          }
          return jsonResp({ error: "bad gateway" }, 502);
        }
        return jsonResp(envelopeOk({}));
      });
      const { getAlibabaTokenPlanUsage } = await loadModule();
      const res = await getAlibabaTokenPlanUsage({
        provider: "alitp-intl",
        connectionId: "conn-malformed",
        providerSpecificData: { quotaCookie: COOKIE_ALI },
        emptyUsageRetryDelayMs: 1,
      });
      expect(attempt).toBe(2);
      expect(res.status).not.toBe("ok");
      expect(res.quotas).toEqual({});
      expect(res.message).toMatch(/temporariamente indispon/i);
      expect(res.message).not.toContain("Team/China");
      expect(globalThis.__9rAlibabaQuotaCache.usage.size).toBe(0);
    });
  });

  describe("session/token errors and negative-cache recovery", () => {
    it("retries token errors once skipping stale override/cookie sec_token and falls back to user-info", async () => {
      const sentTokens = [];
      proxyAwareFetch.mockImplementation(async (url, options = {}) => {
        const u = String(url);
        if (options.method === "GET" && u.includes("token-plan")) return htmlResp("", 500);
        if (options.method === "GET" && u.includes("/tool/user/info.json")) {
          return jsonResp({ nested: { payload: JSON.stringify({ sec_token: "tok-from-info" }) } });
        }
        const tok = new URLSearchParams(String(options.body || "")).get("sec_token");
        if (u.includes("usage")) {
          sentTokens.push(tok);
          if (sentTokens.length === 1) {
            return jsonResp({ data: { DataV2: { data: { success: false, errorCode: "PostonlyOrTokenError" } } } });
          }
          return jsonResp(CODEXBAR_USAGE_FIXTURE);
        }
        if (u.includes("subscription")) return jsonResp(CODEXBAR_SUBSCRIPTION_FIXTURE);
        return jsonResp(CODEXBAR_QUOTA_CONFIG_FIXTURE);
      });
      const { getAlibabaTokenPlanUsage } = await loadModule();
      const res = await getAlibabaTokenPlanUsage({
        provider: "alitp-intl",
        connectionId: "conn-tok-retry",
        providerSpecificData: {
          quotaCookie: `${COOKIE_ALI}; sec_token=stale-cookie-sec`,
          alibabaConsoleSecToken: "stale-cookie-sec",
        },
      });
      expect(sentTokens).toEqual(["stale-cookie-sec", "tok-from-info"]);
      expect(res.status).toBe("ok");
    });

    it("restricts ALIYUN fallback strictly to NotLogined and preserves fallback consoleSite across metadata", async () => {
      const seenSites = [];
      proxyAwareFetch.mockImplementation(async (url, options = {}) => {
        if (options.method === "GET") return htmlResp("");
        const body = String(options.body || "");
        const params = JSON.parse(new URLSearchParams(body).get("params") || "{}");
        seenSites.push(`${params.Api}:${params.Data.cornerstoneParam.consoleSite}`);
        if (params.Data.cornerstoneParam.consoleSite === "MODELSTUDIO_ALBABACLOUD") {
          return jsonResp({ data: { DataV2: { data: { success: false, errorCode: "NotLogined" } } } });
        }
        if (body.includes("usage")) return jsonResp(CODEXBAR_USAGE_FIXTURE);
        if (body.includes("subscription")) return jsonResp(CODEXBAR_SUBSCRIPTION_FIXTURE);
        return jsonResp(CODEXBAR_QUOTA_CONFIG_FIXTURE);
      });
      const { getAlibabaTokenPlanUsage } = await loadModule();
      const res = await getAlibabaTokenPlanUsage({
        provider: "alitp-intl",
        connectionId: "conn-fb-ok",
        providerSpecificData: { quotaCookie: COOKIE_ALI },
      });
      expect(res.status).toBe("ok");
      expect(seenSites).toContain("zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/subscription:ALIYUN");
      expect(seenSites).toContain("zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/quota-config:ALIYUN");

      // 401 must NOT retry ALIYUN fallback
      seenSites.length = 0;
      proxyAwareFetch.mockImplementation(async (url, options = {}) => {
        if (options.method === "GET") return htmlResp("");
        const body = String(options.body || "");
        const params = JSON.parse(new URLSearchParams(body).get("params") || "{}");
        seenSites.push(params.Data.cornerstoneParam.consoleSite);
        return jsonResp({}, 401);
      });
      const res401 = await getAlibabaTokenPlanUsage({
        provider: "alitp-intl",
        connectionId: "conn-401-nofb",
        providerSpecificData: { quotaCookie: COOKIE_ALI },
      });
      expect(res401.message).toMatch(/expirada/i);
      expect(seenSites).toEqual(["MODELSTUDIO_ALBABACLOUD"]);
    });

    it("clears negative cache when a forced refresh succeeds (R4)", async () => {
      let failAuth = true;
      proxyAwareFetch.mockImplementation(async (url, options = {}) => {
        if (options.method === "GET") return htmlResp('<script>SEC_TOKEN="tok"</script>');
        if (failAuth) return jsonResp({}, 401);
        const u = String(url);
        if (u.includes("usage")) return jsonResp(CODEXBAR_USAGE_FIXTURE);
        if (u.includes("subscription")) return jsonResp(CODEXBAR_SUBSCRIPTION_FIXTURE);
        return jsonResp(CODEXBAR_QUOTA_CONFIG_FIXTURE);
      });
      const { getAlibabaTokenPlanUsage } = await loadModule();
      const ctx = {
        provider: "alitp-intl",
        connectionId: "conn-r4",
        providerSpecificData: { quotaCookie: COOKIE_ALI },
      };
      const expired = await getAlibabaTokenPlanUsage(ctx);
      expect(expired.message).toMatch(/expirada/i);

      failAuth = false;
      const forcedOk = await getAlibabaTokenPlanUsage({ ...ctx, force: true });
      expect(forcedOk.status).toBe("ok");

      proxyAwareFetch.mockClear();
      const normalAfter = await getAlibabaTokenPlanUsage(ctx);
      expect(normalAfter.status).toBe("ok");
      expect(proxyAwareFetch).not.toHaveBeenCalled();
    });

    it("caches failed empty sec_token discovery for only 60s, not 1h", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-03T12:00:00Z"));
      let scrapeWorks = false;
      proxyAwareFetch.mockImplementation(async (url, options = {}) => {
        const u = String(url);
        if (options.method === "GET" && u.includes("token-plan")) {
          return scrapeWorks ? htmlResp('<script>SEC_TOKEN="recovered-tok"</script>') : htmlResp("", 500);
        }
        if (options.method === "GET") return jsonResp({}, 500);
        if (u.includes("usage")) return jsonResp(CODEXBAR_USAGE_FIXTURE);
        if (u.includes("subscription")) return jsonResp(CODEXBAR_SUBSCRIPTION_FIXTURE);
        return jsonResp(CODEXBAR_QUOTA_CONFIG_FIXTURE);
      });
      const { getAlibabaTokenPlanUsage } = await loadModule();
      const ctx = {
        provider: "alitp-intl",
        connectionId: "conn-short-empty-sec",
        providerSpecificData: { quotaCookie: COOKIE_ALI },
      };
      await getAlibabaTokenPlanUsage(ctx);
      expect(globalThis.__9rAlibabaQuotaCache.secToken.values().next().value.isEmpty).toBe(true);

      scrapeWorks = true;
      vi.advanceTimersByTime(65_000);
      await getAlibabaTokenPlanUsage({ ...ctx, force: true });
      const postUsage = proxyAwareFetch.mock.calls.filter(
        (c) => c[1]?.method === "POST" && String(c[0]).includes("usage"),
      );
      expect(new URLSearchParams(String(postUsage.at(-1)[1].body)).get("sec_token")).toBe("recovered-tok");
    });
  });

  describe("redirects, cache bounds, ID collision, and module reload", () => {
    it("enforces 3-hop cap on same-origin redirects and ignores benign cross-origin non-login redirects", async () => {
      const getUrls = [];
      proxyAwareFetch.mockImplementation(async (url, options = {}) => {
        const u = String(url);
        if (options.method === "GET" && !u.includes("/tool/user/info.json")) {
          getUrls.push(u);
          if (getUrls.length <= 4) return redirectResp(`/hop-${getUrls.length}`);
          return htmlResp("");
        }
        if (options.method === "GET") return jsonResp({ secToken: "info-tok" });
        if (u.includes("usage")) return jsonResp(CODEXBAR_USAGE_FIXTURE);
        if (u.includes("subscription")) return jsonResp(CODEXBAR_SUBSCRIPTION_FIXTURE);
        return jsonResp(CODEXBAR_QUOTA_CONFIG_FIXTURE);
      });
      const { getAlibabaTokenPlanUsage } = await loadModule();
      const resCap = await getAlibabaTokenPlanUsage({
        provider: "alitp-intl",
        connectionId: "conn-hop-cap",
        providerSpecificData: { quotaCookie: COOKIE_ALI },
      });
      expect(resCap.status).toBe("ok");
      expect(getUrls).toHaveLength(4); // initial + 3 hops max

      proxyAwareFetch.mockImplementation(async (url, options = {}) => {
        const u = String(url);
        if (options.method === "GET" && u.includes("token-plan")) {
          return redirectResp("https://docs.alibabacloud.com/help");
        }
        if (options.method === "GET") return jsonResp({}, 404);
        if (u.includes("usage")) return jsonResp(CODEXBAR_USAGE_FIXTURE);
        if (u.includes("subscription")) return jsonResp(CODEXBAR_SUBSCRIPTION_FIXTURE);
        return jsonResp(CODEXBAR_QUOTA_CONFIG_FIXTURE);
      });
      const benign = await getAlibabaTokenPlanUsage({
        provider: "alitp-intl",
        connectionId: "conn-benign-xorigin",
        providerSpecificData: { quotaCookie: COOKIE_ALI },
      });
      expect(benign.status).toBe("ok");

      proxyAwareFetch.mockImplementation(async () => redirectResp("https://account.alibabacloud.com/login"));
      const expired = await getAlibabaTokenPlanUsage({
        provider: "alitp-intl",
        connectionId: "conn-login-xorigin",
        providerSpecificData: { quotaCookie: COOKIE_ALI },
      });
      expect(expired.message).toMatch(/expirada/i);
    });

    it("dedupes concurrent calls to 1 usage POST, isolates ID 1 vs 1:foo, expires lastGood, and aborts in-flight across vi.resetModules()", async () => {
      installGateway();
      const mod1 = await loadModule();
      await Promise.all([
        mod1.getAlibabaTokenPlanUsage({
          provider: "alitp-intl",
          connectionId: "1",
          providerSpecificData: { quotaCookie: COOKIE_ALI },
        }),
        mod1.getAlibabaTokenPlanUsage({
          provider: "alitp-intl",
          connectionId: "1",
          providerSpecificData: { quotaCookie: COOKIE_ALI },
        }),
      ]);
      const usagePosts = proxyAwareFetch.mock.calls.filter(
        (c) => c[1]?.method === "POST" && String(c[0]).includes("usage"),
      );
      expect(usagePosts).toHaveLength(1);

      await mod1.getAlibabaTokenPlanUsage({
        provider: "alitp-intl",
        connectionId: "1:foo",
        providerSpecificData: { quotaCookie: COOKIE_ALI },
      });
      mod1.invalidateAlibabaTokenPlanCache("1");
      expect([...globalThis.__9rAlibabaQuotaCache.usage.values()].some((e) => e.connectionId === "1:foo")).toBe(true);
      expect([...globalThis.__9rAlibabaQuotaCache.usage.values()].some((e) => e.connectionId === "1")).toBe(false);

      // In-flight invalidation from another module instance aborts old work and blocks cache write
      let capturedSignal;
      let resolvePending;
      proxyAwareFetch.mockImplementationOnce(
        (url, options) =>
          new Promise((resolve) => {
            capturedSignal = options.signal;
            resolvePending = () => resolve(htmlResp('<script>SEC_TOKEN="tok"</script>'));
          }),
      );
      const pendingCall = mod1.getAlibabaTokenPlanUsage({
        provider: "alitp-intl",
        connectionId: "race-1",
        providerSpecificData: { quotaCookie: COOKIE_ALI },
      });
      vi.resetModules();
      const mod2 = await loadModule();
      mod2.invalidateAlibabaTokenPlanCache("race-1");
      expect(capturedSignal.aborted).toBe(true);
      resolvePending();
      await pendingCall;
      expect([...globalThis.__9rAlibabaQuotaCache.usage.values()].some((e) => e.connectionId === "race-1")).toBe(false);

      // Expired lastGood is evicted instead of served during outage
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-03T12:00:00Z"));
      installGateway();
      await mod2.getAlibabaTokenPlanUsage({
        provider: "alitp-intl",
        connectionId: "ttl-lastgood",
        providerSpecificData: { quotaCookie: COOKIE_ALI },
      });
      vi.advanceTimersByTime(21 * 60 * 1000);
      proxyAwareFetch.mockImplementation(async (url, opts) => {
        if (opts.method === "GET") return htmlResp("");
        throw new Error("network down");
      });
      const outage = await mod2.getAlibabaTokenPlanUsage({
        provider: "alitp-intl",
        connectionId: "ttl-lastgood",
        providerSpecificData: { quotaCookie: COOKIE_ALI },
      });
      expect(outage.quotas).toEqual({});
      expect(outage.message).toMatch(/falha de rede/i);
    });

    it("fails closed without outbound calls when unresolvedRequiredProxy or non-HTTPS relay is set", async () => {
      const { getAlibabaTokenPlanUsage } = await loadModule();
      const blockedPool = await getAlibabaTokenPlanUsage({
        provider: "alitp-intl",
        connectionId: "proxy-bad-1",
        providerSpecificData: { quotaCookie: COOKIE_ALI },
        proxyOptions: { proxyPoolId: "pool-inactive", strictProxy: true, unresolvedRequiredProxy: true },
      });
      expect(proxyAwareFetch).not.toHaveBeenCalled();
      expect(blockedPool.message).toMatch(/proxy ou relay/i);

      const blockedRelay = await getAlibabaTokenPlanUsage({
        provider: "qwencloud",
        connectionId: "proxy-bad-2",
        providerSpecificData: { quotaCookie: COOKIE_QC },
        proxyOptions: { vercelRelayUrl: "http://relay.example/relay", strictProxy: true },
      });
      expect(proxyAwareFetch).not.toHaveBeenCalled();
      expect(blockedRelay.message).toMatch(/proxy ou relay/i);
    });

    it("real proxyAwareFetch enforces HTTPS relay and blocks env proxy fallback under cookie strict options", async () => {
      const actualProxy = await vi.importActual("../../open-sse/utils/proxyFetch.js");
      vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:9999");
      await expect(
        actualProxy.proxyAwareFetch(
          "https://bailian-singapore-cs.alibabacloud.com/data/api.json",
          { method: "POST", requireHttpsRelay: true },
          { vercelRelayUrl: "http://plaintext-relay.example", strictProxy: true, requireHttpsRelay: true },
        ),
      ).rejects.toThrow(/HTTPS relay URL is required/);
      await expect(
        actualProxy.proxyAwareFetch(
          "https://bailian-singapore-cs.alibabacloud.com/data/api.json",
          { method: "POST" },
          {
            proxyPoolId: "p-off",
            proxyIntended: true,
            strictProxy: true,
            disableEnvFallback: true,
          },
        ),
      ).rejects.toThrow(/Proxy required but none resolved/);
    });

    it("marks alitp-intl and qwencloud usage-eligible and omits phantom qwen-cloud-token-plan", () => {
      expect(USAGE_IMPLEMENTED_PROVIDERS).toContain("alitp-intl");
      expect(USAGE_IMPLEMENTED_PROVIDERS).toContain("qwencloud");
      expect(USAGE_IMPLEMENTED_PROVIDERS).not.toContain("qwen-cloud-token-plan");
      expect(isUsageEligible({ provider: "alitp-intl", authType: "apikey" })).toBe(true);
      expect(isUsageEligible({ provider: "qwencloud", authType: "apikey" })).toBe(true);
    });
  });
});
