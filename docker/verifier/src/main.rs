// Copyright 2026 JPili. Licensed under the Apache-2.0 License.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::env;
use std::fs;
use std::io::{self, Read};
use std::process;

const GENESIS_HASH: &str = "sha256:0000000000000000000000000000000000000000000000000000000000000000";

#[derive(Debug, Clone, Deserialize)]
struct LedgerEvent {
    seq: u64,
    run_id: String,
    preset_id: String,
    idempotency_key: String,
    trace_id: String,
    verdict: String,
    prev_hash: String,
    event_hash: String,
    #[allow(dead_code)]
    created_at: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum LedgerInput {
    Wrapped { events: Vec<LedgerEvent> },
    Array(Vec<LedgerEvent>),
}

/// Exact lexicographical field order matching contracts/veriledger.v1.json:
/// ["idempotency_key", "preset_id", "prev_hash", "run_id", "seq", "trace_id", "verdict"]
#[derive(Serialize)]
struct CanonicalPayload<'a> {
    idempotency_key: &'a str,
    preset_id: &'a str,
    prev_hash: &'a str,
    run_id: &'a str,
    seq: u64,
    trace_id: &'a str,
    verdict: &'a str,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
struct VerifyResult {
    schema: &'static str,
    total_events: usize,
    chain_intact: bool,
    head_hash: String,
    broken_at_seq: Option<u64>,
}

fn compute_event_hash(ev: &LedgerEvent) -> String {
    let payload = CanonicalPayload {
        idempotency_key: &ev.idempotency_key,
        preset_id: &ev.preset_id,
        prev_hash: &ev.prev_hash,
        run_id: &ev.run_id,
        seq: ev.seq,
        trace_id: &ev.trace_id,
        verdict: &ev.verdict,
    };
    let serialized = serde_json::to_string(&payload).expect("canonical JSON serialization failed");
    let mut hasher = Sha256::new();
    hasher.update(serialized.as_bytes());
    let digest = hasher.finalize();
    let mut hex_out = String::with_capacity(7 + 64);
    hex_out.push_str("sha256:");
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex_out, "{:02x}", byte);
    }
    hex_out
}

fn verify_chain(mut events: Vec<LedgerEvent>) -> VerifyResult {
    if events.is_empty() {
        return VerifyResult {
            schema: "veriledger.v1",
            total_events: 0,
            chain_intact: true,
            head_hash: GENESIS_HASH.to_string(),
            broken_at_seq: None,
        };
    }

    events.sort_by_key(|ev| ev.seq);
    let total = events.len();
    let last_hash = events.last().map(|e| e.event_hash.clone()).unwrap_or_else(|| GENESIS_HASH.to_string());
    let mut expected_prev = GENESIS_HASH.to_string();
    let mut expected_seq: u64 = 1;

    for ev in &events {
        if ev.seq != expected_seq || ev.prev_hash != expected_prev {
            return VerifyResult {
                schema: "veriledger.v1",
                total_events: total,
                chain_intact: false,
                head_hash: last_hash,
                broken_at_seq: Some(ev.seq),
            };
        }
        let recomputed = compute_event_hash(ev);
        if ev.event_hash != recomputed {
            return VerifyResult {
                schema: "veriledger.v1",
                total_events: total,
                chain_intact: false,
                head_hash: last_hash,
                broken_at_seq: Some(ev.seq),
            };
        }
        expected_prev = ev.event_hash.clone();
        expected_seq += 1;
    }

    VerifyResult {
        schema: "veriledger.v1",
        total_events: total,
        chain_intact: true,
        head_hash: last_hash,
        broken_at_seq: None,
    }
}

fn parse_events(raw: &str) -> Result<Vec<LedgerEvent>, String> {
    let parsed: LedgerInput =
        serde_json::from_str(raw).map_err(|e| format!("Invalid veriledger.v1 JSON: {e}"))?;
    Ok(match parsed {
        LedgerInput::Wrapped { events } => events,
        LedgerInput::Array(events) => events,
    })
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let raw = if args.len() > 1 && args[1] != "-" {
        match fs::read_to_string(&args[1]) {
            Ok(data) => data,
            Err(err) => {
                eprintln!("veriledger-verify: failed to read {}: {err}", args[1]);
                process::exit(2);
            }
        }
    } else {
        let mut buf = String::new();
        if let Err(err) = io::stdin().read_to_string(&mut buf) {
            eprintln!("veriledger-verify: failed to read stdin: {err}");
            process::exit(2);
        }
        buf
    };

    let events = match parse_events(&raw) {
        Ok(ev) => ev,
        Err(err) => {
            eprintln!("veriledger-verify: {err}");
            process::exit(2);
        }
    };

    let result = verify_chain(events);
    println!(
        "{}",
        serde_json::to_string(&result).expect("failed to serialize VerifyResult")
    );
    if !result.chain_intact {
        process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verifies_canonical_chain_matching_python_reference() {
        let raw = r#"{
          "schema": "veriledger.v1",
          "total_events": 2,
          "chain_intact": true,
          "head_hash": "sha256:fce6b93a9d9543bfd769d9fd06c77765a813408e345b5327f696b7b7dbbc1615",
          "events": [
            {
              "seq": 1,
              "run_id": "run-0001",
              "preset_id": "preset-http-500-burst",
              "idempotency_key": "idem-chain-01",
              "trace_id": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              "verdict": "PASS",
              "prev_hash": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
              "event_hash": "sha256:16e0fd0cb197b1603cca720825573b43b1526f01635daac2fcff79e79599da53",
              "created_at": "2026-12-16T00:00:00+00:00"
            },
            {
              "seq": 2,
              "run_id": "run-0002",
              "preset_id": "preset-cold-start-202",
              "idempotency_key": "idem-chain-02",
              "trace_id": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              "verdict": "PASS",
              "prev_hash": "sha256:16e0fd0cb197b1603cca720825573b43b1526f01635daac2fcff79e79599da53",
              "event_hash": "sha256:fce6b93a9d9543bfd769d9fd06c77765a813408e345b5327f696b7b7dbbc1615",
              "created_at": "2026-12-16T00:00:01+00:00"
            }
          ]
        }"#;
        let events = parse_events(raw).expect("valid json");
        let res = verify_chain(events.clone());
        assert!(res.chain_intact);
        assert_eq!(res.total_events, 2);
        assert_eq!(res.broken_at_seq, None);

        // Tamper verdict on seq 2 -> must detect break at seq 2
        let mut tampered = events;
        tampered[1].verdict = "FAIL".to_string();
        let broken = verify_chain(tampered);
        assert!(!broken.chain_intact);
        assert_eq!(broken.broken_at_seq, Some(2));
    }

    #[test]
    fn rejects_invalid_genesis_prev_hash() {
        let ev = LedgerEvent {
            seq: 1,
            run_id: "run-0001".to_string(),
            preset_id: "preset-http-500-burst".to_string(),
            idempotency_key: "idem-chain-01".to_string(),
            trace_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
            verdict: "PASS".to_string(),
            prev_hash: "sha256:1111111111111111111111111111111111111111111111111111111111111111".to_string(),
            event_hash: "sha256:16e0fd0cb197b1603cca720825573b43b1526f01635daac2fcff79e79599da53".to_string(),
            created_at: None,
        };
        let res = verify_chain(vec![ev]);
        assert!(!res.chain_intact);
        assert_eq!(res.broken_at_seq, Some(1));
    }
}
