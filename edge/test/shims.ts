import { GlobalGateDO, type GlobalGateEnv } from "../src/global-gate-do";
import type { EdgeEnv } from "../src/index";

class InMemorySqlCursor<T extends Record<string, SqlStorageValue>> {
  private readonly rows: T[];
  private index = 0;

  constructor(rows: T[]) {
    this.rows = rows;
  }

  next(): { done?: false; value: T } | { done: true; value?: never } {
    if (this.index < this.rows.length) {
      const value = this.rows[this.index++]!;
      return { done: false, value };
    }
    return { done: true };
  }

  toArray(): T[] {
    return [...this.rows];
  }

  one(): T {
    if (this.rows.length === 0) {
      throw new Error("Expected at least one row from SqlStorageCursor.one()");
    }
    return this.rows[0]!;
  }

  *raw<U extends SqlStorageValue[]>(): IterableIterator<U> {
    for (const row of this.rows) {
      yield Object.values(row) as U;
    }
  }

  get columnNames(): string[] {
    return this.rows[0] ? Object.keys(this.rows[0]) : [];
  }

  get rowsRead(): number {
    return this.rows.length;
  }

  get rowsWritten(): number {
    return 0;
  }
}

export class InMemorySqlStorage implements SqlStorage {
  private gateHits: Array<{ id: number; ts: number }> = [];
  private nextHitId = 1;
  private wakeRow: { id: number; state: string; wake_started_at: number } | null = null;
  snapshotCache = new Map<
    string,
    { cache_key: string; cached_at_ms: number; payload_json: string; etag: string }
  >();
  dailyQuota = new Map<string, number>();
  neonAwake = new Map<string, { utc_date: string; last_hit_ms: number; awake_ms: number }>();
  billingState: {
    paused: number;
    last_status: number;
    cooldown_until_ms: number;
    reason: string;
    unreachable_until_ms: number;
  } | null = null;
  readRate = new Map<string, { window_start_ms: number; count: number }>();

  readonly Cursor = InMemorySqlCursor as unknown as SqlStorage["Cursor"];
  readonly Statement = class {} as unknown as SqlStorage["Statement"];

  get databaseSize(): number {
    return (this.gateHits.length + (this.wakeRow ? 1 : 0)) * 64;
  }

  exec<T extends Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: SqlStorageValue[]
  ): SqlStorageCursor<T> {
    const normalized = query.replace(/\s+/g, " ").trim();

    if (normalized.startsWith("CREATE TABLE IF NOT EXISTS")) {
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    if (
      normalized.startsWith(
        "INSERT OR IGNORE INTO wake_state (id, state, wake_started_at) VALUES (1, 'idle', 0)",
      )
    ) {
      if (!this.wakeRow) {
        this.wakeRow = { id: 1, state: "idle", wake_started_at: 0 };
      }
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("SELECT state, wake_started_at FROM wake_state WHERE id = 1")) {
      const rows = this.wakeRow
        ? [{ state: this.wakeRow.state, wake_started_at: this.wakeRow.wake_started_at }]
        : [];
      return new InMemorySqlCursor<T>(rows as unknown as T[]) as unknown as SqlStorageCursor<T>;
    }

    if (
      normalized.startsWith(
        "UPDATE wake_state SET state = ?, wake_started_at = ? WHERE id = 1",
      )
    ) {
      const state = String(bindings[0] ?? "idle");
      const wakeStartedAt = Number(bindings[1] ?? 0);
      this.wakeRow = { id: 1, state, wake_started_at: wakeStartedAt };
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("DELETE FROM gate_hits WHERE ts < ?")) {
      const cutoff = Number(bindings[0] ?? 0);
      this.gateHits = this.gateHits.filter((h) => h.ts >= cutoff);
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("SELECT COUNT(*) AS cnt FROM gate_hits")) {
      return new InMemorySqlCursor<T>([
        { cnt: this.gateHits.length } as unknown as T,
      ]) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("INSERT INTO gate_hits (ts) VALUES (?)")) {
      const ts = Number(bindings[0] ?? Date.now());
      this.gateHits.push({ id: this.nextHitId++, ts });
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("SELECT cache_key, cached_at_ms, payload_json, etag FROM snapshot_cache WHERE cache_key = ?")) {
      const r = this.snapshotCache.get(String(bindings[0] ?? ""));
      return new InMemorySqlCursor<T>(
        (r ? [r] : []) as unknown as T[],
      ) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("INSERT OR REPLACE INTO snapshot_cache")) {
      const k = String(bindings[0] ?? "");
      this.snapshotCache.set(k, {
        cache_key: k,
        cached_at_ms: Number(bindings[1] ?? 0),
        payload_json: String(bindings[2] ?? "{}"),
        etag: String(bindings[3] ?? ""),
      });
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("DELETE FROM snapshot_cache WHERE cache_key NOT IN")) {
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    if (normalized === "DELETE FROM snapshot_cache") {
      this.snapshotCache.clear();
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("DELETE FROM snapshot_cache WHERE cache_key = ?")) {
      this.snapshotCache.delete(String(bindings[0] ?? ""));
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("DELETE FROM daily_quota WHERE utc_date < ?")) {
      const d = String(bindings[0] ?? "");
      for (const k of this.dailyQuota.keys()) {
        if (k < d) this.dailyQuota.delete(k);
      }
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("SELECT utc_date, count FROM daily_quota WHERE utc_date = ?")) {
      const d = String(bindings[0] ?? "");
      const c = this.dailyQuota.get(d);
      return new InMemorySqlCursor<T>(
        (c !== undefined ? [{ utc_date: d, count: c }] : []) as unknown as T[],
      ) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("INSERT OR REPLACE INTO daily_quota")) {
      this.dailyQuota.set(String(bindings[0] ?? ""), Number(bindings[1] ?? 0));
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("DELETE FROM neon_awake_window WHERE utc_date < ?")) {
      const d = String(bindings[0] ?? "");
      for (const k of this.neonAwake.keys()) {
        if (k < d) this.neonAwake.delete(k);
      }
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("SELECT utc_date, last_hit_ms, awake_ms FROM neon_awake_window WHERE utc_date = ?")) {
      const r = this.neonAwake.get(String(bindings[0] ?? ""));
      return new InMemorySqlCursor<T>(
        (r ? [r] : []) as unknown as T[],
      ) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("INSERT OR REPLACE INTO neon_awake_window")) {
      const d = String(bindings[0] ?? "");
      this.neonAwake.set(d, {
        utc_date: d,
        last_hit_ms: Number(bindings[1] ?? 0),
        awake_ms: Number(bindings[2] ?? 0),
      });
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("SELECT paused, last_status, cooldown_until_ms, reason, unreachable_until_ms FROM billing_state")) {
      return new InMemorySqlCursor<T>(
        (this.billingState ? [this.billingState] : []) as unknown as T[],
      ) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("INSERT OR REPLACE INTO billing_state (id, paused, last_status, cooldown_until_ms, reason, unreachable_until_ms) VALUES (1, 1")) {
      this.billingState = {
        paused: 1,
        last_status: Number(bindings[0] ?? 403),
        cooldown_until_ms: Number(bindings[1] ?? 0),
        reason: String(bindings[2] ?? "billing-paused-403"),
        unreachable_until_ms: 0,
      };
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("INSERT OR REPLACE INTO billing_state (id, paused, last_status, cooldown_until_ms, reason, unreachable_until_ms) VALUES (1, 0, 200")) {
      this.billingState = {
        paused: 0,
        last_status: 200,
        cooldown_until_ms: 0,
        reason: "",
        unreachable_until_ms: 0,
      };
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("INSERT OR REPLACE INTO billing_state (id, paused, last_status, cooldown_until_ms, reason, unreachable_until_ms) VALUES (1, 0, ?")) {
      this.billingState = {
        paused: 0,
        last_status: Number(bindings[0] ?? 503),
        cooldown_until_ms: 0,
        reason: "origin-unreachable",
        unreachable_until_ms: Number(bindings[1] ?? 0),
      };
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("DELETE FROM read_rate_window")) {
      const cutoff = Number(bindings[0] ?? 0);
      for (const [k, v] of this.readRate.entries()) {
        if (v.window_start_ms < cutoff) this.readRate.delete(k);
      }
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("SELECT window_start_ms, count FROM read_rate_window")) {
      const r = this.readRate.get(String(bindings[0] ?? ""));
      return new InMemorySqlCursor<T>(
        (r ? [r] : []) as unknown as T[],
      ) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("INSERT OR REPLACE INTO read_rate_window")) {
      this.readRate.set(String(bindings[0] ?? ""), {
        window_start_ms: Number(bindings[1] ?? 0),
        count: 1,
      });
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    if (normalized.startsWith("UPDATE read_rate_window SET count = ?")) {
      const r = this.readRate.get(String(bindings[1] ?? ""));
      if (r) r.count = Number(bindings[0] ?? 0);
      return new InMemorySqlCursor<T>([]) as unknown as SqlStorageCursor<T>;
    }

    throw new Error(`Unsupported SQL query in InMemorySqlStorage shim: ${normalized}`);
  }
}

export class MockExecutionContext implements ExecutionContext {
  readonly props = {};
  readonly tracing = {} as Tracing;
  private readonly pending: Promise<unknown>[] = [];

  waitUntil(promise: Promise<unknown>): void {
    this.pending.push(promise.catch(() => undefined));
  }

  passThroughOnException(): void {}

  async flush(): Promise<void> {
    while (this.pending.length > 0) {
      const batch = this.pending.splice(0, this.pending.length);
      await Promise.all(batch);
    }
  }
}

export function createMockDurableObjectState(): {
  state: DurableObjectState;
  ctx: MockExecutionContext;
  sql: InMemorySqlStorage;
} {
  const ctx = new MockExecutionContext();
  const sql = new InMemorySqlStorage();
  const storage = {
    sql,
  } as unknown as DurableObjectStorage;

  const state = {
    props: {},
    id: { toString: () => "mock-do-id", equals: () => true } as unknown as DurableObjectId,
    storage,
    waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p),
    blockConcurrencyWhile: async <T>(cb: () => Promise<T>) => cb(),
    acceptWebSocket: () => {},
    getWebSockets: () => [],
    setWebSocketAutoResponse: () => {},
    getWebSocketAutoResponse: () => null,
    getWebSocketAutoResponseTimestamp: () => null,
    setHibernatableWebSocketEventTimeout: () => {},
    getHibernatableWebSocketEventTimeout: () => null,
    abort: () => {},
  } as unknown as DurableObjectState;

  return { state, ctx, sql };
}

export function createMockGlobalGateNamespace(env: GlobalGateEnv): {
  namespace: DurableObjectNamespace;
  doInstance: GlobalGateDO;
  ctx: MockExecutionContext;
  sql: InMemorySqlStorage;
} {
  const { state, ctx, sql } = createMockDurableObjectState();
  const doInstance = new GlobalGateDO(state, env);

  const stub = {
    id: state.id,
    name: "global-chaos-gate",
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      return doInstance.fetch(req);
    },
  } as unknown as DurableObjectStub;

  const namespace = {
    idFromName: () => state.id,
    idFromString: () => state.id,
    newUniqueId: () => state.id,
    get: () => stub,
    jurisdiction: () => namespace,
  } as unknown as DurableObjectNamespace;

  return { namespace, doInstance, ctx, sql };
}

export class MockRateLimiter implements RateLimit {
  private readonly maxPerWindow: number;
  private readonly windowMs: number;
  private readonly hitsByKey = new Map<string, number[]>();

  constructor(maxPerWindow = 6, windowMs = 60_000) {
    this.maxPerWindow = maxPerWindow;
    this.windowMs = windowMs;
  }

  async limit(options: { key: string }): Promise<{ success: boolean }> {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const prev = (this.hitsByKey.get(options.key) ?? []).filter((ts) => ts >= cutoff);
    if (prev.length >= this.maxPerWindow) {
      this.hitsByKey.set(options.key, prev);
      return { success: false };
    }
    prev.push(now);
    this.hitsByKey.set(options.key, prev);
    return { success: true };
  }
}

export class MockCache implements Cache {
  private readonly entries = new Map<string, Response>();

  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    const key = request instanceof Request ? request.url : String(request);
    const hit = this.entries.get(key);
    return hit ? hit.clone() : undefined;
  }

  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    const key = request instanceof Request ? request.url : String(request);
    this.entries.set(key, response.clone());
  }

  async delete(request: RequestInfo | URL): Promise<boolean> {
    const key = request instanceof Request ? request.url : String(request);
    return this.entries.delete(key);
  }
}

export function installMockDefaultCache(): MockCache {
  const cache = new MockCache();
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    writable: true,
    value: {
      default: cache,
      open: async () => cache,
      match: cache.match.bind(cache),
      has: async () => false,
      delete: async () => false,
    },
  });
  return cache;
}

export function createTestEdgeEnv(overrides: Partial<EdgeEnv> = {}): {
  env: EdgeEnv;
  doCtx: MockExecutionContext;
  rateLimiter: MockRateLimiter;
  readRateLimiter: MockRateLimiter;
  sql: InMemorySqlStorage;
  kvStore: Map<string, string>;
} {
  const engineBase = overrides.ENGINE_BASE_URL ?? "http://engine.internal:8000";
  const rateLimiter = new MockRateLimiter(6, 60_000);
  const readRateLimiter = new MockRateLimiter(60, 60_000);
  const kvStore = new Map<string, string>();
  const gate = createMockGlobalGateNamespace({
    ENGINE_BASE_URL: engineBase,
    ORIGIN_SECRET: overrides.ORIGIN_SECRET ?? "dev-origin-secret",
    RENDER_DEPLOY_HOOK_URL: overrides.RENDER_DEPLOY_HOOK_URL,
    EDGE_PROBE_BUDGET_MS: overrides.EDGE_PROBE_BUDGET_MS ?? "40",
    DAILY_WRITE_QUOTA: overrides.DAILY_WRITE_QUOTA ?? "300",
  });

  const assets = {
    fetch: async (req: RequestInfo | URL) => {
      const url = req instanceof Request ? req.url : String(req);
      return new Response(`<html>static asset for ${url}</html>`, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  } as unknown as Fetcher;

  const fallbackKv = {
    get: async (k: string) => kvStore.get(k) ?? null,
    put: async (k: string, v: string) => {
      kvStore.set(k, v);
    },
    delete: async (k: string) => {
      kvStore.delete(k);
    },
  } as unknown as KVNamespace;

  const env: EdgeEnv = {
    ASSETS: assets,
    CHAOS_RATE_LIMITER: rateLimiter,
    RL_READ_IP: readRateLimiter,
    FALLBACK_KV: fallbackKv,
    GLOBAL_GATE: gate.namespace,
    ENGINE_BASE_URL: engineBase,
    ORIGIN_SECRET: "dev-origin-secret",
    STRIPE_TEST_WEBHOOK_SECRET: "whsec_test_actguard_demo_secret_001",
    EDGE_PROBE_BUDGET_MS: "40",
    DAILY_WRITE_QUOTA: "300",
    ...overrides,
  };

  return {
    env,
    doCtx: gate.ctx,
    rateLimiter,
    readRateLimiter,
    sql: gate.sql,
    kvStore,
  };
}
