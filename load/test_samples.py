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
        row("ticketdrop_gateway_duration_seconds_bucket", count, le="+Inf"),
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


if __name__ == "__main__":
    unittest.main()
