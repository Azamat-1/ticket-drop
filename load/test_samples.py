"""Check the handoff between setup, k6 and Prometheus without a live stack."""
import unittest
from unittest.mock import patch

import run


def result(timestamp, count):
    def row(name, value, **labels):
        return {"metric": {"__name__": name, **labels}, "values": [[timestamp, str(value)]]}

    return {"data": {"result": [
        row("up", 1), row("process_start_time_seconds", 100),
        row("ticketdrop_gateway_requests_total", count, code="200"),
        *[row("ticketdrop_gateway_duration_seconds_bucket", count, le=str(bound)) for bound in (*run.BOUNDS, "+Inf")],
    ]}}


class Sampling(unittest.TestCase):
    @patch("run.time.sleep")
    @patch("run.request")
    def test_reject_stale_and_partial_scrapes(self, request, sleep):
        request.side_effect = [
            {"seen": 195}, {"data": {"result": [200, "200.2"]}},
            result(200.1, 195), result(201, 193), result(203, 195),
        ]
        first = run.sample()
        self.assertEqual(first["scrape_ms"], 203000)
        self.assertEqual(first["codes"], {"200": 195})
        self.assertEqual(sleep.call_count, 3)

    def test_external_traffic_is_not_subtracted(self):
        first = {"scrape_ms": 203000, "codes": {"200": 195}, "buckets": {"+Inf": 195}}
        last = {"process_start": 100, "codes": {"200": 1197}, "buckets": {"+Inf": 1197}}
        with self.assertRaisesRegex(RuntimeError, "gateway 1002, k6 1000"):
            run.compare(first, last, {"http_reqs": {"count": 1000}})

    @patch("run.time.sleep")
    @patch("run.request")
    def test_reject_incomplete_gateway_histogram(self, request, sleep):
        incomplete = result(203, 195)
        del incomplete["data"]["result"][3]
        request.side_effect = [{"seen": 195}, {"data": {"result": [200, "200.2"]}}, incomplete]
        with self.assertRaisesRegex(RuntimeError, "incomplete gateway histogram"):
            run.sample()

    def test_reject_errors_substituted_for_success(self):
        initial = {"scrape_ms": 203000, "codes": {"200": 0}}
        final = {"process_start": 100, "codes": {"200": 0, "503": 100}}
        stats = {key: {"count": 0} for key in ("created", "taken", "rejected")}
        stats.update(ok={"count": 100}, http_reqs={"count": 100})
        with self.assertRaisesRegex(RuntimeError, "unexpected count for 200"):
            run.compare(initial, final, stats)


class Histogram(unittest.TestCase):
    def compare(self, before, after, count=100):
        baseline = before.get("+Inf", 0)
        initial = {"scrape_ms": 203000, "codes": {"200": baseline}, "buckets": before}
        final = {"process_start": 100, "codes": {"200": baseline + count}, "buckets": after}
        stats = {key: {"count": 0} for key in ("created", "taken", "rejected")}
        stats["http_reqs"] = {"count": count}
        stats["ok"] = {"count": count}
        return run.compare(initial, final, stats)

    def test_quantile_in_infinite_bucket_uses_highest_finite_bound(self):
        buckets = {"12": 94, "0.5": 40, "+Inf": 100, "2": 80}
        result = self.compare(dict.fromkeys(buckets, 0), buckets)
        self.assertEqual(result["p95_ms"], 12000)

    def test_finite_quantile_interpolates_between_adjacent_bounds(self):
        buckets = {"0.2": 90, "0.4": 100, "+Inf": 100}
        result = self.compare(dict.fromkeys(buckets, 0), buckets)
        self.assertEqual(result["p95_ms"], 300)

    def test_reject_missing_or_mismatched_buckets(self):
        for first, last in [
            ({}, {}),
            ({"+Inf": 0}, {"+Inf": 100}),
            ({"1": 0}, {"1": 100}),
            ({"1": 0, "+Inf": 0}, {"+Inf": 100}),
            ({"+Inf": 0}, {"1": 100, "+Inf": 100}),
        ]:
            with self.subTest(first=first, last=last), self.assertRaises(RuntimeError):
                self.compare(first, last)

    def test_reject_invalid_bounds_and_wrong_total(self):
        for label in ("-1", "NaN", "Inf", "not-a-bound"):
            with self.subTest(label=label), self.assertRaises(RuntimeError):
                self.compare({label: 0, "+Inf": 0}, {label: 50, "+Inf": 100})
        with self.assertRaisesRegex(RuntimeError, "histogram count"):
            self.compare({"1": 0, "+Inf": 0}, {"1": 80, "+Inf": 99})

    def test_reject_decreasing_counts_even_after_p95(self):
        for first, last in [
            ({"1": 0, "2": 0, "+Inf": 0}, {"1": 97, "2": 96, "+Inf": 100}),
            ({"1": 0, "2": 0, "+Inf": 0}, {"1": 97, "2": 101, "+Inf": 100}),
            ({"1": 0, "2": 5, "+Inf": 5}, {"1": 97, "2": 101, "+Inf": 105}),
            ({"1": 2, "2": 1, "+Inf": 5}, {"1": 98, "2": 100, "+Inf": 105}),
            ({"1": 5, "2": 5, "+Inf": 5}, {"1": 4, "2": 100, "+Inf": 105}),
        ]:
            with self.subTest(first=first, last=last), self.assertRaises(RuntimeError):
                self.compare(first, last)

    def test_reject_empty_interval(self):
        buckets = {"1": 0, "+Inf": 0}
        with self.assertRaises(RuntimeError):
            self.compare(buckets, buckets, count=0)


if __name__ == "__main__":
    unittest.main()
