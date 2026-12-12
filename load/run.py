#!/usr/bin/env python3
"""Run the bounded local experiments, compare k6 with real Prometheus samples."""
import argparse
import datetime as dt
import http.client
import json
import math
import os
from pathlib import Path
import secrets
import subprocess
import time
from urllib.parse import urlencode

ROOT = Path(__file__).resolve().parents[1]
PROFILES = ("last-seat", "browse", "purchase", "queue-off", "queue-on")
# Must match ticketdrop_gateway_duration_seconds in cmd/gateway/main.go.
BOUNDS = (.001, .0025, .005, .01, .02, .05, .1, .2, .3, .5, .75, 1, 2, 4, 8, 12)
PORTS = {}
SELECTOR = ('{job="gateway",__name__=~"up|process_start_time_seconds|'
            'ticketdrop_gateway_requests_total|ticketdrop_gateway_duration_seconds_bucket"}[10s]')


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def published_port(service, internal):
    command = ["docker", "compose", "port", service, str(internal)]
    address = subprocess.check_output(command, cwd=ROOT, text=True).strip()
    host, _, port = address.partition(":")
    require(host == "127.0.0.1" and port.isdecimal() and 0 < int(port) <= 65535,
            f"{service} must publish one loopback port")
    return int(port)


def request(path, expected=200, method="GET", data=None, key=None, port=8080):
    # Never follow redirects, consult proxy settings or accept arbitrary hosts.
    headers = {"Content-Type": "application/json", "X-Ticket-Drop": "lab"}
    if key:
        headers["Idempotency-Key"] = key
    conn = http.client.HTTPConnection("127.0.0.1", PORTS[port], timeout=12)
    try:
        conn.request(method, path, json.dumps(data) if data else None, headers)
        response = conn.getresponse()
        body = response.read()
        require(response.status == expected, f"{method} {path}: HTTP {response.status}, expected {expected}")
        return json.loads(body) if body else {}
    finally:
        conn.close()


def set_queue(enabled):
    request("/control/queue-" + ("on" if enabled else "off"), 202, "POST")
    require(request("/control/status")["queue"] == enabled, "queue toggle failed")


def reset():
    request("/api/lab/reset", 204, "POST")


def audit(sold, held):
    state = request("/api/lab/audit")
    target = dict(sold=sold, held=held, available=96 - sold - held, duplicates=0)
    require(state == target, f"ledger mismatch: {state} vs {target}")
    return state


def prepare(profile):
    reset()
    set_queue(profile != "queue-off")
    audit(0, 0)
    if profile != "last-seat":
        return audit(0, 0)
    # This is a true sellout scenario. Migrate 95 seats to sold before timing.
    for seat in request("/api/events/lab/seats")["seats"]:
        if seat["id"] == "A1":
            continue
        key = secrets.token_hex(16)
        h = request("/api/holds", 201, "POST", {"event_id": "lab", "seat_id": seat["id"]}, key)
        result = request(f"/api/holds/{h['id']}/confirm", 200, "POST", key=key)
        require(result["status"] == "sold", "pre-sale failed")
    places = request("/api/events/lab/seats")["seats"]
    require([s["id"] for s in places if s["status"] == "free"] == ["A1"], "A1 must be the only free seat")
    return audit(95, 0)


def sample():
    # Measure the barrier on Prometheus' own clock. A VM may run ahead of
    # the k6 host. Require the scrape to include every completed gateway call.
    expected = request("/control/status")["seen"]
    after = float(request("/api/v1/query?query=time%28%29", port=9090)["data"]["result"][1])
    # Range selectors return actual scrape timestamps, unlike instant vectors.
    for _ in range(28):
        time.sleep(0.2)
        result = request("/api/v1/query?" + urlencode({"query": SELECTOR}), port=9090)
        rows = result["data"]["result"]
        times = [r["values"][-1][0] for r in rows if r["metric"]["__name__"] == "up"]
        if len(times) != 1 or times[0] <= after:
            continue
        snapshot = {"scrape_ms": round(times[0] * 1000), "codes": {}, "buckets": {}}
        for row in rows:
            metric = row["metric"]
            ts, value = row["values"][-1]
            if ts != times[0]:
                continue
            name = metric["__name__"]
            if name == "up":
                require(float(value) == 1, "gateway scrape failed")
            elif name == "process_start_time_seconds":
                snapshot["process_start"] = float(value)
            elif "code" in metric:
                snapshot["codes"][metric["code"]] = int(float(value))
            elif "le" in metric:
                snapshot["buckets"][metric["le"]] = int(float(value))
        require(snapshot["codes"] and "process_start" in snapshot, "gateway metrics missing")
        bounds = sorted(float(key) for key in snapshot["buckets"] if key != "+Inf")
        require(bounds == list(BOUNDS) and "+Inf" in snapshot["buckets"], "incomplete gateway histogram")
        if sum(snapshot["codes"].values()) == expected and snapshot["buckets"].get("+Inf") == expected:
            return snapshot
    raise RuntimeError(f"no fresh Prometheus scrape matching {expected} completed calls; check other traffic")


def histogram_p95_ms(before, after, total):
    require(before.keys() == after.keys() and "+Inf" in after and len(after) >= 2,
            "missing or mismatched gateway histogram buckets")
    require(total > 0, "cannot calculate p95 without requests")
    try:
        finite = sorted((float(k), k) for k in after if k != "+Inf")
    except (TypeError, ValueError) as exc:
        raise RuntimeError("invalid histogram bound") from exc
    require(all(math.isfinite(hi) and hi >= 0 for hi, _ in finite)
            and len({hi for hi, _ in finite}) == len(finite), "invalid histogram bounds")

    # Check both scrapes and the entire interval, including the tail after p95.
    delta = {k: after[k] - before[k] for k in after}
    keys = [k for _, k in finite] + ["+Inf"]
    for counts in (before, after, delta):
        prev = 0
        for key in keys:
            require(prev <= counts[key], "non-monotonic gateway histogram or counter reset")
            prev = counts[key]
    require(delta["+Inf"] == total, "gateway histogram count differs from request count")

    threshold = total * .95
    lo, prev = 0.0, 0
    for hi, key in finite:
        current = delta[key]
        if current >= threshold:
            p95 = lo + (hi - lo) * (threshold - prev) / (current - prev)
            return round(p95 * 1000, 3)
        lo, prev = hi, current
    # Like histogram_quantile, cap a quantile in +Inf at the last finite bound.
    return round(lo * 1000, 3)


def compare(before, after, stats):
    # The VM can correct its estimated boot time while the same process runs.
    # A new process starts after the baseline, and its counters also reset.
    require(after["process_start"] * 1000 <= before["scrape_ms"], "gateway restarted")
    require(before["codes"].keys() <= after["codes"].keys(), "missing gateway series")
    delta = {c: n - before["codes"].get(c, 0) for c, n in after["codes"].items()}
    require(all(n >= 0 for n in delta.values()), "gateway counter reset")
    total = sum(delta.values())
    require(total == stats["http_reqs"]["count"],
            f"other traffic or missing requests: gateway {total}, k6 {stats['http_reqs']['count']}")
    for code, name in (("201", "created"), ("409", "taken"), ("429", "rejected")):
        require(delta.get(code, 0) == stats[name]["count"], "unexpected count for " + code)
    require(delta.get("200", 0) == stats["ok"]["count"] - stats["created"]["count"],
            "unexpected count for 200")
    require(all(n == 0 or c in {"200", "201", "409", "429"} for c, n in delta.items()),
            "unexpected HTTP status in gateway sample")
    p95_ms = histogram_p95_ms(before.get("buckets", {}), after.get("buckets", {}), total)
    return {"codes": delta, "p95_ms": p95_ms, "requests": total}


def run(profile, destination):
    print("Running", profile, flush=True)
    initial = prepare(profile)
    before = sample()
    start = time.time()
    env = {k: v for k, v in os.environ.items() if k in ("PATH", "HOME", "TMPDIR")}
    env.update(PROFILE=profile, RUN_ID=secrets.token_hex(16), GATEWAY_PORT=str(PORTS[8080]), NO_PROXY="*")
    process = subprocess.run(["k6", "run", "--no-usage-report", "--no-color", "--quiet",
                              str(ROOT / "load/scenarios.js")], stdout=subprocess.PIPE, env=env,
                             timeout=70, text=True)
    end = time.time()
    after = sample()
    summary = json.loads(process.stdout)
    require(process.returncode == 0, f"k6 thresholds failed: {summary}")
    require(summary.get("dropped_iterations", {}).get("count", 0) == 0, "dropped iterations")
    comparison = compare(before, after, summary)
    final = audit(*{"last-seat": (95, 1), "purchase": (60, 0)}.get(profile, (0, 0)))
    if profile == "last-seat":
        seats = request("/api/events/lab/seats")["seats"]
        require([s["id"] for s in seats if s["status"] == "held"] == ["A1"], "A1 not held")
    document = {
        "profile": profile, "started_ms": round(start * 1000), "ended_ms": round(end * 1000),
        "started_utc": dt.datetime.fromtimestamp(start, dt.timezone.utc).isoformat(),
        "health": request("/health"), "initial_audit": initial, "final_audit": final,
        "k6": summary, "prometheus": {"before": before, "after": after, "delta": comparison},
    }
    (destination / f"{profile}.json").write_text(json.dumps(document, indent=2, allow_nan=False) + "\n")
    print("PASS", profile, document["started_ms"], document["ended_ms"], comparison, flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", choices=PROFILES)
    parser.add_argument("--out", type=Path, default=ROOT / "tmp/load")
    args = parser.parse_args()
    PORTS.update({8080: published_port("gateway", 8080), 9090: published_port("prometheus", 9090)})
    for var, port in (("PORT", 8080), ("PROM_PORT", 9090)):
        require(not os.environ.get(var) or os.environ[var] == str(PORTS[port]), f"wrong Compose port for {var}")
    args.out.mkdir(exist_ok=True, parents=True)
    status = request("/control/status")
    require(status["ready"] == [True, True] and not any(status[k] for k in ("burst", "slow", "trial")),
            "restore both replicas and stop other experiments first")
    print(subprocess.check_output(["k6", "version"], text=True).strip(), flush=True)
    try:
        for profile in ([args.profile] if args.profile else PROFILES):
            run(profile, args.out)
    finally:
        set_queue(status["queue"])
        reset()
        audit(0, 0)


if __name__ == "__main__":
    main()
