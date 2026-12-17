import { isAllowedPresetId, type PresetId } from "./presets";

export const MAX_BODY_BYTES = 16_384; // 16 KB
export const UPSTREAM_FETCH_TIMEOUT_MS = 2500;
export const IDEMPOTENCY_KEY_RE = /^[a-zA-Z0-9_-]{8,64}$/;
export const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE_ID = "00000000000000000000000000000000";
const ZERO_SPAN_ID = "0000000000000000";
const RAW_IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const NUMERIC_OR_HEX_HOST_RE = /^(?:0x[0-9a-f]+|\d+)$/i;

/**
 * Returns true if the URL is missing, malformed, non-HTTP(S), loopback,
 * or a raw IPv4/IPv6 literal (all of which trigger Cloudflare Workers 403 error code 1003).
 */
export function isDisallowedWorkerOrigin(rawUrl: string | undefined): boolean {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    return true;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return true;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) {
    return true;
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    host.startsWith("127.") ||
    host === "::1" ||
    host === "[::1]" ||
    host.includes(":") ||
    host.startsWith("[") ||
    RAW_IPV4_RE.test(host) ||
    NUMERIC_OR_HEX_HOST_RE.test(host)
  ) {
    return true;
  }
  return false;
}

/**
 * Resolves a validated, non-loopback, non-IP-literal engine origin base URL,
 * or returns null so callers never issue an outbound fetch that triggers Cloudflare 1003.
 */
export function resolveEngineBaseUrl(rawUrl: string | undefined): string | null {
  if (isDisallowedWorkerOrigin(rawUrl)) {
    return null;
  }
  return rawUrl!.trim().replace(/\/+$/, "");
}

/**
 * Creates a strict AbortSignal capped at <= UPSTREAM_FETCH_TIMEOUT_MS (2500ms)
 * so cold Render origin fetches never hang Workers requests.
 */
export function createUpstreamTimeoutSignal(
  timeoutMs: number = UPSTREAM_FETCH_TIMEOUT_MS,
): AbortSignal {
  const boundedMs = Math.max(1, Math.min(UPSTREAM_FETCH_TIMEOUT_MS, timeoutMs));
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(boundedMs);
  }
  const controller = new AbortController();
  setTimeout(() => controller.abort(new DOMException("TimeoutError", "TimeoutError")), boundedMs);
  return controller.signal;
}

export const REDACTED_HEADER_KEYS: ReadonlySet<string> = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "x-origin-secret",
  "stripe-signature",
  "x-api-key",
]);

export type ErrorCodeName =
  | "invalid_argument"
  | "already_exists"
  | "permission_denied"
  | "unauthenticated"
  | "resource_exhausted"
  | "not_found"
  | "failed_precondition"
  | "internal";

export interface ErrorEnvelope {
  schema: "actguard.v1";
  error_code: string;
  code: ErrorCodeName;
  message: string;
  trace_id: string;
}

export interface TraceContext {
  traceparent: string;
  traceId: string;
  parentSpanId: string;
  flags: string;
  generated: boolean;
}

export function jsonError(
  status: number,
  errorCode: string,
  code: ErrorCodeName,
  message: string,
  traceparent: string,
  extraHeaders?: Record<string, string>,
): Response {
  const traceId = extractTraceId(traceparent);
  const payload: ErrorEnvelope = {
    schema: "actguard.v1",
    error_code: errorCode,
    code,
    message,
    trace_id: traceId,
  };
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    traceparent,
    "cache-control": "no-store",
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(payload), { status, headers });
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

export function generateSpanId(): string {
  let spanId = randomHex(8);
  while (spanId === ZERO_SPAN_ID) {
    spanId = randomHex(8);
  }
  return spanId;
}

export function generateTraceparent(): string {
  let traceId = randomHex(16);
  while (traceId === ZERO_TRACE_ID) {
    traceId = randomHex(16);
  }
  const spanId = generateSpanId();
  return `00-${traceId}-${spanId}-01`;
}

export function parseTraceparent(raw: string | null | undefined): TraceContext | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim().toLowerCase();
  const match = TRACEPARENT_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  const traceId = match[1];
  const parentSpanId = match[2];
  const flags = match[3];
  if (!traceId || !parentSpanId || !flags) {
    return null;
  }
  if (traceId === ZERO_TRACE_ID || parentSpanId === ZERO_SPAN_ID) {
    return null;
  }
  return {
    traceparent: `00-${traceId}-${parentSpanId}-${flags}`,
    traceId,
    parentSpanId,
    flags,
    generated: false,
  };
}

export function resolveTraceContext(headerOrBodyTraceparent?: string | null): TraceContext {
  const parsed = parseTraceparent(headerOrBodyTraceparent);
  if (parsed) {
    return parsed;
  }
  const generated = generateTraceparent();
  const parsedGen = parseTraceparent(generated)!;
  return {
    ...parsedGen,
    generated: true,
  };
}

export function extractTraceId(traceparent: string): string {
  const parsed = parseTraceparent(traceparent);
  if (parsed) {
    return parsed.traceId;
  }
  return generateTraceparent().slice(3, 35);
}

export function redactHeaders(
  headers: Headers | Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      result[lower] = REDACTED_HEADER_KEYS.has(lower) ? "[REDACTED]" : value;
    });
    return result;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }
    const lower = key.toLowerCase();
    result[lower] = REDACTED_HEADER_KEYS.has(lower) ? "[REDACTED]" : value;
  }
  return result;
}

export function validateSameOriginGuard(
  request: Request,
  traceparent: string,
): Response | null {
  const secFetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite !== undefined && secFetchSite !== "") {
    if (secFetchSite === "same-origin" || secFetchSite === "none") {
      return null;
    }
    return jsonError(
      403,
      "CROSS_SITE_FORBIDDEN",
      "permission_denied",
      `Blocked request with Sec-Fetch-Site: ${secFetchSite}`,
      traceparent,
    );
  }

  const originHeader = request.headers.get("origin")?.trim();
  if (originHeader) {
    try {
      const reqUrl = new URL(request.url);
      const originUrl = new URL(originHeader);
      if (originUrl.host.toLowerCase() === reqUrl.host.toLowerCase()) {
        return null;
      }
      return jsonError(
        403,
        "CROSS_SITE_FORBIDDEN",
        "permission_denied",
        "Origin header host does not match request host",
        traceparent,
      );
    } catch {
      return jsonError(
        403,
        "CROSS_SITE_FORBIDDEN",
        "permission_denied",
        "Malformed Origin header",
        traceparent,
      );
    }
  }

  return jsonError(
    403,
    "MISSING_ORIGIN_CONTEXT",
    "permission_denied",
    "Sec-Fetch-Site or matching Origin header is required",
    traceparent,
  );
}

export function validateJsonContentType(
  request: Request,
  traceparent: string,
): Response | null {
  const contentType = request.headers.get("content-type")?.trim() ?? "";
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType !== "application/json") {
    return jsonError(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "invalid_argument",
      "Content-Type must be application/json",
      traceparent,
    );
  }
  return null;
}

export type BodyReadResult =
  | { ok: true; bytes: Uint8Array; text: string }
  | { ok: false; response: Response };

export async function readBoundedBody(
  request: Request,
  traceparent: string,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<BodyReadResult> {
  const clHeader = request.headers.get("content-length");
  if (clHeader !== null && clHeader.trim() !== "") {
    const declared = Number(clHeader.trim());
    if (!Number.isFinite(declared) || !Number.isInteger(declared) || declared < 0) {
      return {
        ok: false,
        response: jsonError(
          400,
          "INVALID_CONTENT_LENGTH",
          "invalid_argument",
          "Invalid Content-Length header",
          traceparent,
        ),
      };
    }
    if (declared > maxBytes) {
      return {
        ok: false,
        response: jsonError(
          413,
          "PAYLOAD_TOO_LARGE",
          "invalid_argument",
          `Request body exceeds ${maxBytes} byte limit`,
          traceparent,
        ),
      };
    }
  }

  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(0), text: "" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return {
          ok: false,
          response: jsonError(
            413,
            "PAYLOAD_TOO_LARGE",
            "invalid_argument",
            `Request body exceeds ${maxBytes} byte limit`,
            traceparent,
          ),
        };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const text = new TextDecoder("utf-8").decode(combined);
  return { ok: true, bytes: combined, text };
}

export function parseAndValidatePresetBody(
  rawText: string,
  traceparent: string,
  requirePresetId: boolean,
):
  | { ok: true; body: Record<string, unknown>; presetId?: PresetId }
  | { ok: false; response: Response } {
  let parsed: unknown;
  try {
    parsed = rawText.trim() === "" ? {} : JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      response: jsonError(
        400,
        "INVALID_JSON",
        "invalid_argument",
        "Request body must be valid JSON",
        traceparent,
      ),
    };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      response: jsonError(
        400,
        "INVALID_JSON_OBJECT",
        "invalid_argument",
        "Request body must be a JSON object",
        traceparent,
      ),
    };
  }

  const record = parsed as Record<string, unknown>;

  if (requirePresetId) {
    if (!isAllowedPresetId(record.preset_id)) {
      return {
        ok: false,
        response: jsonError(
          400,
          "UNKNOWN_PRESET",
          "invalid_argument",
          `Unknown preset_id: ${String(record.preset_id ?? "")}`,
          traceparent,
        ),
      };
    }
    return { ok: true, body: record, presetId: record.preset_id };
  }

  return { ok: true, body: record };
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function verifyStripeTestWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  configuredSecret: string | undefined,
  traceparent: string,
): Promise<Response | null> {
  if (!configuredSecret || !configuredSecret.startsWith("whsec_test_")) {
    return jsonError(
      500,
      "INVALID_WEBHOOK_SECRET_CONFIG",
      "internal",
      "STRIPE_TEST_WEBHOOK_SECRET must be configured with whsec_test_* prefix",
      traceparent,
    );
  }

  if (!signatureHeader || signatureHeader.trim() === "") {
    return jsonError(
      400,
      "MISSING_STRIPE_SIGNATURE",
      "invalid_argument",
      "Missing Stripe-Signature header",
      traceparent,
    );
  }

  let timestamp = "";
  const v1Signatures: string[] = [];

  for (const part of signatureHeader.split(",")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === "t" && /^\d+$/.test(val)) {
      timestamp = val;
    } else if (key === "v1" && /^[0-9a-fA-F]{64}$/.test(val)) {
      v1Signatures.push(val.toLowerCase());
    }
  }

  if (!timestamp || v1Signatures.length === 0) {
    return jsonError(
      400,
      "MALFORMED_STRIPE_SIGNATURE",
      "invalid_argument",
      "Malformed Stripe-Signature header; expected t=...,v1=...",
      traceparent,
    );
  }

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(configuredSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signedPayload = `${timestamp}.${rawBody}`;
  const signatureBytes = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(signedPayload)),
  );
  let expectedHex = "";
  for (const b of signatureBytes) {
    expectedHex += b.toString(16).padStart(2, "0");
  }

  const matched = v1Signatures.some((sig) => constantTimeHexEqual(sig, expectedHex));
  if (!matched) {
    return jsonError(
      401,
      "INVALID_WEBHOOK_SIGNATURE",
      "unauthenticated",
      "Invalid Stripe-Signature HMAC digest",
      traceparent,
    );
  }

  return null;
}

export async function computeStripeTestSignatureHeader(
  rawBody: string,
  secret: string,
  timestamp: number,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signedPayload = `${timestamp}.${rawBody}`;
  const signatureBytes = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(signedPayload)),
  );
  let hex = "";
  for (const b of signatureBytes) {
    hex += b.toString(16).padStart(2, "0");
  }
  return `t=${timestamp},v1=${hex}`;
}
