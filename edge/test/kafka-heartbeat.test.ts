import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import {
  KAFKA_API_VERSIONS_V0_FRAME,
  normalizeAndValidateCaPem,
  parseKafkaPort,
  probeKafkaSocket,
  resolveKafkaEndpoint,
  runKafkaHeartbeat,
  type CloudflareConnectFn,
} from "../src/kafka-heartbeat";
import { createTestEdgeEnv, MockExecutionContext } from "./shims";

const SAMPLE_CA_PEM_ESCAPED =
  "-----BEGIN CERTIFICATE-----\\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtest\\n-----END CERTIFICATE-----";

describe("12h Aiven Kafka Heartbeat", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("normalizes AIVEN_SERVICE_URI and validates AIVEN_KAFKA_PORT override", () => {
    expect(resolveKafkaEndpoint("kafka-demo.aivencloud.com:12345")).toEqual({
      host: "kafka-demo.aivencloud.com",
      port: 12345,
      uri: "kafka-demo.aivencloud.com:12345",
    });

    expect(resolveKafkaEndpoint("ssl://kafka-demo.aivencloud.com:12345", "24567")).toEqual({
      host: "kafka-demo.aivencloud.com",
      port: 24567,
      uri: "kafka-demo.aivencloud.com:24567",
    });

    expect(resolveKafkaEndpoint("kafka-demo.aivencloud.com")).toEqual({
      host: "kafka-demo.aivencloud.com",
      port: 9092,
      uri: "kafka-demo.aivencloud.com:9092",
    });

    expect(parseKafkaPort("65535")).toBe(65535);
    expect(() => parseKafkaPort("0")).toThrow(/1..65535/);
    expect(() => parseKafkaPort("65536")).toThrow(/1..65535/);
    expect(() => parseKafkaPort("not-a-port")).toThrow(/integer/);
  });

  it("normalizes escaped newlines in AIVEN_CA_PEM and rejects malformed PEM without leaking cert contents", () => {
    const normalized = normalizeAndValidateCaPem(SAMPLE_CA_PEM_ESCAPED);
    expect(normalized).toContain("-----BEGIN CERTIFICATE-----\n");
    expect(normalized).toContain("\n-----END CERTIFICATE-----\n");

    const secretMarker = "SECRET_CERT_FRAGMENT_DO_NOT_LEAK";
    expect(() =>
      normalizeAndValidateCaPem(`-----BEGIN CERTIFICATE-----\n${secretMarker}`),
    ).toThrow(/Invalid AIVEN_CA_PEM/);

    try {
      normalizeAndValidateCaPem(`bad-pem-${secretMarker}`);
    } catch (err) {
      expect(String(err)).not.toContain(secretMarker);
    }
  });

  it("leaves RUNNING service untouched without PUT", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method });
      return new Response(JSON.stringify({ service: { state: "RUNNING" } }), { status: 200 });
    });

    const result = await runKafkaHeartbeat(
      {
        AIVEN_PROJECT: "actguard-demo",
        AIVEN_SERVICE: "actguard-kafka",
        AIVEN_TOKEN: "av_secret_token_never_log",
        AIVEN_SERVICE_URI: "kafka-demo.aivencloud.com:21094",
        AIVEN_CA_PEM: SAMPLE_CA_PEM_ESCAPED,
      },
      fetchMock as unknown as typeof fetch,
    );

    expect(result.ok).toBe(true);
    expect(result.previous_state).toBe("RUNNING");
    expect(result.self_healed).toBe(false);
    expect(result.ca_pem_validated).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("GET");
    expect(JSON.stringify(result)).not.toContain("av_secret_token_never_log");
    expect(JSON.stringify(result)).not.toContain("MIIBIjAN");
  });

  it("issues PUT {powered: true} self-heal when service state !== RUNNING", async () => {
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : undefined;
      requests.push({ url, method, body });

      if (method === "GET") {
        return new Response(JSON.stringify({ service: { state: "POWEROFF" } }), { status: 200 });
      }
      return new Response(JSON.stringify({ service: { state: "REBALANCING" } }), { status: 200 });
    });

    const result = await runKafkaHeartbeat(
      {
        AIVEN_PROJECT: "actguard-demo",
        AIVEN_SERVICE: "actguard-kafka",
        AIVEN_TOKEN: "av_test_token_123",
        AIVEN_SERVICE_URI: "kafka-demo.aivencloud.com:19092",
        AIVEN_KAFKA_PORT: "29092",
        AIVEN_CA_PEM: SAMPLE_CA_PEM_ESCAPED,
      },
      fetchMock as unknown as typeof fetch,
    );

    expect(result.ok).toBe(true);
    expect(result.previous_state).toBe("POWEROFF");
    expect(result.self_healed).toBe(true);
    expect(result.current_state).toBe("REBALANCING");
    expect(result.endpoint?.port).toBe(29092);

    expect(requests).toHaveLength(2);
    expect(requests[0]?.method).toBe("GET");
    expect(requests[1]?.method).toBe("PUT");
    expect(requests[1]?.url).toBe(
      "https://api.aiven.io/v1/project/actguard-demo/service/actguard-kafka",
    );
    expect(JSON.parse(requests[1]?.body ?? "{}")).toEqual({ powered: true });
  });

  it("wires scheduled() cron entrypoint to runKafkaHeartbeat", async () => {
    const methods: string[] = [];
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      methods.push(method);
      if (method === "GET") {
        return new Response(JSON.stringify({ service: { state: "POWEROFF" } }), { status: 200 });
      }
      return new Response(JSON.stringify({ service: { state: "STARTING" } }), { status: 200 });
    }) as unknown as typeof fetch;

    const { env } = createTestEdgeEnv({
      AIVEN_PROJECT: "actguard-demo",
      AIVEN_SERVICE: "actguard-kafka",
      AIVEN_TOKEN: "av_cron_token",
    });
    const ctx = new MockExecutionContext();

    await worker.scheduled(
      { cron: "0 */12 * * *", scheduledTime: Date.now(), noRetry: () => {} } as ScheduledController,
      env,
      ctx,
    );
    await ctx.flush();

    expect(methods).toEqual(["GET", "PUT"]);
  });

  it("supports provider-agnostic KAFKA_BOOTSTRAP_SERVERS TCP/TLS probe without Aiven secrets", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    let probedUri = "";
    let probedTls = false;

    const result = await runKafkaHeartbeat(
      {
        KAFKA_BOOTSTRAP_SERVERS: "cluster-demo.eu.ntail.io:9092,backup.eu.ntail.io:9092",
        KAFKA_TLS: "true",
        // Stale malformed AIVEN_CA_PEM must be ignored in generic mode during cutover
        AIVEN_CA_PEM: "stale-invalid-aiven-pem",
      },
      fetchMock as unknown as typeof fetch,
      async (endpoint, useTls) => {
        probedUri = endpoint.uri;
        probedTls = useTls;
        return { reachable: true, reason: "kafka_wire_probe_ok" };
      },
    );

    expect(result.ok).toBe(true);
    expect(result.current_state).toBe("RUNNING");
    expect(result.self_healed).toBe(false);
    expect(result.ca_pem_validated).toBe(false);
    expect(result.endpoint?.uri).toBe("cluster-demo.eu.ntail.io:9092");
    expect(result.reason).toBe("kafka_wire_probe_ok");
    expect(probedUri).toBe("cluster-demo.eu.ntail.io:9092");
    expect(probedTls).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    // Multi-broker failover within KAFKA_BOOTSTRAP_SERVERS
    const probed: string[] = [];
    const failover = await runKafkaHeartbeat(
      {
        KAFKA_BOOTSTRAP_SERVERS: "primary.invalid:9092,secondary.eu.ntail.io:9092",
        KAFKA_TLS: "true",
      },
      fetchMock as unknown as typeof fetch,
      async (endpoint) => {
        probed.push(endpoint.uri);
        return endpoint.uri === "secondary.eu.ntail.io:9092"
          ? { reachable: true, reason: "kafka_wire_probe_ok" }
          : { reachable: false, reason: "socket_error" };
      },
    );
    expect(failover.ok).toBe(true);
    expect(failover.endpoint?.uri).toBe("secondary.eu.ntail.io:9092");
    expect(probed).toEqual(["primary.invalid:9092", "secondary.eu.ntail.io:9092"]);

    const degraded = await runKafkaHeartbeat(
      {
        KAFKA_BOOTSTRAP_SERVERS: "offline.invalid:9092",
        KAFKA_TLS: "true",
      },
      fetchMock as unknown as typeof fetch,
      async () => ({ reachable: false, reason: "socket_timeout" }),
    );
    expect(degraded.ok).toBe(false);
    expect(degraded.current_state).toBe("DEGRADED");
    expect(degraded.reason).toBe("socket_timeout");
  });

  it("encodes exact 25-byte Kafka ApiVersions v0 frame and rejects timeout, EOF, and non-Kafka bytes", async () => {
    const view = new DataView(
      KAFKA_API_VERSIONS_V0_FRAME.buffer,
      KAFKA_API_VERSIONS_V0_FRAME.byteOffset,
      KAFKA_API_VERSIONS_V0_FRAME.byteLength,
    );
    expect(KAFKA_API_VERSIONS_V0_FRAME.byteLength).toBe(25);
    expect(view.getInt32(0, false)).toBe(21);
    expect(view.getInt16(4, false)).toBe(18);
    expect(view.getInt16(6, false)).toBe(0);
    expect(view.getInt32(8, false)).toBe(1);

    const ep = { host: "cluster.eu.ntail.io", port: 9092, uri: "cluster.eu.ntail.io:9092" };

    const validConnect: CloudflareConnectFn = () => ({
      opened: Promise.resolve(),
      writable: new WritableStream<Uint8Array>({ write() {} }),
      readable: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new Uint8Array([0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00]),
          );
          controller.close();
        },
      }),
      close: async () => {},
    });
    expect(await probeKafkaSocket(validConnect, ep, true, 500)).toEqual({
      reachable: true,
      reason: "kafka_wire_probe_ok",
    });

    const stalledConnect: CloudflareConnectFn = () => ({
      opened: Promise.resolve(),
      writable: new WritableStream<Uint8Array>({ write() {} }),
      readable: new ReadableStream<Uint8Array>({ start() {} }),
      close: async () => {},
    });
    expect(await probeKafkaSocket(stalledConnect, ep, true, 250)).toEqual({
      reachable: false,
      reason: "socket_timeout",
    });

    const eofConnect: CloudflareConnectFn = () => ({
      opened: Promise.resolve(),
      writable: new WritableStream<Uint8Array>({ write() {} }),
      readable: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      }),
      close: async () => {},
    });
    expect(await probeKafkaSocket(eofConnect, ep, true, 500)).toEqual({
      reachable: false,
      reason: "socket_eof",
    });

    const garbageConnect: CloudflareConnectFn = () => ({
      opened: Promise.resolve(),
      writable: new WritableStream<Uint8Array>({ write() {} }),
      readable: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("HTTP/1.1 400 Bad Request\r\n"));
          controller.close();
        },
      }),
      close: async () => {},
    });
    expect(await probeKafkaSocket(garbageConnect, ep, true, 500)).toEqual({
      reachable: false,
      reason: "invalid_kafka_response",
    });
  });
});
