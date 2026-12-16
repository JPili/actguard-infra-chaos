export interface KafkaHeartbeatEnv {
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

export interface KafkaHeartbeatResult {
  ok: boolean;
  project: string;
  service: string;
  endpoint: ParsedKafkaEndpoint | null;
  ca_pem_validated: boolean;
  previous_state: string;
  self_healed: boolean;
  current_state: string;
}

const DEFAULT_KAFKA_PORT = 9092;
const BEGIN_CERT = "-----BEGIN CERTIFICATE-----";
const END_CERT = "-----END CERTIFICATE-----";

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

export function normalizeAndValidateCaPem(rawPem: string | undefined): string | null {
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
    throw new Error("Invalid AIVEN_CA_PEM: missing valid PEM certificate boundaries");
  }

  const innerBody = normalized
    .slice(beginIdx + BEGIN_CERT.length, endIdx)
    .replace(/\s+/g, "");

  if (innerBody.length === 0 || !/^[A-Za-z0-9+/=]+$/.test(innerBody)) {
    throw new Error("Invalid AIVEN_CA_PEM: malformed certificate payload");
  }

  return `${normalized}\n`;
}

export async function runKafkaHeartbeat(
  env: KafkaHeartbeatEnv,
  fetchFn: typeof fetch = fetch,
): Promise<KafkaHeartbeatResult> {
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
