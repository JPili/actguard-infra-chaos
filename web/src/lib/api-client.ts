import type {
  ChaosRunRequest,
  ChaosRunResponse,
  ErrorEnvelope,
  LedgerEvent,
  LedgerListResponse,
  LedgerVerifyResponse,
  OtelSpan,
  PresetId,
  SpansListResponse,
  WarmupAcceptedResponse,
} from "./contracts";
import {
  BASELINE_CHAOS_RUN,
  BASELINE_IDEM_KEY,
  BASELINE_LEDGER_EVENT,
  BASELINE_SPANS,
  buildSpansForPreset,
  PRESETS,
} from "./fixtures";
import { computeLedgerEventHash, GENESIS_PREV_HASH } from "./sha256";

export const NON_COMMITTING_PRESETS = new Set<PresetId>([
  "preset-timeout-circuit",
  "preset-tamper-reject",
]);

export const PER_HOP_TIMEOUT_MS = 8000;
export const MAX_POLL_ATTEMPTS = 10;
export const DEFAULT_RETRY_AFTER_MS = 3000;

export type RunnerLifecycleStatus =
  | "idle"
  | "requesting"
  | "warming_up"
  | "completed"
  | "error"
  | "cancelled";

export type TransportMode = "offline_simulator" | "live_edge";

export interface ChaosRunnerState {
  status: RunnerLifecycleStatus;
  phase: "edge_wake" | "engine_warmup" | null;
  attempt: number;
  maxAttempts: number;
  retryAfterMs: number;
  remainingMs: number;
  traceId: string | null;
  idempotencyKey: string | null;
  result: ChaosRunResponse | null;
  spans: OtelSpan[];
  ledger: LedgerEvent[];
  chainIntact: boolean;
  error: string | null;
}

export interface RunChaosOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  perHopTimeoutMs?: number;
  maxAttempts?: number;
  onStateChange?: (state: ChaosRunnerState) => void;
}

export function generateTraceId(): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto !== "undefined" && globalThis.crypto.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[0] = (bytes[0] ?? 1) | 0x01;
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function generateSpanId(): string {
  const bytes = new Uint8Array(8);
  if (typeof globalThis.crypto !== "undefined" && globalThis.crypto.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[0] = (bytes[0] ?? 1) | 0x01;
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function buildTraceparent(traceId?: string): string {
  const tid = traceId && /^[0-9a-f]{32}$/.test(traceId) ? traceId : generateTraceId();
  return `00-${tid}-${generateSpanId()}-01`;
}

export function generateIdempotencyKey(presetId: PresetId): string {
  const slug = presetId.replace("preset-", "").slice(0, 12);
  const rand = generateSpanId().slice(0, 8);
  return `idem-${slug}-${rand}`;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchWithHopTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response> {
  if (externalSignal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  const hopController = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    hopController.abort();
  }, timeoutMs);

  const onExternalAbort = () => {
    hopController.abort();
  };
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  try {
    return await (init.method === "GET" || init.method === "POST"
      ? fetch(url, { ...init, signal: hopController.signal })
      : fetch(url, { ...init, signal: hopController.signal }));
  } catch (err) {
    if (timedOut) {
      throw new Error(`Request timed out after ${timeoutMs}ms (${url})`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

async function fetchHop(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response> {
  if (fetchImpl === globalThis.fetch) {
    return fetchWithHopTimeout(url, init, timeoutMs, externalSignal);
  }

  if (externalSignal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  const hopController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    hopController.abort();
  }, timeoutMs);

  const onExternalAbort = () => {
    hopController.abort();
  };
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  try {
    return await fetchImpl(url, { ...init, signal: hopController.signal });
  } catch (err) {
    if (timedOut) {
      throw new Error(`Request timed out after ${timeoutMs}ms (${url})`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

function parseErrorMessage(payload: unknown, status: number): string {
  if (payload && typeof payload === "object") {
    const env = payload as Partial<ErrorEnvelope>;
    if (env.error_code && env.message) {
      return `${env.error_code}: ${env.message}`;
    }
    if (env.message) {
      return env.message;
    }
  }
  return `HTTP ${status} from chaos gateway`;
}

export async function executeChaosRun(
  request: ChaosRunRequest,
  options: RunChaosOptions = {},
): Promise<ChaosRunnerState> {
  const baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const sleepImpl = options.sleepImpl ?? abortableSleep;
  const timeoutMs = options.perHopTimeoutMs ?? PER_HOP_TIMEOUT_MS;
  const maxAttempts = options.maxAttempts ?? MAX_POLL_ATTEMPTS;
  const traceparent = request.traceparent ?? buildTraceparent();
  const traceId = traceparent.split("-")[1] ?? generateTraceId();

  let currentState: ChaosRunnerState = {
    status: "requesting",
    phase: null,
    attempt: 0,
    maxAttempts,
    retryAfterMs: DEFAULT_RETRY_AFTER_MS,
    remainingMs: 0,
    traceId,
    idempotencyKey: request.idempotency_key,
    result: null,
    spans: [],
    ledger: [],
    chainIntact: true,
    error: null,
  };

  const emit = (patch: Partial<ChaosRunnerState>): ChaosRunnerState => {
    currentState = { ...currentState, ...patch };
    options.onStateChange?.(currentState);
    return currentState;
  };

  emit({});

  const postRun = async (): Promise<Response> =>
    fetchHop(
      fetchImpl,
      `${baseUrl}/api/chaos/run`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          traceparent,
        },
        body: JSON.stringify({
          ...request,
          traceparent,
        }),
      },
      timeoutMs,
      options.signal,
    );

  try {
    let response = await postRun();
    let attemptCount = 0;

    while (response.status === 202) {
      const warmup = (await response.json()) as WarmupAcceptedResponse;
      attemptCount += 1;

      if (attemptCount > maxAttempts) {
        return emit({
          status: "error",
          error: `Warm-up exceeded max ${maxAttempts} attempts (phase=${warmup.phase}) without readiness`,
        });
      }

      const retryAfterMs =
        typeof warmup.retry_after_ms === "number" && warmup.retry_after_ms > 0
          ? warmup.retry_after_ms
          : DEFAULT_RETRY_AFTER_MS;

      emit({
        status: "warming_up",
        phase: warmup.phase,
        attempt: attemptCount,
        retryAfterMs,
        remainingMs: retryAfterMs,
        traceId: warmup.trace_id || traceId,
      });

      await sleepImpl(retryAfterMs, options.signal);

      if (warmup.phase === "edge_wake") {
        const readyResp = await fetchHop(
          fetchImpl,
          `${baseUrl}/api/readyz`,
          {
            method: "GET",
            headers: {
              accept: "application/json",
              traceparent,
            },
          },
          timeoutMs,
          options.signal,
        );

        if (readyResp.status === 202) {
          response = readyResp;
          continue;
        }
        if (!readyResp.ok) {
          const errPayload = await readyResp.json().catch(() => null);
          return emit({
            status: "error",
            error: parseErrorMessage(errPayload, readyResp.status),
          });
        }
        const readyBody = (await readyResp.json().catch(() => ({ ready: false }))) as {
          ready?: boolean;
        };
        if (readyBody.ready) {
          // Edge is now ready: replay POST /api/chaos/run once with exact same idempotency_key
          response = await postRun();
          continue;
        }
        // Still waking; re-enter loop via synthetic 202 response
        response = new Response(
          JSON.stringify({
            ...warmup,
            attempt: attemptCount + 1,
          }),
          { status: 202, headers: { "content-type": "application/json" } },
        );
      } else {
        // phase === "engine_warmup": poll GET /api/chaos/runs/{idempotency_key}
        response = await fetchHop(
          fetchImpl,
          `${baseUrl}/api/chaos/runs/${encodeURIComponent(request.idempotency_key)}`,
          {
            method: "GET",
            headers: {
              accept: "application/json",
              traceparent,
            },
          },
          timeoutMs,
          options.signal,
        );
      }
    }

    if (!response.ok) {
      const errPayload = await response.json().catch(() => null);
      return emit({
        status: "error",
        error: parseErrorMessage(errPayload, response.status),
      });
    }

    const result = (await response.json()) as ChaosRunResponse;

    const [spansResp, ledgerResp] = await Promise.all([
      fetchHop(
        fetchImpl,
        `${baseUrl}/api/spans?trace_id=${encodeURIComponent(result.trace_id)}&limit=100`,
        {
          method: "GET",
          headers: { accept: "application/json", traceparent },
        },
        timeoutMs,
        options.signal,
      ).catch(() => null),
      fetchHop(
        fetchImpl,
        `${baseUrl}/api/ledger?limit=50`,
        {
          method: "GET",
          headers: { accept: "application/json", traceparent },
        },
        timeoutMs,
        options.signal,
      ).catch(() => null),
    ]);

    let spans: OtelSpan[] = [];
    if (spansResp?.ok) {
      const spansBody = (await spansResp.json()) as SpansListResponse;
      spans = spansBody.spans;
    }

    let ledger: LedgerEvent[] = [];
    let chainIntact = true;
    if (ledgerResp?.ok) {
      const ledgerBody = (await ledgerResp.json()) as LedgerListResponse;
      ledger = ledgerBody.events;
      chainIntact = ledgerBody.chain_intact;
    }

    return emit({
      status: "completed",
      phase: null,
      remainingMs: 0,
      traceId: result.trace_id,
      result,
      spans,
      ledger,
      chainIntact,
      error: null,
    });
  } catch (err) {
    if (isAbortError(err) || options.signal?.aborted) {
      return emit({
        status: "cancelled",
        remainingMs: 0,
        error: "Run cancelled by operator",
      });
    }
    return emit({
      status: "error",
      remainingMs: 0,
      error: err instanceof Error ? err.message : "Unknown network error",
    });
  }
}

export interface LiveSnapshotResponse {
  schema: "actguard.v1";
  source: "neon_http" | "upstream";
  spans: SpansListResponse;
  ledger: LedgerListResponse;
}

export type LiveSnapshotOutcome =
  | { kind: "ok"; snapshot: LiveSnapshotResponse }
  | { kind: "warming_up"; warmup: WarmupAcceptedResponse }
  | { kind: "error"; message: string };

export async function fetchLiveSnapshot(
  options: {
    baseUrl?: string;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    perHopTimeoutMs?: number;
  } = {},
): Promise<LiveSnapshotOutcome> {
  const baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.perHopTimeoutMs ?? PER_HOP_TIMEOUT_MS;
  try {
    const resp = await fetchHop(
      fetchImpl,
      `${baseUrl}/api/snapshot?limit=100`,
      { method: "GET", headers: { accept: "application/json" } },
      timeoutMs,
      options.signal,
    );
    if (resp.status === 202) {
      const warmup = (await resp.json()) as WarmupAcceptedResponse;
      return { kind: "warming_up", warmup };
    }
    if (!resp.ok) {
      const errPayload = await resp.json().catch(() => null);
      return { kind: "error", message: parseErrorMessage(errPayload, resp.status) };
    }
    const snapshot = (await resp.json()) as LiveSnapshotResponse;
    return { kind: "ok", snapshot };
  } catch (err) {
    return {
      kind: "error",
      message: err instanceof Error ? err.message : "Failed to load live snapshot",
    };
  }
}

export async function verifyLedgerChain(
  baseUrl = "",
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<LedgerVerifyResponse> {
  const resp = await fetchHop(
    fetchImpl,
    `${baseUrl.replace(/\/+$/, "")}/api/ledger/verify`,
    { method: "GET", headers: { accept: "application/json" } },
    PER_HOP_TIMEOUT_MS,
  );
  if (!resp.ok) {
    throw new Error(`Ledger verify failed with HTTP ${resp.status}`);
  }
  return (await resp.json()) as LedgerVerifyResponse;
}

export class OfflineChaosSimulator {
  private readonly runs = new Map<string, ChaosRunResponse>();
  private readonly spansByTrace = new Map<string, OtelSpan[]>();
  private readonly ledgerEvents: LedgerEvent[] = [BASELINE_LEDGER_EVENT];
  private nextRingId = BASELINE_SPANS.length + 1;

  constructor() {
    this.runs.set(BASELINE_IDEM_KEY, BASELINE_CHAOS_RUN);
    this.spansByTrace.set(BASELINE_CHAOS_RUN.trace_id, [...BASELINE_SPANS]);
  }

  getLedger(): LedgerEvent[] {
    return [...this.ledgerEvents];
  }

  getSpansForTrace(traceId: string): OtelSpan[] {
    return [...(this.spansByTrace.get(traceId) ?? [])];
  }

  async run(
    request: ChaosRunRequest,
    options: {
      signal?: AbortSignal;
      sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
      warmupMs?: number;
      onStateChange?: (state: ChaosRunnerState) => void;
    } = {},
  ): Promise<ChaosRunnerState> {
    const sleepImpl = options.sleepImpl ?? abortableSleep;
    const traceparent = request.traceparent ?? buildTraceparent();
    const traceId = traceparent.split("-")[1] ?? generateTraceId();
    const warmupMs = options.warmupMs ?? 3000;

    let state: ChaosRunnerState = {
      status: "requesting",
      phase: null,
      attempt: 0,
      maxAttempts: MAX_POLL_ATTEMPTS,
      retryAfterMs: DEFAULT_RETRY_AFTER_MS,
      remainingMs: 0,
      traceId,
      idempotencyKey: request.idempotency_key,
      result: null,
      spans: [],
      ledger: [...this.ledgerEvents],
      chainIntact: true,
      error: null,
    };

    const emit = (patch: Partial<ChaosRunnerState>): ChaosRunnerState => {
      state = { ...state, ...patch };
      options.onStateChange?.(state);
      return state;
    };

    emit({});

    try {
      const existing = this.runs.get(request.idempotency_key);
      if (existing) {
        if (existing.preset_id !== request.preset_id) {
          return emit({
            status: "error",
            error: `IDEMPOTENCY_KEY_MISMATCH: Key ${request.idempotency_key} is already bound to ${existing.preset_id}`,
          });
        }
        const replayed: ChaosRunResponse = {
          ...existing,
          idempotent_replay: true,
        };
        return emit({
          status: "completed",
          phase: null,
          traceId: replayed.trace_id,
          result: replayed,
          spans: this.getSpansForTrace(replayed.trace_id),
          ledger: [...this.ledgerEvents],
          chainIntact: true,
        });
      }

      if (request.simulate_cold_start || request.preset_id === "preset-cold-start-202") {
        emit({
          status: "warming_up",
          phase: request.simulate_cold_start ? "edge_wake" : "engine_warmup",
          attempt: 1,
          retryAfterMs: DEFAULT_RETRY_AFTER_MS,
          remainingMs: warmupMs,
        });
        await sleepImpl(warmupMs, options.signal);
      }

      const preset = PRESETS.find((p) => p.preset_id === request.preset_id);
      if (!preset) {
        return emit({
          status: "error",
          error: `UNKNOWN_PRESET: Unknown preset_id ${request.preset_id}`,
        });
      }

      const shouldCommitLedger = !NON_COMMITTING_PRESETS.has(preset.preset_id);
      const lastEvent = this.ledgerEvents[this.ledgerEvents.length - 1] ?? null;
      const runIndex = this.runs.size + 1;
      const runId = `run-${preset.preset_id.replace("preset-", "")}-${String(runIndex).padStart(4, "0")}`;

      let ledgerHead = lastEvent
        ? {
            seq: lastEvent.seq,
            event_hash: lastEvent.event_hash,
            prev_hash: lastEvent.prev_hash,
          }
        : {
            seq: 0,
            event_hash: GENESIS_PREV_HASH,
            prev_hash: GENESIS_PREV_HASH,
          };

      if (shouldCommitLedger) {
        const seq = lastEvent ? lastEvent.seq + 1 : 1;
        const prevHash = lastEvent ? lastEvent.event_hash : GENESIS_PREV_HASH;
        const eventHash = computeLedgerEventHash({
          seq,
          run_id: runId,
          preset_id: preset.preset_id,
          idempotency_key: request.idempotency_key,
          trace_id: traceId,
          verdict: preset.expected_verdict,
          prev_hash: prevHash,
        });

        const event: LedgerEvent = {
          seq,
          run_id: runId,
          preset_id: preset.preset_id,
          idempotency_key: request.idempotency_key,
          trace_id: traceId,
          verdict: preset.expected_verdict,
          prev_hash: prevHash,
          event_hash: eventHash,
          created_at: new Date().toISOString(),
        };
        this.ledgerEvents.push(event);
        ledgerHead = {
          seq: event.seq,
          event_hash: event.event_hash,
          prev_hash: event.prev_hash,
        };
      }

      const spans = buildSpansForPreset(preset.preset_id, traceId, this.nextRingId, true);
      this.nextRingId += spans.length;
      this.spansByTrace.set(traceId, spans);

      const response: ChaosRunResponse = {
        schema: "actguard.v1",
        run_id: runId,
        preset_id: preset.preset_id,
        status: "completed",
        idempotent_replay: false,
        trace_id: traceId,
        traceparent,
        fault_injected: {
          kind: preset.fault_kind,
          target_mode: "standalone_simulator",
        },
        oracle_verdict: {
          verdict: preset.expected_verdict,
          oracle_mode: "exogenous_deterministic",
          assertions: preset.expected_assertions.map((a) => ({
            name: a.name,
            passed: true,
            expected: a.expected,
            actual: a.expected,
          })),
        },
        ledger_head: ledgerHead,
        spans_recorded: preset.expected_spans.length,
      };
      this.runs.set(request.idempotency_key, response);

      return emit({
        status: "completed",
        phase: null,
        remainingMs: 0,
        traceId,
        result: response,
        spans,
        ledger: [...this.ledgerEvents],
        chainIntact: true,
        error: null,
      });
    } catch (err) {
      if (isAbortError(err) || options.signal?.aborted) {
        return emit({
          status: "cancelled",
          remainingMs: 0,
          error: "Run cancelled by operator",
        });
      }
      return emit({
        status: "error",
        remainingMs: 0,
        error: err instanceof Error ? err.message : "Offline simulation error",
      });
    }
  }
}
