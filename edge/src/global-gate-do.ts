import {
  createUpstreamTimeoutSignal,
  extractTraceId,
  generateTraceparent,
  isDisallowedWorkerOrigin,
  resolveEngineBaseUrl,
  UPSTREAM_FETCH_TIMEOUT_MS,
} from "./guards";

export const GLOBAL_RATE_LIMIT = 30;
export const GLOBAL_WINDOW_MS = 60_000;
export const DEFAULT_PROBE_BUDGET_MS = 100;
export const RETRY_AFTER_MS = 3000;

export type WakeStateValue = "idle" | "waking" | "ready";

export interface GlobalGateEnv {
  ENGINE_BASE_URL?: string;
  RENDER_DEPLOY_HOOK_URL?: string;
  ORIGIN_SECRET?: string;
  UPSTREAM_WARMUP_MS?: string;
  EDGE_PROBE_BUDGET_MS?: string;
}

interface GateAcquireBody {
  traceparent?: string;
  idempotency_key?: string;
  force_wake?: boolean;
}

interface WakeStateRow extends Record<string, SqlStorageValue> {
  state: string;
  wake_started_at: number;
}

interface CountRow extends Record<string, SqlStorageValue> {
  cnt: number;
}

function normalizeIdempotencyKey(raw: string | undefined): string {
  if (raw && /^[a-zA-Z0-9_-]{8,64}$/.test(raw)) {
    return raw;
  }
  return "idem-edge-wake";
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export class GlobalGateDO implements DurableObject {
  private readonly state: DurableObjectState;
  private readonly env: GlobalGateEnv;
  private initialized = false;
  private wakePromise: Promise<boolean> | null = null;
  private wakeAttempt = 0;
  private deployHookTriggered = false;

  constructor(state: DurableObjectState, env: GlobalGateEnv) {
    this.state = state;
    this.env = env;
  }

  private ensureSchema(): void {
    if (this.initialized) {
      return;
    }
    const sql = this.state.storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS gate_hits (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS wake_state (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL, wake_started_at INTEGER NOT NULL)",
    );
    sql.exec(
      "INSERT OR IGNORE INTO wake_state (id, state, wake_started_at) VALUES (1, 'idle', 0)",
    );
    this.initialized = true;
  }

  private getWakeRow(): { state: WakeStateValue; wake_started_at: number } {
    const row = this.state.storage.sql
      .exec<WakeStateRow>("SELECT state, wake_started_at FROM wake_state WHERE id = 1")
      .one();
    const raw = row.state;
    const state: WakeStateValue =
      raw === "waking" || raw === "ready" ? raw : "idle";
    return {
      state,
      wake_started_at: Number(row.wake_started_at ?? 0),
    };
  }

  private setWakeRow(state: WakeStateValue, wakeStartedAt: number): void {
    this.state.storage.sql.exec(
      "UPDATE wake_state SET state = ?, wake_started_at = ? WHERE id = 1",
      state,
      wakeStartedAt,
    );
  }

  private getProbeBudgetMs(): number {
    const raw = this.env.EDGE_PROBE_BUDGET_MS;
    if (raw !== undefined && raw.trim() !== "") {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return parsed;
      }
    }
    return DEFAULT_PROBE_BUDGET_MS;
  }

  private buildWake202(traceId: string, idempotencyKey: string): Response {
    return jsonResponse(
      202,
      {
        status: "warming_up",
        phase: "edge_wake",
        retry_after_ms: RETRY_AFTER_MS,
        attempt: Math.max(1, this.wakeAttempt),
        trace_id: traceId,
        idempotency_key: normalizeIdempotencyKey(idempotencyKey),
      },
      {
        "retry-after": String(Math.ceil(RETRY_AFTER_MS / 1000)),
      },
    );
  }

  private buildUnconfigured503(traceId: string): Response {
    return jsonResponse(503, {
      schema: "actguard.v1",
      error_code: "UPSTREAM_UNCONFIGURED",
      code: "failed_precondition",
      message:
        "Upstream ENGINE_BASE_URL is unset or points to a non-routable loopback/IP origin",
      trace_id: traceId,
    });
  }

  private startSingleFlightWake(now: number, traceparent: string): Promise<boolean> {
    if (this.wakePromise) {
      return this.wakePromise;
    }

    const engineBase = resolveEngineBaseUrl(this.env.ENGINE_BASE_URL);
    if (!engineBase) {
      this.setWakeRow("idle", 0);
      return Promise.resolve(false);
    }

    this.wakeAttempt += 1;
    this.setWakeRow("waking", now);

    const deployHook = this.env.RENDER_DEPLOY_HOOK_URL?.trim();

    const probe = (async (): Promise<boolean> => {
      try {
        if (deployHook && !isDisallowedWorkerOrigin(deployHook) && !this.deployHookTriggered) {
          this.deployHookTriggered = true;
          await fetch(deployHook, {
            method: "POST",
            signal: createUpstreamTimeoutSignal(UPSTREAM_FETCH_TIMEOUT_MS),
          }).catch(() => undefined);
        }

        const headers = new Headers({
          accept: "application/json",
          traceparent,
        });
        if (this.env.ORIGIN_SECRET) {
          headers.set("x-origin-secret", this.env.ORIGIN_SECRET);
        }

        const resp = await fetch(`${engineBase}/readyz`, {
          method: "GET",
          headers,
          signal: createUpstreamTimeoutSignal(UPSTREAM_FETCH_TIMEOUT_MS),
        });

        if (resp.status === 200) {
          this.setWakeRow("ready", 0);
          this.wakeAttempt = 0;
          this.deployHookTriggered = false;
          return true;
        }
        return false;
      } catch {
        return false;
      } finally {
        this.wakePromise = null;
      }
    })();

    this.wakePromise = probe;
    this.state.waitUntil(probe);
    return probe;
  }

  private async raceProbe(
    promise: Promise<boolean>,
    budgetMs: number,
  ): Promise<"ready" | "cold" | "timeout"> {
    if (budgetMs <= 0) {
      return "timeout";
    }
    let timerId: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race<boolean | "timeout">([
        promise,
        new Promise<"timeout">((resolve) => {
          timerId = setTimeout(() => resolve("timeout"), budgetMs);
        }),
      ]);
      if (result === "timeout") {
        return "timeout";
      }
      return result ? "ready" : "cold";
    } finally {
      if (timerId !== undefined) {
        clearTimeout(timerId);
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    this.ensureSchema();
    const url = new URL(request.url);
    const traceparent = request.headers.get("traceparent") ?? generateTraceparent();
    const traceId = extractTraceId(traceparent);

    if (request.method === "POST" && url.pathname === "/gate/acquire") {
      const now = Date.now();
      const sql = this.state.storage.sql;
      sql.exec("DELETE FROM gate_hits WHERE ts < ?", now - GLOBAL_WINDOW_MS);
      const countRow = sql.exec<CountRow>("SELECT COUNT(*) AS cnt FROM gate_hits").one();
      const hits = Number(countRow.cnt ?? 0);

      if (hits >= GLOBAL_RATE_LIMIT) {
        return jsonResponse(
          429,
          {
            schema: "actguard.v1",
            error_code: "GLOBAL_RATE_CAP",
            code: "resource_exhausted",
            message: "Global rate limit exceeded (30 requests per 60s)",
            limit: GLOBAL_RATE_LIMIT,
            window_s: 60,
            trace_id: traceId,
          },
          { "retry-after": "60" },
        );
      }

      sql.exec("INSERT INTO gate_hits (ts) VALUES (?)", now);

      let payload: GateAcquireBody = {};
      try {
        const text = await request.text();
        if (text.trim() !== "") {
          payload = JSON.parse(text) as GateAcquireBody;
        }
      } catch {
        payload = {};
      }

      const idemKey = normalizeIdempotencyKey(payload.idempotency_key);
      if (!resolveEngineBaseUrl(this.env.ENGINE_BASE_URL)) {
        return this.buildUnconfigured503(traceId);
      }
      const current = this.getWakeRow();

      if (current.state === "ready" && !payload.force_wake) {
        return jsonResponse(200, { allowed: true, wake_state: "ready" });
      }

      const canReprobeWhileWaking =
        current.state === "waking" &&
        !this.wakePromise &&
        now - current.wake_started_at >= RETRY_AFTER_MS;

      if (current.state === "waking" && !this.wakePromise && !canReprobeWhileWaking) {
        return this.buildWake202(traceId, idemKey);
      }

      const isFreshTrigger =
        current.state === "idle" || Boolean(payload.force_wake) || canReprobeWhileWaking;
      const activeProbe = isFreshTrigger
        ? this.startSingleFlightWake(now, traceparent)
        : this.wakePromise!;

      const budget = this.getProbeBudgetMs();
      const elapsed = now - current.wake_started_at;
      const remainingBudget = isFreshTrigger
        ? budget
        : Math.max(0, budget - Math.max(0, elapsed));

      const outcome = await this.raceProbe(activeProbe, remainingBudget);
      if (outcome === "ready") {
        return jsonResponse(200, { allowed: true, wake_state: "ready" });
      }
      return this.buildWake202(traceId, idemKey);
    }

    if (request.method === "POST" && url.pathname === "/gate/mark-waking") {
      const now = Date.now();
      let payload: GateAcquireBody = {};
      try {
        const text = await request.text();
        if (text.trim() !== "") {
          payload = JSON.parse(text) as GateAcquireBody;
        }
      } catch {
        payload = {};
      }
      const idemKey = normalizeIdempotencyKey(payload.idempotency_key);
      this.startSingleFlightWake(now, traceparent);
      return this.buildWake202(traceId, idemKey);
    }

    if (request.method === "GET" && url.pathname === "/gate/readyz") {
      if (!resolveEngineBaseUrl(this.env.ENGINE_BASE_URL)) {
        return this.buildUnconfigured503(traceId);
      }
      const current = this.getWakeRow();
      const now = Date.now();
      if (current.state === "ready") {
        return jsonResponse(200, { ready: true, wake_state: "ready" });
      }
      const probe = this.wakePromise ?? this.startSingleFlightWake(now, traceparent);
      const outcome = await this.raceProbe(probe, this.getProbeBudgetMs());
      if (outcome === "ready") {
        return jsonResponse(200, { ready: true, wake_state: "ready" });
      }
      return this.buildWake202(traceId, "idem-edge-readyz");
    }

    if (request.method === "GET" && url.pathname === "/gate/run-status") {
      const idemKey = normalizeIdempotencyKey(
        url.searchParams.get("idempotency_key") ?? undefined,
      );
      const current = this.getWakeRow();
      if (current.state === "waking") {
        return this.buildWake202(traceId, idemKey);
      }
      return jsonResponse(200, { wake_state: current.state });
    }

    return jsonResponse(404, {
      schema: "actguard.v1",
      error_code: "GATE_ROUTE_NOT_FOUND",
      code: "not_found",
      message: `Unknown GlobalGateDO route: ${url.pathname}`,
      trace_id: traceId,
    });
  }
}
