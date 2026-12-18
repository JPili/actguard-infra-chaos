export interface KafkaHeartbeatEnv {
  // Provider-agnostic managed Kafka broker probe settings (e.g., ntail.io serverless Kafka)
  KAFKA_BOOTSTRAP_SERVERS?: string;
  KAFKA_TLS?: string;
  KAFKA_CA_PEM?: string;
  // Optional legacy Aiven control-plane self-heal settings (deprecated; free tier retires 2027-01-16)
  AIVEN_PROJECT?: string;
  AIVEN_SERVICE?: string;
  AIVEN_TOKEN?: string;
  AIVEN_SERVICE_URI?: string;
  AIVEN_KAFKA_PORT?: string;
  AIVEN_CA_PEM?: string;
  AIVEN_API_BASE_URL?: string;
}

export interface ParsedKafkaEndpoint {
  host: string;
  port: number;
  uri: string;
}

export interface SocketProbeResult {
  reachable: boolean;
  reason?: string;
}

export type SocketProbeFn = (
  endpoint: ParsedKafkaEndpoint,
  useTls: boolean,
  timeoutMs: number,
) => Promise<SocketProbeResult>;

export interface KafkaHeartbeatResult {
  ok: boolean;
  project: string;
  service: string;
  endpoint: ParsedKafkaEndpoint | null;
  ca_pem_validated: boolean;
  previous_state: string;
  self_healed: boolean;
  current_state: string;
  reason?: string;
}

const DEFAULT_KAFKA_PORT = 9092;
const MAX_SOCKET_PROBE_TIMEOUT_MS = 2_500;
const MAX_BOOTSTRAP_CANDIDATES = 3;
const KAFKA_PROBE_CORRELATION_ID = 1;
const BEGIN_CERT = "-----BEGIN CERTIFICATE-----";
const END_CERT = "-----END CERTIFICATE-----";

/**
 * Minimal Kafka ApiVersions v0 request frame (API Key 18, Version 0, CorrID 1, ClientID "actguard-hb").
 * Payload length: api_key(2) + api_version(2) + corr_id(4) + client_id_len(2) + "actguard-hb"(11) = 21 (0x15).
 * Total frame length: 4-byte length prefix (21) + 21-byte payload = 25 bytes.
 */
export const KAFKA_API_VERSIONS_V0_FRAME = new Uint8Array([
  0x00, 0x00, 0x00, 0x15, // message_size = 21
  0x00, 0x12, // api_key = 18 (ApiVersions)
  0x00, 0x00, // api_version = 0
  0x00, 0x00, 0x00, 0x01, // correlation_id = 1
  0x00, 0x0b, // client_id length = 11
  0x61, 0x63, 0x74, 0x67, 0x75, 0x61, 0x72, 0x64, 0x2d, 0x68, 0x62, // "actguard-hb"
]);

export interface CloudflareSocketLike {
  opened: Promise<unknown>;
  writable: WritableStream<Uint8Array>;
  readable: ReadableStream<Uint8Array>;
  close: () => Promise<void>;
}

export type CloudflareConnectFn = (
  address: { hostname: string; port: number },
  options?: { secureTransport?: "on" | "off" | "starttls"; allowHalfOpen?: boolean },
) => CloudflareSocketLike;

export function parseKafkaPort(rawPort: string | undefined): number | null {
  if (rawPort === undefined || rawPort.trim() === "") {
    return null;
  }
  const trimmed = rawPort.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error("Invalid AIVEN_KAFKA_PORT: must be an integer between 1 and 65535");
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid AIVEN_KAFKA_PORT: out of range (1..65535)");
  }
  return port;
}

export function resolveKafkaEndpoint(
  serviceUri?: string,
  portOverride?: string,
): ParsedKafkaEndpoint | null {
  const overridePort = parseKafkaPort(portOverride);

  if (!serviceUri || serviceUri.trim() === "") {
    if (overridePort !== null) {
      return {
        host: "localhost",
        port: overridePort,
        uri: `localhost:${overridePort}`,
      };
    }
    return null;
  }

  let cleaned = serviceUri.trim();
  // Strip optional scheme like kafka://, ssl://, sasl_ssl://
  const schemeIdx = cleaned.indexOf("://");
  if (schemeIdx !== -1) {
    cleaned = cleaned.slice(schemeIdx + 3);
  }
  // Strip any trailing path
  const slashIdx = cleaned.indexOf("/");
  if (slashIdx !== -1) {
    cleaned = cleaned.slice(0, slashIdx);
  }

  let host = cleaned;
  let uriPort = DEFAULT_KAFKA_PORT;

  // Handle IPv6 [host]:port or host:port
  if (cleaned.startsWith("[")) {
    const closeBracket = cleaned.indexOf("]");
    if (closeBracket === -1) {
      throw new Error("Invalid AIVEN_SERVICE_URI: malformed bracketed host");
    }
    host = cleaned.slice(1, closeBracket);
    const rest = cleaned.slice(closeBracket + 1);
    if (rest.startsWith(":")) {
      const parsed = parseKafkaPort(rest.slice(1));
      if (parsed === null) {
        throw new Error("Invalid AIVEN_SERVICE_URI: empty port");
      }
      uriPort = parsed;
    }
  } else {
    const colonCount = (cleaned.match(/:/g) ?? []).length;
    if (colonCount > 1) {
      throw new Error("Invalid AIVEN_SERVICE_URI: ambiguous port separator");
    }
    const colonIdx = cleaned.lastIndexOf(":");
    if (colonIdx !== -1) {
      host = cleaned.slice(0, colonIdx).trim();
      const portPart = cleaned.slice(colonIdx + 1);
      const parsed = parseKafkaPort(portPart);
      if (parsed === null) {
        throw new Error("Invalid AIVEN_SERVICE_URI: empty port");
      }
      uriPort = parsed;
    }
  }

  if (!host) {
    throw new Error("Invalid AIVEN_SERVICE_URI: missing host");
  }

  const finalPort = overridePort ?? uriPort;
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return {
    host,
    port: finalPort,
    uri: `${formattedHost}:${finalPort}`,
  };
}

export function normalizeAndValidateCaPem(
  rawPem: string | undefined,
  envLabel = "AIVEN_CA_PEM",
): string | null {
  if (rawPem === undefined || rawPem.trim() === "") {
    return null;
  }

  const normalized = rawPem
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\r\n/g, "\n")
    .trim();

  const beginIdx = normalized.indexOf(BEGIN_CERT);
  const endIdx = normalized.lastIndexOf(END_CERT);

  if (beginIdx === -1 || endIdx === -1 || endIdx <= beginIdx) {
    throw new Error(`Invalid ${envLabel}: missing valid PEM certificate boundaries`);
  }

  const innerBody = normalized
    .slice(beginIdx + BEGIN_CERT.length, endIdx)
    .replace(/\s+/g, "");

  if (innerBody.length === 0 || !/^[A-Za-z0-9+/=]+$/.test(innerBody)) {
    throw new Error(`Invalid ${envLabel}: malformed certificate payload`);
  }

  return `${normalized}\n`;
}

function isValidKafkaApiVersionsHeader(buf: Uint8Array): boolean {
  if (buf.byteLength < 8) return false;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const messageSize = view.getInt32(0, false);
  const correlationId = view.getInt32(4, false);
  return messageSize >= 6 && correlationId === KAFKA_PROBE_CORRELATION_ID;
}

export async function probeKafkaSocket(
  connectFn: CloudflareConnectFn,
  endpoint: ParsedKafkaEndpoint,
  useTls: boolean,
  timeoutMs: number,
): Promise<SocketProbeResult> {
  const boundedTimeout = Math.min(Math.max(250, timeoutMs), MAX_SOCKET_PROBE_TIMEOUT_MS);
  const socket = connectFn(
    { hostname: endpoint.host, port: endpoint.port },
    {
      secureTransport: useTls ? "on" : "off",
      allowHalfOpen: false,
    },
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), boundedTimeout);
  });

  try {
    const openedPromise = socket.opened.then(() => "opened" as const);
    openedPromise.catch(() => {});
    const openedResult = await Promise.race([openedPromise, timeoutPromise]);
    if (openedResult === "timeout") {
      return { reachable: false, reason: "socket_timeout" };
    }

    const writer = socket.writable.getWriter();
    try {
      const writePromise = writer.write(KAFKA_API_VERSIONS_V0_FRAME).then(() => "written" as const);
      writePromise.catch(() => {});
      const writeResult = await Promise.race([writePromise, timeoutPromise]);
      if (writeResult === "timeout") {
        await writer.abort().catch(() => {});
        return { reachable: false, reason: "socket_timeout" };
      }
    } finally {
      writer.releaseLock();
    }

    const reader = socket.readable.getReader();
    const header = new Uint8Array(8);
    let received = 0;
    try {
      while (received < 8) {
        const readPromise = reader.read();
        readPromise.catch(() => {});
        const readResult = await Promise.race([readPromise, timeoutPromise]);
        if (readResult === "timeout") {
          await reader.cancel().catch(() => {});
          return { reachable: false, reason: "socket_timeout" };
        }
        if (readResult.value && readResult.value.byteLength > 0) {
          const take = Math.min(8 - received, readResult.value.byteLength);
          header.set(readResult.value.subarray(0, take), received);
          received += take;
        }
        if (readResult.done) {
          break;
        }
      }
    } finally {
      reader.releaseLock();
    }

    if (received < 8) {
      return { reachable: false, reason: "socket_eof" };
    }
    if (!isValidKafkaApiVersionsHeader(header)) {
      return { reachable: false, reason: "invalid_kafka_response" };
    }

    return { reachable: true, reason: "kafka_wire_probe_ok" };
  } catch {
    return { reachable: false, reason: "socket_error" };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    await socket.close().catch(() => {});
  }
}

async function defaultCloudflareSocketProbe(
  endpoint: ParsedKafkaEndpoint,
  useTls: boolean,
  timeoutMs: number,
): Promise<SocketProbeResult> {
  let connectFn: CloudflareConnectFn | undefined;

  try {
    const mod = (await import("cloudflare:sockets")) as {
      connect?: CloudflareConnectFn;
    };
    connectFn = mod.connect;
  } catch {
    return { reachable: false, reason: "sockets_unavailable" };
  }

  if (typeof connectFn !== "function") {
    return { reachable: false, reason: "sockets_unavailable" };
  }

  return probeKafkaSocket(connectFn, endpoint, useTls, timeoutMs);
}

export async function runKafkaHeartbeat(
  env: KafkaHeartbeatEnv,
  fetchFn: typeof fetch = fetch,
  socketProbe: SocketProbeFn = defaultCloudflareSocketProbe,
): Promise<KafkaHeartbeatResult> {
  // Provider-agnostic direct TCP/TLS ApiVersions v0 broker probe (e.g., ntail.io serverless Kafka),
  // strictly isolated from legacy AIVEN_* env vars during cutover windows.
  const genericEntries = (env.KAFKA_BOOTSTRAP_SERVERS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .slice(0, MAX_BOOTSTRAP_CANDIDATES);

  if (genericEntries.length > 0) {
    const endpoints: ParsedKafkaEndpoint[] = [];
    for (const entry of genericEntries) {
      const ep = resolveKafkaEndpoint(entry);
      if (ep) {
        endpoints.push(ep);
      }
    }
    if (endpoints.length === 0) {
      throw new Error("Invalid KAFKA_BOOTSTRAP_SERVERS: missing valid host:port");
    }

    const normalizedPem = normalizeAndValidateCaPem(env.KAFKA_CA_PEM, "KAFKA_CA_PEM");
    const useTls = env.KAFKA_TLS?.trim().toLowerCase() !== "false";
    const deadlineMs = Date.now() + MAX_SOCKET_PROBE_TIMEOUT_MS;

    let lastEndpoint = endpoints[0]!;
    let lastProbe: SocketProbeResult = { reachable: false, reason: "socket_timeout" };
    for (const ep of endpoints) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs < 50) {
        break;
      }
      lastEndpoint = ep;
      const probe = await socketProbe(ep, useTls, Math.min(remainingMs, MAX_SOCKET_PROBE_TIMEOUT_MS));
      lastProbe = probe;
      if (probe.reachable) {
        return {
          ok: true,
          project: "managed-kafka",
          service: ep.uri,
          endpoint: ep,
          ca_pem_validated: normalizedPem !== null,
          previous_state: "RUNNING",
          self_healed: false,
          current_state: "RUNNING",
          reason: probe.reason,
        };
      }
    }

    return {
      ok: false,
      project: "managed-kafka",
      service: lastEndpoint.uri,
      endpoint: lastEndpoint,
      ca_pem_validated: normalizedPem !== null,
      previous_state: "DEGRADED",
      self_healed: false,
      current_state: "DEGRADED",
      reason: lastProbe.reason,
    };
  }

  const project = env.AIVEN_PROJECT?.trim();
  const service = env.AIVEN_SERVICE?.trim();
  const token = env.AIVEN_TOKEN?.trim();

  if (!project || !service) {
    throw new Error("AIVEN_PROJECT and AIVEN_SERVICE must be configured");
  }
  if (!token) {
    throw new Error("AIVEN_TOKEN must be configured for Aiven Kafka heartbeat");
  }

  const endpoint = resolveKafkaEndpoint(env.AIVEN_SERVICE_URI, env.AIVEN_KAFKA_PORT);
  const normalizedPem = normalizeAndValidateCaPem(env.AIVEN_CA_PEM);
  const caPemValidated = normalizedPem !== null;

  const baseUrl = (env.AIVEN_API_BASE_URL ?? "https://api.aiven.io").replace(/\/+$/, "");
  const serviceUrl = `${baseUrl}/v1/project/${encodeURIComponent(project)}/service/${encodeURIComponent(service)}`;

  const authHeaders = {
    authorization: `Bearer ${token}`,
    accept: "application/json",
  };

  const getResp = await fetchFn(serviceUrl, {
    method: "GET",
    headers: authHeaders,
  });

  if (!getResp.ok) {
    throw new Error(`Aiven service status check failed with HTTP ${getResp.status}`);
  }

  const statusPayload = (await getResp.json()) as {
    service?: { state?: string };
    state?: string;
  };
  const previousState = statusPayload.service?.state ?? statusPayload.state ?? "UNKNOWN";

  if (previousState === "RUNNING") {
    return {
      ok: true,
      project,
      service,
      endpoint,
      ca_pem_validated: caPemValidated,
      previous_state: previousState,
      self_healed: false,
      current_state: previousState,
    };
  }

  const putResp = await fetchFn(serviceUrl, {
    method: "PUT",
    headers: {
      ...authHeaders,
      "content-type": "application/json",
    },
    body: JSON.stringify({ powered: true }),
  });

  if (!putResp.ok) {
    throw new Error(`Aiven self-heal PUT failed with HTTP ${putResp.status}`);
  }

  let currentState = "REBALANCING";
  try {
    const putPayload = (await putResp.json()) as {
      service?: { state?: string };
      state?: string;
    };
    currentState = putPayload.service?.state ?? putPayload.state ?? "STARTING";
  } catch {
    currentState = "STARTING";
  }

  return {
    ok: true,
    project,
    service,
    endpoint,
    ca_pem_validated: caPemValidated,
    previous_state: previousState,
    self_healed: true,
    current_state: currentState,
  };
}
