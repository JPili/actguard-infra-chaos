// Copyright 2026 JPili. Licensed under the Apache-2.0 License.
import http from "k6/http";
import { check, sleep } from "k6";

const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:8000";
const ORIGIN_SECRET = __ENV.ORIGIN_SECRET || "dev-origin-secret-actguard";

const PRESETS = [
  "preset-http-500-burst",
  "preset-cold-start-202",
  "preset-duplicate-webhook",
  "preset-timeout-circuit",
  "preset-tamper-reject",
];

// Treat 200 and 202 warming_up as expected HTTP statuses for k6 http_req_failed metrics.
http.setResponseCallback(http.expectedStatuses(200, 202));

export const options = {
  vus: Number(__ENV.VUS || 4),
  duration: __ENV.DURATION || "15s",
  thresholds: {
    http_req_failed: ["rate<0.05"],
    http_req_duration: ["p(95)<2000"],
  },
};

function commonHeaders() {
  return {
    "Content-Type": "application/json",
    "X-Origin-Secret": ORIGIN_SECRET,
  };
}

function pollIfWarmingUp(resp, idemKey, headers) {
  let current = resp;
  for (let attempt = 0; attempt < 5 && current.status === 202; attempt++) {
    const body = current.json();
    const waitSec = Math.min(1.0, (body && body.retry_after_ms ? body.retry_after_ms : 1000) / 1000);
    sleep(waitSec);
    if (body && body.phase === "edge_wake") {
      http.get(`${BASE_URL}/readyz`, { headers });
      break;
    }
    current = http.get(`${BASE_URL}/v1/chaos/runs/${idemKey}`, { headers });
  }
  return current;
}

export default function () {
  const headers = commonHeaders();
  const presetId = PRESETS[(__VU + __ITER) % PRESETS.length];
  const idemKey = `k6-load-vu${__VU}-iter${__ITER}`;
  const payload = JSON.stringify({
    preset_id: presetId,
    idempotency_key: idemKey,
    target_mode: "standalone_simulator",
  });

  let res = http.post(`${BASE_URL}/v1/chaos/run`, payload, { headers });
  res = pollIfWarmingUp(res, idemKey, headers);

  check(res, {
    "run converged 200 or 202": (r) => r.status === 200 || r.status === 202,
    "oracle PASS when 200": (r) =>
      r.status !== 200 || (r.json("oracle_verdict.verdict") === "PASS"),
  });

  if (res.status === 200) {
    const replay = http.post(`${BASE_URL}/v1/chaos/run`, payload, { headers });
    check(replay, {
      "replay status 200": (r) => r.status === 200,
      "idempotent_replay true": (r) => r.json("idempotent_replay") === true,
    });
  }

  sleep(0.2);
}

export function teardown() {
  const verify = http.get(`${BASE_URL}/v1/ledger/verify`, {
    headers: { "X-Origin-Secret": ORIGIN_SECRET },
  });
  check(verify, {
    "verify endpoint 200": (r) => r.status === 200,
    "veriledger chain_intact": (r) => r.json("chain_intact") === true,
  });
}
