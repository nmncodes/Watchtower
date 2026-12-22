import { prisma } from "@/lib/prisma";
import type {
  CheckStatus,
  MonitorStatus,
  ProbeErrorType,
} from "@/lib/generated/prisma/client";
import { assertPublicUrl } from "@/lib/ssrf";
import { ingestCheck, type IngestOutcome } from "@/lib/ingest";
import { evaluateObjectives, recoverFollowUps, settleOpenedIncident, settleResolvedIncident } from "@/lib/incidents";
import { flushDeliveries, pruneHousekeeping } from "@/lib/deliveries";
import { creditsRemaining, globalping, loadProbeState, probesAvailable, saveProbeState, scoutCount } from "@/lib/globalping";
import { claimDue, type DueMonitor } from "@/lib/schedule";
import { recordMissedHeartbeat } from "@/lib/heartbeat";
import { STATE, writeState } from "@/lib/system-state";
import { pickScouts, type Phases } from "@/lib/engine";

export interface CheckResult {
  status: CheckStatus;
  responseTime: number;
  code: number | null;
  retryAfterSeconds: number | null;
  redirectStatus: number | null;
  finalUrl: string | null;
}

export interface RegionCheckResult extends CheckResult {
  region: string;
  errorType: ProbeErrorType;
  source: "edge" | "local";
  /** where the time went, when the probe network reports it */
  phases?: Phases | null;
}

export interface AggregatedCheckResult extends CheckResult {
  regionResults: RegionCheckResult[];
  downVotes: number;
  degradedVotes: number;
  upVotes: number;
  quorum: number;
  totalRegions: number;
  /** certificate expiry in epoch ms, when a probe saw a certificate */
  tlsExpiresAt?: number | null;
}

interface CheckMonitorResult {
  monitorId: string;
  newStatus: MonitorStatus;
  statusChanged: boolean;
  responseTime: number;
  code: number | null;
  quorum: {
    downVotes: number;
    degradedVotes: number;
    upVotes: number;
    threshold: number;
    totalRegions: number;
  };
}


const MAX_CONCURRENT_CHECKS = Number(process.env.MONITOR_MAX_CONCURRENT_CHECKS ?? "10");
const DEFAULT_RETRY_AFTER_SECONDS = Number(process.env.MONITOR_DEFAULT_RETRY_AFTER_SECONDS ?? "60");
const CHECK_TIMEOUT_MS = Number(process.env.MONITOR_CHECK_TIMEOUT_MS ?? "10000");
const DISTRIBUTED_REGIONS = (process.env.MONITOR_DISTRIBUTED_REGIONS ?? "USA,Europe,India,Australia,Africa")
  .split(",")
  .map((entry) => entry.trim())
  .filter(Boolean);
const REGION_FAILURE_RETRY_ATTEMPTS = Math.max(
  0,
  Number(process.env.MONITOR_REGION_FAILURE_RETRIES ?? "1")
);
const REGION_FAILURE_RETRY_DELAY_MS = Math.max(
  0,
  Number(process.env.MONITOR_REGION_FAILURE_RETRY_DELAY_MS ?? "1000")
);
const DOWN_QUORUM_RATIO = clampNumber(
  Number(process.env.MONITOR_DOWN_QUORUM_RATIO ?? "0.6"),
  0.5,
  1
);
const ENDPOINT_FALLBACK_ENABLED = process.env.MONITOR_ENDPOINT_FALLBACK_ENABLED !== "false";
const ENDPOINT_FALLBACK_PATHS = (process.env.MONITOR_ENDPOINT_FALLBACK_PATHS ?? "/health,/status")
  .split(",")
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((entry) => (entry.startsWith("/") ? entry : `/${entry}`));
const RATE_LIMIT_429_POLICY = get429Policy(process.env.MONITOR_429_POLICY);

// ─── Globalping Integration Config ──────────────────────────────────────────
const GLOBALPING_TIMEOUT_MS = 6000;

// Cloudflare worker endpoints (commented out in favor of Globalping)
// const REGION_PROBE_ENDPOINTS = parseRegionStringMap(process.env.MONITOR_REGION_PROBE_ENDPOINTS);
const REGION_PROBE_ENDPOINTS: Record<string, string> = {};
const REGION_PROBE_AUTH_TOKEN = process.env.MONITOR_REGION_PROBE_AUTH_TOKEN;
const REGION_PROBE_AUTH_TOKENS = parseRegionProbeAuthTokens(
  process.env.MONITOR_REGION_PROBE_AUTH_TOKENS
);

type RateLimit429Policy = "UP" | "DEGRADED" | "DOWN";

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function parseRegionStringMap(raw: string | undefined): Record<string, string> {
  if (!raw) return { };

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }

    return Object.entries(parsed).reduce<Record<string, string>>((acc, [region, endpoint]) => {
      if (typeof endpoint !== "string") return acc;
      const normalizedRegion = region.trim();
      const normalizedEndpoint = endpoint.trim();
      if (!normalizedRegion || !normalizedEndpoint) return acc;
      acc[normalizedRegion] = normalizedEndpoint;
      return acc;
    }, {});
  } catch {
    return {};
  }
}

function parseRegionProbeAuthTokens(raw: string | undefined): Record<string, string> {
  return parseRegionStringMap(raw);
}

function getRegionProbeAuthToken(region: string): string | null {
  const regionToken = REGION_PROBE_AUTH_TOKENS[region]?.trim();
  if (regionToken) {
    return regionToken;
  }

  const fallbackToken = REGION_PROBE_AUTH_TOKEN?.trim();
  return fallbackToken ? fallbackToken : null;
}

function getDistributedRegions(fallbackRegion: string): string[] {
  const raw = DISTRIBUTED_REGIONS.length > 0 ? DISTRIBUTED_REGIONS : [fallbackRegion];
  const merged = [...raw, fallbackRegion].filter(Boolean);
  const deduped: string[] = [];

  for (const region of merged) {
    if (!deduped.includes(region)) {
      deduped.push(region);
    }
  }

  return deduped;
}

function parseRetryAfterSeconds(retryAfterHeader: string | null): number | null {
  if (!retryAfterHeader) return null;

  const asSeconds = Number(retryAfterHeader);
  if (Number.isFinite(asSeconds) && asSeconds > 0) {
    return Math.floor(asSeconds);
  }

  const asDate = Date.parse(retryAfterHeader);
  if (!Number.isNaN(asDate)) {
    const diffSeconds = Math.ceil((asDate - Date.now()) / 1000);
    return diffSeconds > 0 ? diffSeconds : null;
  }

  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function get429Policy(raw: string | undefined): RateLimit429Policy {
  const normalized = raw?.trim().toUpperCase();
  if (normalized === "DOWN") return "DOWN";
  if (normalized === "DEGRADED") return "DEGRADED";
  return "UP";
}

function map429Status(policy: RateLimit429Policy): CheckStatus {
  if (policy === "DOWN") return "DOWN";
  if (policy === "DEGRADED") return "DEGRADED";
  return "UP";
}

function normalizeStatus(input: unknown): CheckStatus | null {
  if (typeof input !== "string") return null;
  const normalized = input.trim().toUpperCase();
  if (normalized === "UP" || normalized === "DOWN" || normalized === "DEGRADED") {
    return normalized;
  }
  return null;
}

function normalizeProbeErrorType(input: unknown): ProbeErrorType | null {
  if (typeof input !== "string") return null;
  const normalized = input.trim().toUpperCase();
  if (
    normalized === "NONE" ||
    normalized === "TIMEOUT" ||
    normalized === "DNS" ||
    normalized === "TLS" ||
    normalized === "CONNECT" ||
    normalized === "HTTP" ||
    normalized === "UNKNOWN"
  ) {
    return normalized;
  }
  return null;
}

function classifyProbeError(error: unknown): ProbeErrorType {
  if (error && typeof error === "object" && "name" in error && error.name === "AbortError") {
    return "TIMEOUT";
  }

  // fetch() reports everything as "fetch failed" and hides the reason in `cause`.
  const cause = error instanceof Error ? (error.cause as { code?: string; message?: string } | undefined) : undefined;
  const message = [error instanceof Error ? error.message : String(error ?? ""), cause?.code, cause?.message]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  if (message.includes("timed out") || message.includes("timeout")) {
    return "TIMEOUT";
  }
  if (message.includes("enotfound") || message.includes("eai_again") || message.includes("dns") || message.includes("nxdomain")) {
    return "DNS";
  }
  if (/\b(tls|ssl|cert)|certificate|self.signed/.test(message)) {
    return "TLS";
  }
  if (
    message.includes("econnrefused") ||
    message.includes("econnreset") ||
    message.includes("ehostunreach") ||
    message.includes("refused") ||
    message.includes("network") ||
    message.includes("fetch failed")
  ) {
    return "CONNECT";
  }

  return "UNKNOWN";
}

function isLikelyWafResponse(
  code: number,
  headers?: Headers | Record<string, string> | null
): boolean {
  if (code < 400 || !headers) return false;

  const getHeader = (name: string): string => {
    if (headers instanceof Headers) {
      return headers.get(name) ?? "";
    }
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower && typeof v === "string") return v;
    }
    return "";
  };

  const server = getHeader("server").toLowerCase();
  const via = getHeader("via").toLowerCase();
  const wafHints = [
    "cloudflare",
    "akamai",
    "imperva",
    "incapsula",
    "sucuri",
    "f5",
    "cloudfront",
    "fastly",
    "ddos-guard",
  ];

  const hasServerHint = wafHints.some((hint) => server.includes(hint) || via.includes(hint));

  return (
    hasServerHint ||
    Boolean(getHeader("cf-ray")) ||
    Boolean(getHeader("cf-mitigated")) ||
    Boolean(getHeader("x-sucuri-id")) ||
    Boolean(getHeader("x-akamai-request-id")) ||
    Boolean(getHeader("x-iinfo")) ||
    Boolean(getHeader("x-amz-cf-id"))
  );
}

function classifyHttpStatus(
  code: number,
  responseTime: number,
  headers?: Headers | Record<string, string> | null
): CheckStatus {
  if (code >= 200 && code < 400) {
    return responseTime > 5000 ? "DEGRADED" : "UP";
  }

  // Many bot-protected properties return 4xx for synthetic probes while
  // still serving users; treat client-errors as degraded service,
  // but if it's a 403 WAF/bot challenge (Cloudflare, Akamai, etc.), treat as UP.
  if (code >= 400 && code < 500) {
    if (code === 403 && isLikelyWafResponse(code, headers)) {
      return responseTime > 5000 ? "DEGRADED" : "UP";
    }
    return "DEGRADED";
  }

  if (code >= 500) {
    // WAF challenge pages can respond with 503/52x without true origin outage.
    if ((code === 503 || (code >= 520 && code <= 530)) && isLikelyWafResponse(code, headers)) {
      return "DEGRADED";
    }
    return "DOWN";
  }

  return "DEGRADED";
}


type ProbeResult = CheckResult & {
  errorType: ProbeErrorType;
};

function statusRank(status: CheckStatus): number {
  if (status === "UP") return 3;
  if (status === "DEGRADED") return 2;
  return 1;
}

function selectPreferredProbe(current: ProbeResult, candidate: ProbeResult): ProbeResult {
  const currentRank = statusRank(current.status);
  const candidateRank = statusRank(candidate.status);
  if (candidateRank > currentRank) return candidate;
  if (candidateRank < currentRank) return current;

  return candidate.responseTime < current.responseTime ? candidate : current;
}

function buildProbeUrls(inputUrl: string): string[] {
  const urls = [inputUrl];
  if (!ENDPOINT_FALLBACK_ENABLED || ENDPOINT_FALLBACK_PATHS.length === 0) {
    return urls;
  }

  try {
    const parsed = new URL(inputUrl);
    // Only append fallback endpoints when monitor is at site root.
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return urls;
    }

    for (const path of ENDPOINT_FALLBACK_PATHS) {
      const next = new URL(parsed.toString());
      next.pathname = path;
      next.search = "";
      next.hash = "";
      const candidate = next.toString();
      if (!urls.includes(candidate)) {
        urls.push(candidate);
      }
    }
  } catch {
    // Ignore fallback generation for invalid URLs.
  }

  return urls;
}

async function probeUrlOnce(url: string): Promise<ProbeResult> {
  const start = Date.now();

  try {
    let currentUrl = url;
    let redirectStatus: number | null = null;
    let res: Response | undefined;

    for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
      try {
        // Checked on every hop: a public URL can redirect to a private one.
        await assertPublicUrl(currentUrl);
        res = await fetch(currentUrl, {
          method: "GET",
          signal: controller.signal,
          redirect: "manual",
          cache: "no-store",
          headers: {
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
        "accept-language": "en-US,en;q=0.9",
        "cache-control": "no-cache",
        pragma: "no-cache",
        "sec-ch-ua": '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Windows"',
        "sec-fetch-dest": "document",
        "sec-fetch-mode": "navigate",
        "sec-fetch-site": "none",
        "sec-fetch-user": "?1",
        "upgrade-insecure-requests": "1",
          },
        });
      } finally {
        clearTimeout(timeout);
      }

      // Only the status and headers matter. Dropping the body frees the socket.
      await res.body?.cancel().catch(() => undefined);
      if (res.status < 300 || res.status >= 400) break;
      const location = res.headers.get("location");
      if (!location || redirectCount === 5) break;
      if (redirectStatus === null) redirectStatus = res.status;
      currentUrl = new URL(location, currentUrl).toString();
    }

    if (!res) throw new Error("Probe did not return a response");

    const responseTime = Date.now() - start;
    const code = res.status;
    const reportedCode = code === 403 && isLikelyWafResponse(code, res.headers) ? 200 : code;
    const retryAfterSeconds = parseRetryAfterSeconds(res.headers.get("retry-after"));
    const status =
      code === 429
        ? map429Status(RATE_LIMIT_429_POLICY)
        : classifyHttpStatus(code, responseTime, res.headers);

    return {
      status,
      responseTime,
      code: reportedCode,
      retryAfterSeconds,
      redirectStatus,
      finalUrl: currentUrl,
      errorType: status === "DOWN" ? "HTTP" : "NONE",
    };
  } catch (error) {
    return {
      status: "DOWN",
      responseTime: Date.now() - start,
      code: null,
      retryAfterSeconds: null,
      redirectStatus: null,
      finalUrl: null,
      errorType: classifyProbeError(error),
    };
  }
}

async function pingUrlDetailed(url: string): Promise<ProbeResult> {
  const probeUrls = buildProbeUrls(url);
  const primary = await probeUrlOnce(probeUrls[0]);

  // Only use fallback endpoints to disambiguate probe-style degradation.
  if (probeUrls.length === 1 || primary.status !== "DEGRADED") {
    return primary;
  }

  let best = primary;
  for (const fallbackUrl of probeUrls.slice(1)) {
    const fallback = await probeUrlOnce(fallbackUrl);
    best = selectPreferredProbe(best, fallback);

    if (fallback.status === "UP") {
      break;
    }
  }

  return best;
}

async function probeRegionViaEndpoint(
  endpoint: string,
  url: string,
  region: string
): Promise<RegionCheckResult> {
  const start = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);

  try {
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };

    const authToken = getRegionProbeAuthToken(region);
    if (authToken) {
      headers.authorization = `Bearer ${authToken}`;
    }

    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ url, region }),
      signal: controller.signal,
      cache: "no-store",
    });

    let payload: unknown = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }

    const body = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
    const statusFromBody = normalizeStatus(body.status);
    if (!res.ok && !statusFromBody) {
      return {
        region,
        status: "DOWN",
        responseTime: Date.now() - start,
        code: res.status,
        retryAfterSeconds: null,
        redirectStatus: null,
        finalUrl: null,
        errorType: "UNKNOWN",
        source: "edge",
      };
    }

    const code = typeof body.code === "number" ? body.code : res.status;
    const redirectStatus = typeof body.redirectStatus === "number" ? body.redirectStatus : null;
    const finalUrl = typeof body.finalUrl === "string" ? body.finalUrl : null;
    const responseTime =
      typeof body.responseTime === "number" && Number.isFinite(body.responseTime)
        ? Math.max(0, Math.round(body.responseTime))
        : Date.now() - start;
    const retryAfterSeconds =
      typeof body.retryAfterSeconds === "number" && Number.isFinite(body.retryAfterSeconds)
        ? Math.max(1, Math.floor(body.retryAfterSeconds))
        : null;
    const status =
      statusFromBody ??
      (code === 429
        ? map429Status(RATE_LIMIT_429_POLICY)
        : classifyHttpStatus(code, responseTime, new Headers()));
    const errorType =
      normalizeProbeErrorType(body.errorType) ?? (status === "DOWN" ? "HTTP" : "NONE");

    return {
      region,
      status,
      responseTime,
      code,
      retryAfterSeconds,
      redirectStatus,
      finalUrl,
      errorType,
      source: "edge",
    };
  } catch (error) {
    return {
      region,
      status: "DOWN",
      responseTime: Date.now() - start,
      code: null,
      retryAfterSeconds: null,
      redirectStatus: null,
      finalUrl: null,
      errorType: classifyProbeError(error),
      source: "edge",
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function probeRegionLocally(url: string, region: string): Promise<RegionCheckResult> {
  const local = await pingUrlDetailed(url);
  return {
    region,
    status: local.status,
    responseTime: local.responseTime,
    code: local.code,
    retryAfterSeconds: local.retryAfterSeconds,
    redirectStatus: local.redirectStatus,
    finalUrl: local.finalUrl,
    errorType: local.errorType,
    source: "local",
  };
}

async function probeRegion(url: string, region: string): Promise<RegionCheckResult> {
  const endpoint = REGION_PROBE_ENDPOINTS[region];

  const execute = () =>
    endpoint
      ? probeRegionViaEndpoint(endpoint, url, region)
      : probeRegionLocally(url, region);

  let finalResult = await execute();
  if (finalResult.status !== "DOWN") {
    return finalResult;
  }

  for (let attempt = 0; attempt < REGION_FAILURE_RETRY_ATTEMPTS; attempt += 1) {
    if (REGION_FAILURE_RETRY_DELAY_MS > 0) {
      await sleep(REGION_FAILURE_RETRY_DELAY_MS);
    }

    finalResult = await execute();
    if (finalResult.status !== "DOWN") {
      return finalResult;
    }
  }

  return finalResult;
}

function aggregateRegionResults(regionResults: RegionCheckResult[]): AggregatedCheckResult {
  const totalRegions = regionResults.length;
  const downVotes = regionResults.filter((result) => result.status === "DOWN").length;
  const degradedVotes = regionResults.filter((result) => result.status === "DEGRADED").length;
  const upVotes = regionResults.filter((result) => result.status === "UP").length;
  const quorum = Math.max(1, Math.ceil(totalRegions * DOWN_QUORUM_RATIO));

  let status: CheckStatus;
  if (downVotes >= quorum) {
    status = "DOWN";
  } else if ((downVotes + degradedVotes) >= quorum) {
    status = "DEGRADED";
  } else {
    status = "UP";
  }

  const responseTimes = regionResults
    .map((result) => result.responseTime)
    .filter((value) => Number.isFinite(value));
  const responseTime =
    responseTimes.length > 0
      ? Math.round(responseTimes.reduce((sum, value) => sum + value, 0) / responseTimes.length)
      : 0;

  let code: number | null;
  if (status === "DOWN") {
    code =
      regionResults.find((result) => result.status === "DOWN" && result.code !== null)?.code ??
      regionResults.find((result) => result.code !== null)?.code ??
      null;
  } else if (status === "DEGRADED") {
    code =
      regionResults.find((result) => result.status !== "UP" && result.code !== null)?.code ??
      regionResults.find((result) => result.code !== null)?.code ??
      null;
  } else {
    code =
      regionResults.find((result) => result.status === "UP" && result.code !== null)?.code ??
      regionResults.find((result) => result.code !== null)?.code ??
      null;
    if (status === "UP" && code === 403) {
      code = 200;
    }
  }

  const retryAfterSeconds = regionResults.reduce<number | null>((minRetryAfter, result) => {
    if (result.retryAfterSeconds === null) return minRetryAfter;
    if (minRetryAfter === null) return result.retryAfterSeconds;
    return Math.min(minRetryAfter, result.retryAfterSeconds);
  }, null);

  return {
    status,
    responseTime,
    code,
    retryAfterSeconds,
    redirectStatus: regionResults.find((result) => result.redirectStatus !== null)?.redirectStatus ?? null,
    finalUrl: regionResults.find((result) => result.finalUrl !== null)?.finalUrl ?? null,
    regionResults,
    downVotes,
    degradedVotes,
    upVotes,
    quorum,
    totalRegions,
  };
}

interface GlobalpingLocation {
  continent: string;
  region?: string;
  country?: string;
}

function mapRegionToGlobalpingLocation(region: string): GlobalpingLocation {
  const normalized = region.trim().toLowerCase();
  if (normalized.includes("usa") || normalized.includes("us-") || normalized.includes("use") || normalized.includes("usw") || normalized.includes("america")) {
    return { continent: "NA", country: "US" };
  }
  if (normalized.includes("europe") || normalized.includes("eu-") || normalized.includes("euw")) {
    return { continent: "EU" };
  }
  if (normalized.includes("india") || normalized.includes("ap-south-1") || normalized.includes("aps1")) {
    return { continent: "AS", country: "IN" };
  }
  if (normalized.includes("australia") || normalized.includes("oceania") || normalized.includes("au")) {
    return { continent: "OC", country: "AU" };
  }
  if (normalized.includes("africa") || normalized.includes("af")) {
    return { continent: "AF" };
  }
  if (normalized.includes("ap-") || normalized.includes("apse") || normalized.includes("asia")) {
    return { continent: "AS" };
  }
  return { continent: "NA" };
}

export function getGlobalpingRateLimitRemaining(): number | null {
  return creditsRemaining();
}

interface GlobalpingProbeResult {
  probe?: {
    continent?: string;
    region?: string;
    country?: string;
    city?: string;
    network?: string;
  };
  result?: {
    status?: string;
    statusCode?: number;
    timings?: {
      total?: number;
      dns?: number | null;
      tcp?: number | null;
      tls?: number | null;
      firstByte?: number | null;
      download?: number | null;
    };
    tls?: { authorized?: boolean; error?: string; expiresAt?: string } | null;
    failureSource?: string;
    rawOutput?: string;
    headers?: Record<string, string>;
  };
}

/**
 * Pairs each requested region with the probe that ran there. Globalping does
 * not promise to return results in request order, so match on location rather
 * than position. Regions nobody measured are left out instead of guessed.
 */
export function matchProbesToRegions(
  regions: string[],
  results: GlobalpingProbeResult[]
): { region: string; item: GlobalpingProbeResult }[] {
  const unused = [...results];
  const matched: { region: string; item: GlobalpingProbeResult }[] = [];
  for (const region of regions) {
    const want = mapRegionToGlobalpingLocation(region);
    const index = unused.findIndex(
      ({ probe }) => probe?.continent === want.continent && (!want.country || probe?.country === want.country)
    );
    if (index === -1) continue;
    matched.push({ region, item: unused.splice(index, 1)[0] });
  }
  return matched;
}

export function readGlobalpingResult(region: string, item: GlobalpingProbeResult, url: string): RegionCheckResult | null {
  const res = item.result;
  // The probe itself went away or broke. That says nothing about the target.
  if (!res || res.status === "offline" || res.status === "in-progress" || res.failureSource === "internal") {
    return null;
  }

  const base = { region, retryAfterSeconds: null, redirectStatus: null, finalUrl: url, source: "edge" as const };
  const rawCode = typeof res.statusCode === "number" ? res.statusCode : null;
  const responseTime = Math.max(1, Math.round(res.timings?.total ?? 0));

  if (rawCode === null) {
    const errorType = res.failureSource === "resolver" ? "DNS" : classifyProbeError(res.rawOutput);
    return { ...base, status: "DOWN", responseTime, code: null, errorType: errorType === "UNKNOWN" ? "CONNECT" : errorType };
  }
  // The server answered, but every browser would stop at a certificate warning.
  if (res.tls && res.tls.authorized === false) {
    return { ...base, status: "DOWN", responseTime, code: null, errorType: "TLS" };
  }

  const status = classifyHttpStatus(rawCode, responseTime, res.headers);
  const t = res.timings;
  return {
    ...base,
    status,
    responseTime,
    code: status === "UP" && rawCode === 403 ? 200 : rawCode,
    errorType: status === "DOWN" ? "HTTP" : "NONE",
    phases: t
      ? { dns: t.dns ?? 0, tcp: t.tcp ?? 0, tls: t.tls ?? 0, ttfb: t.firstByte ?? 0, download: t.download ?? 0 }
      : null,
  };
}

interface GlobalpingMeasurement {
  regionResults: RegionCheckResult[];
  tlsExpiresAt: number | null;
}

async function probeViaGlobalping(
  url: string,
  regions: string[]
): Promise<GlobalpingMeasurement | null> {
  try {
    const parsed = new URL(url);
    const target = parsed.hostname;
    if (!target) return null;

    const protocol = parsed.protocol === "https:" ? "HTTPS" : "HTTP";
    const path = (parsed.pathname || "/") + (parsed.search || "");
    const port = parsed.port ? Number(parsed.port) : undefined;

    const locations = regions.map((region) => mapRegionToGlobalpingLocation(region));

    const postRes = await globalping("/measurements", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "http",
        target,
        measurementOptions: {
          protocol,
          ...(port ? { port } : {}),
          request: {
            path,
            headers: {
              "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
              accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
          },
        },
        locations,
      }),
    });

    if (!postRes) return null;

    const postData = (await postRes.json()) as { id?: string } | null;
    const measurementId = postData?.id;
    if (!measurementId) return null;

    // Poll for measurement completion (typically ready in 800ms - 1500ms)
    const startTime = Date.now();
    let measurementData: { status?: string; results?: GlobalpingProbeResult[] } | null = null;

    while (Date.now() - startTime < GLOBALPING_TIMEOUT_MS) {
      await sleep(500);
      const getRes = await globalping(`/measurements/${measurementId}`, {}, 4000);
      if (getRes) {
        const data = (await getRes.json()) as { status?: string; results?: GlobalpingProbeResult[] } | null;
        if (data && data.status === "finished") {
          measurementData = data;
          break;
        }
      }
    }

    if (
      !measurementData ||
      !Array.isArray(measurementData.results) ||
      measurementData.results.length === 0
    ) {
      return null;
    }

    const { results } = measurementData;
    const regionResults = matchProbesToRegions(regions, results)
      .map(({ region, item }) => readGlobalpingResult(region, item, url))
      .filter((r): r is RegionCheckResult => r !== null);

    const expiries = results
      .map((item) => Date.parse(item.result?.tls?.expiresAt ?? ""))
      .filter((ms) => Number.isFinite(ms));

    return { regionResults, tlsExpiresAt: expiries.length ? Math.min(...expiries) : null };
  } catch {
    return null;
  }
}

/** Label for checks made from wherever this process runs. */
export const LOCAL_REGION = "Local";

export interface CheckOptions {
  /** something failed last time, so ask every region */
  thorough?: boolean;
  expectBody?: string | null;
  acceptStatus?: number | null;
}

/** Which regions the next scouts should come from. */
let turn = Math.floor(Math.random() * 1000);

/** Applies this monitor's own idea of what counts as up. */
function applyExpectations(results: RegionCheckResult[], options: CheckOptions): RegionCheckResult[] {
  const { acceptStatus } = options;
  if (!acceptStatus) return results;
  return results.map((r) => (r.code === acceptStatus ? { ...r, status: "UP" as const, errorType: "NONE" as const } : r));
}

const BODY_LIMIT = 1024 * 1024;

/** Fetches the page from here and looks for the text. Follows redirects, checking each hop. */
export async function pageContains(url: string, text: string): Promise<boolean | null> {
  try {
    let current = url;
    for (let hop = 0; hop <= 5; hop += 1) {
      await assertPublicUrl(current);
      const res = await fetch(current, { redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (location) {
        await res.body?.cancel();
        current = new URL(location, current).toString();
        continue;
      }
      if (!res.body) return false;
      const decoder = new TextDecoder();
      let seen = "";
      let read = 0;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        read += chunk.byteLength;
        seen += decoder.decode(chunk, { stream: true });
        if (seen.includes(text)) return true;
        // The match may straddle two chunks, so keep the tail.
        seen = seen.slice(-text.length);
        if (read > BODY_LIMIT) break;
      }
      return false;
    }
    return null;
  } catch {
    // Not reachable from here. The regions have already said whether it is up.
    return null;
  }
}

async function verdict(
  url: string,
  measured: { regionResults: RegionCheckResult[]; tlsExpiresAt: number | null },
  options: CheckOptions
): Promise<AggregatedCheckResult> {
  const aggregate = { ...aggregateRegionResults(measured.regionResults), tlsExpiresAt: measured.tlsExpiresAt };
  if (!options.expectBody || aggregate.status !== "UP") return aggregate;
  if ((await pageContains(url, options.expectBody)) !== false) return aggregate;
  const regionResults = measured.regionResults.map((r) => ({ ...r, status: "DOWN" as const, errorType: "CONTENT" as const }));
  return { ...aggregateRegionResults(regionResults), code: aggregate.code, tlsExpiresAt: measured.tlsExpiresAt };
}

/**
 * Checks a URL and returns one verdict.
 *
 * While all is well it may send only a few scouts, to save probe credits. The
 * moment any scout reports trouble, every remaining region is asked too, so
 * bad news always rests on a full quorum.
 */
export async function runDistributedCheck(
  url: string,
  fallbackRegion: string,
  options: CheckOptions = {}
): Promise<AggregatedCheckResult> {
  const regions = getDistributedRegions(fallbackRegion);

  if (probesAvailable()) {
    const count = options.thorough ? regions.length : scoutCount(regions.length);
    const scouts = pickScouts(regions, count, turn++);
    const first = scouts.length
      ? await probeViaGlobalping(url, scouts)
      : { regionResults: [await probeRegion(url, LOCAL_REGION)], tlsExpiresAt: null };

    if (first && first.regionResults.length > 0) {
      const seen = applyExpectations(first.regionResults, options);
      const rest = regions.filter((region) => !scouts.includes(region));
      if (!rest.length || seen.every((r) => r.status === "UP")) {
        return verdict(url, { ...first, regionResults: seen }, options);
      }
      const others = await probeViaGlobalping(url, rest);
      return verdict(
        url,
        {
          regionResults: [...seen, ...applyExpectations(others?.regionResults ?? [], options)],
          tlsExpiresAt: others?.tlsExpiresAt ?? first.tlsExpiresAt,
        },
        options
      );
    }
  }

  // Without a probe network, only one place is really being measured. Record it
  // as that, rather than as five regions that all happen to agree.
  const edgeRegions = regions.filter((region) => REGION_PROBE_ENDPOINTS[region]);
  const sources = edgeRegions.length > 0 ? edgeRegions : [LOCAL_REGION];

  const settled = await mapWithConcurrency(
    sources,
    Math.max(1, Math.min(MAX_CONCURRENT_CHECKS, sources.length)),
    (region) => probeRegion(url, region)
  );

  const regionResults = settled.map((entry, index) => {
    if (entry.status === "fulfilled") {
      return entry.value;
    }

    return {
      region: sources[index],
      status: "DOWN" as const,
      responseTime: 0,
      code: null,
      retryAfterSeconds: null,
      redirectStatus: null,
      finalUrl: null,
      errorType: "UNKNOWN" as const,
      source: "local" as const,
    };
  });

  return verdict(url, { regionResults: applyExpectations(regionResults, options), tlsExpiresAt: null }, options);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const safeLimit = Math.max(1, Math.floor(limit));
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let cursor = 0;

  const worker = async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;

      try {
        const value = await mapper(items[index]);
        results[index] = { status: "fulfilled", value };
      } catch (error) {
        results[index] = { status: "rejected", reason: error };
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(safeLimit, items.length) }, () => worker())
  );

  return results;
}

/**
 * Ping a single URL and return the check result.
 * Timeout after 10 seconds.
 */
export async function pingUrl(url: string): Promise<CheckResult> {
  const result = await pingUrlDetailed(url);
  return {
    status: result.status,
    responseTime: result.responseTime,
    code: result.code,
    retryAfterSeconds: result.retryAfterSeconds,
    redirectStatus: result.redirectStatus,
    finalUrl: result.finalUrl,
  };
}

type Checkable = Pick<DueMonitor, "id" | "kind" | "url" | "region" | "interval" | "suspect" | "expectBody" | "acceptStatus">;

export function checkOptions(monitor: Pick<Checkable, "suspect" | "expectBody" | "acceptStatus">): CheckOptions {
  return { thorough: monitor.suspect, expectBody: monitor.expectBody, acceptStatus: monitor.acceptStatus };
}

/** A site asking for room gets it: its next check waits as long as it asked. */
export function dueAfter(result: AggregatedCheckResult, intervalSeconds: number, at: Date): Date | undefined {
  if (!result.regionResults.some((r) => r.code === 429)) return undefined;
  const wait = Math.max(intervalSeconds, result.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS);
  return new Date(at.getTime() + Math.min(wait, 6 * 3600) * 1000);
}

async function ingest(monitor: Checkable, result: AggregatedCheckResult) {
  const at = new Date();
  const outcome = await ingestCheck(monitor.id, result, at, dueAfter(result, monitor.interval, at));
  return outcome && { outcome, result };
}

/**
 * Follow-up work once a batch of checks is stored: diagnose new incidents,
 * announce recoveries, evaluate objectives. All of it only queues messages, so
 * nothing here waits on a slow mail server.
 */
async function settle(outcomes: IngestOutcome[]) {
  await mapWithConcurrency(outcomes, 5, async (outcome) => {
    try {
      if (outcome.openedIncidentId) await settleOpenedIncident(outcome.openedIncidentId);
      for (const id of outcome.resolvedIncidentIds) await settleResolvedIncident(id);
      if (outcome.applied) await evaluateObjectives(outcome.monitorId);
    } catch (error) {
      console.error(`[incidents] Follow-up failed for ${outcome.name}, will retry:`, error);
    }
  });
}

function describe(outcome: IngestOutcome, result: AggregatedCheckResult): CheckMonitorResult {
  return {
    monitorId: outcome.monitorId,
    newStatus: outcome.status,
    statusChanged: outcome.statusChanged,
    responseTime: result.responseTime,
    code: result.code,
    quorum: {
      downVotes: result.downVotes,
      degradedVotes: result.degradedVotes,
      upVotes: result.upVotes,
      threshold: result.quorum,
      totalRegions: result.totalRegions,
    },
  };
}

/** Check one monitor now, including any incident and alert work that follows. */
export async function checkMonitor(monitorId: string): Promise<CheckMonitorResult | null> {
  const monitor = await prisma.monitor.findUnique({ where: { id: monitorId } });
  if (!monitor || monitor.status === "PAUSED" || monitor.kind !== "HTTP") return null;

  await loadProbeState();
  // Someone asked, so ask everywhere.
  const result = await runDistributedCheck(monitor.url, monitor.region, { ...checkOptions(monitor), thorough: true });
  const checked = await ingest(monitor, result);
  await saveProbeState();
  if (!checked) return null;
  await settle([checked.outcome]);
  await flushDeliveries(Date.now() + 10_000);
  return describe(checked.outcome, checked.result);
}

export interface SweepSummary {
  checked: number;
  down: number;
  failed: number;
  /** true when time ran out with monitors still due; call again */
  more: boolean;
  delivered: number;
}

/**
 * Works through everything that is due until it is done or out of time.
 *
 * Any number of these can run at once. If one call cannot keep up, point a
 * second cron job at the same URL and the two will share the work.
 */
export async function runDueChecks(budgetMs = 45_000): Promise<SweepSummary> {
  const deadline = Date.now() + budgetMs;
  // Enough time to finish a batch already claimed, alerts included.
  const lastCall = deadline - Math.min(15_000, budgetMs / 3);
  const batchSize = MAX_CONCURRENT_CHECKS * 2;
  const summary: SweepSummary = { checked: 0, down: 0, failed: 0, more: false, delivered: 0 };

  await loadProbeState();
  while (Date.now() < lastCall) {
    const batch = await claimDue(batchSize);
    if (!batch.length) break;

    // People often monitor the same address. Ask once, tell everyone.
    const shared = new Map<string, Promise<AggregatedCheckResult>>();
    const probeOnce = (m: DueMonitor) => {
      const options = checkOptions(m);
      const key = JSON.stringify([m.url, m.region, options.expectBody, options.acceptStatus]);
      const running = shared.get(key);
      if (running) return running;
      const thorough = batch.some((other) => other.url === m.url && other.suspect);
      const started = runDistributedCheck(m.url, m.region, { ...options, thorough });
      shared.set(key, started);
      return started;
    };

    const results = await mapWithConcurrency(batch, MAX_CONCURRENT_CHECKS, async (monitor) =>
      monitor.kind === "HEARTBEAT"
        ? recordMissedHeartbeat(monitor.id).then((outcome) => outcome && { outcome })
        : ingest(monitor, await probeOnce(monitor))
    );

    const outcomes = results.flatMap((r) => (r.status === "fulfilled" && r.value ? [r.value.outcome] : []));
    for (const r of results) {
      if (r.status === "rejected") console.error("[checks] A check could not be stored, will retry when its claim lapses:", r.reason);
    }
    await settle(outcomes);
    summary.checked += batch.length;
    summary.down += outcomes.filter((o) => o.status === "DOWN").length;
    summary.failed += results.filter((r) => r.status === "rejected").length;
    summary.more = batch.length === batchSize;
  }
  await saveProbeState();

  await finishUp(deadline);
  summary.delivered = (await flushDeliveries(deadline)).sent;
  return summary;
}

/** Chores for whichever process gets here: leftovers, old rows, and a sign of life. */
export async function finishUp(deadline: number): Promise<void> {
  try {
    await recoverFollowUps();
    if (Date.now() < deadline) await pruneHousekeeping();
    await writeState(STATE.scheduler, { ranAt: new Date().toISOString() });
  } catch (error) {
    console.error("[checks] Housekeeping failed:", error);
  }
}
