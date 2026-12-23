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
export const DEFAULT_DAILY_WRITE_QUOTA = 300;
export const NEON_AWAKE_CAP_MS = 41_400_000; // 11.5h / UTC day
const NEON_HIT_MAX_GAP_MS = 300_000;
const BILLING_PAUSE_COOLDOWN_MS = 60_000;
const UNREACHABLE_COOLDOWN_MS = 60_000;
const READ_IP_LIMIT = 60;
const READ_IP_WINDOW_MS = 60_000;
const MAX_CACHE_ENTRIES = 64;

export type WakeStateValue = "idle" | "waking" | "ready";

export interface GlobalGateEnv {
  ENGINE_BASE_URL?: string;
  RENDER_DEPLOY_HOOK_URL?: string;
  ORIGIN_SECRET?: string;
  UPSTREAM_WARMUP_MS?: string;
  EDGE_PROBE_BUDGET_MS?: string;
  DAILY_WRITE_QUOTA?: string;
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

interface SnapshotCacheRow extends Record<string, SqlStorageValue> {
  cache_key: string;
  cached_at_ms: number;
  payload_json: string;
  etag: string;
}

interface DailyQuotaRow extends Record<string, SqlStorageValue> {
  utc_date: string;
  count: number;
}

interface NeonAwakeRow extends Record<string, SqlStorageValue> {
  utc_date: string;
  last_hit_ms: number;
  awake_ms: number;
}

interface BillingStateRow extends Record<string, SqlStorageValue> {
  paused: number;
  last_status: number;
  cooldown_until_ms: number;
  reason: string;
  unreachable_until_ms: number;
}

interface ReadRateRow extends Record<string, SqlStorageValue> {
  window_start_ms: number;
  count: number;
}

function currentUtcDate(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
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
    sql.exec(
      "CREATE TABLE IF NOT EXISTS snapshot_cache (cache_key TEXT PRIMARY KEY, cached_at_ms INTEGER NOT NULL, payload_json TEXT NOT NULL, etag TEXT NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS daily_quota (utc_date TEXT PRIMARY KEY, count INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS neon_awake_window (utc_date TEXT PRIMARY KEY, last_hit_ms INTEGER NOT NULL, awake_ms INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS billing_state (id INTEGER PRIMARY KEY CHECK (id = 1), paused INTEGER NOT NULL, last_status INTEGER NOT NULL, cooldown_until_ms INTEGER NOT NULL, reason TEXT NOT NULL, unreachable_until_ms INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS read_rate_window (ip TEXT PRIMARY KEY, window_start_ms INTEGER NOT NULL, count INTEGER NOT NULL)",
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

  private getBillingState(now: number): {
    paused: boolean;
    last_status: number;
    cooldown_until_ms: number;
    reason: string;
    unreachable: boolean;
  } {
    const rows = this.state.storage.sql
      .exec<BillingStateRow>(
        "SELECT paused, last_status, cooldown_until_ms, reason, unreachable_until_ms FROM billing_state WHERE id = 1",
      )
      .toArray();
    const row = rows[0];
    if (!row) {
      return {
        paused: false,
        last_status: 200,
        cooldown_until_ms: 0,
        reason: "",
        unreachable: false,
      };
    }
    return {
      paused: Number(row.paused) === 1 && Number(row.cooldown_until_ms) > now,
      last_status: Number(row.last_status ?? 200),
      cooldown_until_ms: Number(row.cooldown_until_ms ?? 0),
      reason: String(row.reason ?? ""),
      unreachable: Number(row.unreachable_until_ms) > now,
    };
  }

  private setBillingPaused(status: number, reason = "billing-paused-403", now = Date.now()): void {
    this.state.storage.sql.exec(
      "INSERT OR REPLACE INTO billing_state (id, paused, last_status, cooldown_until_ms, reason, unreachable_until_ms) VALUES (1, 1, ?, ?, ?, 0)",
      status,
      now + BILLING_PAUSE_COOLDOWN_MS,
      reason,
    );
  }

  private clearBillingAndUnreachable(): void {
    this.state.storage.sql.exec(
      "INSERT OR REPLACE INTO billing_state (id, paused, last_status, cooldown_until_ms, reason, unreachable_until_ms) VALUES (1, 0, 200, 0, '', 0)",
    );
  }

  private setOriginUnreachable(status: number, now = Date.now()): void {
    this.state.storage.sql.exec(
      "INSERT OR REPLACE INTO billing_state (id, paused, last_status, cooldown_until_ms, reason, unreachable_until_ms) VALUES (1, 0, ?, 0, 'origin-unreachable', ?)",
      status,
      now + UNREACHABLE_COOLDOWN_MS,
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

        // Fail-fast on 402/403/404: /readyz is unauthenticated and never returns app RBAC errors.
        if (resp.status === 402 || resp.status === 403 || resp.status === 404) {
          await resp.body?.cancel().catch(() => undefined);
          this.setBillingPaused(resp.status, "billing-paused-403", Date.now());
          this.setWakeRow("idle", 0);
          this.wakeAttempt = 0;
          return false;
        }

        if (resp.status === 200) {
          await resp.body?.cancel().catch(() => undefined);
          this.clearBillingAndUnreachable();
          this.setWakeRow("ready", 0);
          this.wakeAttempt = 0;
          this.deployHookTriggered = false;
          return true;
        }

        await resp.body?.cancel().catch(() => undefined);
        if (this.wakeAttempt >= 5) {
          this.setOriginUnreachable(resp.status, Date.now());
        }
        return false;
      } catch {
        if (this.wakeAttempt >= 5) {
          this.setOriginUnreachable(503, Date.now());
        }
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

      const billing = this.getBillingState(now);
      if (billing.paused) {
        return jsonResponse(200, {
          allowed: false,
          billing_paused: true,
          reason: "billing-paused-403",
          last_status: billing.last_status,
        });
      }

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

      // Enforce DAILY_WRITE_QUOTA (300/UTC-day) -> trips Tier-2 fallback
      const dailyLimit = parsePositiveInt(
        this.env.DAILY_WRITE_QUOTA,
        DEFAULT_DAILY_WRITE_QUOTA,
      );
      const utcDate = currentUtcDate(now);
      sql.exec("DELETE FROM daily_quota WHERE utc_date < ?", utcDate);
      const dailyRows = sql
        .exec<DailyQuotaRow>(
          "SELECT utc_date, count FROM daily_quota WHERE utc_date = ?",
          utcDate,
        )
        .toArray();
      const currentDaily = dailyRows[0] ? Number(dailyRows[0].count) : 0;
      if (currentDaily >= dailyLimit) {
        return jsonResponse(200, {
          allowed: false,
          reason: "daily-write-cap",
          daily_count: currentDaily,
          daily_limit: dailyLimit,
        });
      }
      sql.exec(
        "INSERT OR REPLACE INTO daily_quota (utc_date, count) VALUES (?, ?)",
        utcDate,
        currentDaily + 1,
      );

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
      if (this.getBillingState(Date.now()).paused) {
        return jsonResponse(200, {
          allowed: false,
          billing_paused: true,
          reason: "billing-paused-403",
        });
      }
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
      const now = Date.now();
      const billing = this.getBillingState(now);
      if (billing.paused) {
        return jsonResponse(200, {
          ready: false,
          billing_paused: true,
          reason: "billing-paused-403",
        });
      }
      const current = this.getWakeRow();
      if (current.state === "ready") {
        return jsonResponse(200, { ready: true, wake_state: "ready" });
      }
      const probe = this.wakePromise ?? this.startSingleFlightWake(now, traceparent);
      const outcome = await this.raceProbe(probe, this.getProbeBudgetMs());
      if (this.getBillingState(Date.now()).paused) {
        return jsonResponse(200, {
          ready: false,
          billing_paused: true,
          reason: "billing-paused-403",
        });
      }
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

    if (request.method === "GET" && url.pathname === "/gate/cache") {
      const key = url.searchParams.get("key") ?? "";
      if (!key) return jsonResponse(200, { hit: false });
      const rows = this.state.storage.sql
        .exec<SnapshotCacheRow>(
          "SELECT cache_key, cached_at_ms, payload_json, etag FROM snapshot_cache WHERE cache_key = ?",
          key,
        )
        .toArray();
      const row = rows[0];
      if (!row) return jsonResponse(200, { hit: false });
      return jsonResponse(200, {
        hit: true,
        cached_at_ms: Number(row.cached_at_ms),
        payload_json: String(row.payload_json),
        etag: String(row.etag),
      });
    }

    if (request.method === "PUT" && url.pathname === "/gate/cache") {
      const body = (await request.json()) as {
        key?: string;
        cached_at_ms?: number;
        payload_json?: string;
        etag?: string;
      };
      if (!body.key) return jsonResponse(400, { error: "missing_key" });
      this.state.storage.sql.exec(
        "INSERT OR REPLACE INTO snapshot_cache (cache_key, cached_at_ms, payload_json, etag) VALUES (?, ?, ?, ?)",
        body.key,
        Number(body.cached_at_ms ?? Date.now()),
        String(body.payload_json ?? "{}"),
        String(body.etag ?? ""),
      );
      this.state.storage.sql.exec(
        "DELETE FROM snapshot_cache WHERE cache_key NOT IN (SELECT cache_key FROM snapshot_cache ORDER BY cached_at_ms DESC LIMIT ?)",
        MAX_CACHE_ENTRIES,
      );
      return jsonResponse(200, { ok: true });
    }

    if (request.method === "DELETE" && url.pathname === "/gate/cache") {
      const key = url.searchParams.get("key") ?? "";
      if (!key || key === "*") {
        this.state.storage.sql.exec("DELETE FROM snapshot_cache");
      } else {
        this.state.storage.sql.exec("DELETE FROM snapshot_cache WHERE cache_key = ?", key);
      }
      return jsonResponse(200, { ok: true });
    }

    if (request.method === "GET" && url.pathname === "/gate/fallback-status") {
      const now = Date.now();
      const billing = this.getBillingState(now);
      const utcDate = currentUtcDate(now);
      const nRows = this.state.storage.sql
        .exec<NeonAwakeRow>(
          "SELECT utc_date, last_hit_ms, awake_ms FROM neon_awake_window WHERE utc_date = ?",
          utcDate,
        )
        .toArray();
      const awakeMs = nRows[0] ? Number(nRows[0].awake_ms) : 0;
      return jsonResponse(200, {
        billing_paused: billing.paused,
        last_status: billing.last_status,
        reason: billing.reason,
        origin_unreachable: billing.unreachable,
        neon_awake_ms: awakeMs,
        neon_cap_ms: NEON_AWAKE_CAP_MS,
        neon_capped: awakeMs >= NEON_AWAKE_CAP_MS,
      });
    }

    if (request.method === "POST" && url.pathname === "/gate/billing-pause") {
      const body = (await request.json().catch(() => ({}))) as {
        status?: number;
        reason?: string;
      };
      this.setBillingPaused(
        typeof body.status === "number" ? body.status : 403,
        typeof body.reason === "string" && body.reason ? body.reason : "billing-paused-403",
      );
      return jsonResponse(200, { ok: true, paused: true });
    }

    if (request.method === "POST" && url.pathname === "/gate/neon-hit") {
      const now = Date.now();
      const utcDate = currentUtcDate(now);
      const sql = this.state.storage.sql;
      sql.exec("DELETE FROM neon_awake_window WHERE utc_date < ?", utcDate);
      const rows = sql
        .exec<NeonAwakeRow>(
          "SELECT utc_date, last_hit_ms, awake_ms FROM neon_awake_window WHERE utc_date = ?",
          utcDate,
        )
        .toArray();
      const currentAwake = rows[0] ? Number(rows[0].awake_ms) : 0;
      const lastHitMs = rows[0] ? Number(rows[0].last_hit_ms) : 0;

      if (currentAwake >= NEON_AWAKE_CAP_MS) {
        return jsonResponse(200, {
          allowed: false,
          awake_ms: currentAwake,
          cap_ms: NEON_AWAKE_CAP_MS,
        });
      }

      const delta =
        lastHitMs > 0
          ? Math.min(NEON_HIT_MAX_GAP_MS, Math.max(0, now - lastHitMs))
          : 0;
      const nextAwake = currentAwake + delta;

      if (nextAwake >= NEON_AWAKE_CAP_MS) {
        sql.exec(
          "INSERT OR REPLACE INTO neon_awake_window (utc_date, last_hit_ms, awake_ms) VALUES (?, ?, ?)",
          utcDate,
          lastHitMs > 0 ? lastHitMs : now,
          nextAwake,
        );
        return jsonResponse(200, {
          allowed: false,
          awake_ms: nextAwake,
          cap_ms: NEON_AWAKE_CAP_MS,
        });
      }

      sql.exec(
        "INSERT OR REPLACE INTO neon_awake_window (utc_date, last_hit_ms, awake_ms) VALUES (?, ?, ?)",
        utcDate,
        now,
        nextAwake,
      );
      return jsonResponse(200, {
        allowed: true,
        awake_ms: nextAwake,
        cap_ms: NEON_AWAKE_CAP_MS,
      });
    }

    if (request.method === "POST" && url.pathname === "/gate/read-limit") {
      const body = (await request.json().catch(() => ({}))) as { ip?: string };
      const ip = typeof body.ip === "string" && body.ip.trim() ? body.ip.trim() : "local";
      const now = Date.now();
      const sql = this.state.storage.sql;
      sql.exec(
        "DELETE FROM read_rate_window WHERE window_start_ms < ?",
        now - READ_IP_WINDOW_MS,
      );
      const rows = sql
        .exec<ReadRateRow>(
          "SELECT window_start_ms, count FROM read_rate_window WHERE ip = ?",
          ip,
        )
        .toArray();
      const row = rows[0];
      if (!row || now - Number(row.window_start_ms) >= READ_IP_WINDOW_MS) {
        sql.exec(
          "INSERT OR REPLACE INTO read_rate_window (ip, window_start_ms, count) VALUES (?, ?, 1)",
          ip,
          now,
        );
        return jsonResponse(200, { success: true, remaining: READ_IP_LIMIT - 1 });
      }
      if (Number(row.count) >= READ_IP_LIMIT) {
        return jsonResponse(200, { success: false, remaining: 0 });
      }
      sql.exec(
        "UPDATE read_rate_window SET count = ? WHERE ip = ?",
        Number(row.count) + 1,
        ip,
      );
      return jsonResponse(200, {
        success: true,
        remaining: READ_IP_LIMIT - (Number(row.count) + 1),
      });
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
