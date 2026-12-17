// Copyright 2026 JPili. Licensed under the Apache-2.0 License.
import http from "k6/http";
import { check, sleep } from "k6";

const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:8000";
const ORIGIN_SECRET = __ENV.ORIGIN_SECRET || "dev-origin-secret-actguard";

const LEDGER_PRESETS = [
  "preset-http-500-burst",
  "preset-cold-start-202",
  "preset-duplicate-webhook",
];

// Tolerate 202 warming_up during pod replacement; track real errors strictly.
http.setResponseCallback(http.expectedStatuses(200, 202));

export const options = {
  vus: Number(__ENV.VUS || 3),
  duration: __ENV.DURATION || "30s",
  gracefulStop: "5s",
  thresholds: {
    http_req_failed: ["rate<0.15"],
  },
};

export default function () {
  const headers = {
    "Content-Type": "application/json",
    "X-Origin-Secret": ORIGIN_SECRET,
  };
  const presetId = LEDGER_PRESETS[(__VU + __ITER) % LEDGER_PRESETS.length];
  const idemKey = `kind-chaos-vu${__VU}-iter${__ITER}`;
  const payload = JSON.stringify({
    preset_id: presetId,
    idempotency_key: idemKey,
    target_mode: "standalone_simulator",
  });

  const first = http.post(`${BASE_URL}/v1/chaos/run`, payload, {
    headers,
    timeout: "5s",
  });
  check(first, {
    "first run 200 or 202": (r) => r.status === 200 || r.status === 202,
  });

  if (first.status === 200) {
    const replay = http.post(`${BASE_URL}/v1/chaos/run`, payload, {
      headers,
      timeout: "5s",
    });
    check(replay, {
      "replay 200": (r) => r.status === 200,
      "replay marks idempotent_replay=true": (r) => r.json("idempotent_replay") === true,
    });
  }

  sleep(0.4);
}

export function teardown() {
  const verify = http.get(`${BASE_URL}/v1/ledger/verify`, {
    headers: { "X-Origin-Secret": ORIGIN_SECRET },
    timeout: "5s",
  });
  check(verify, {
    "kind teardown verify 200": (r) => r.status === 200,
    "kind teardown chain_intact": (r) => r.json("chain_intact") === true,
  });
}
