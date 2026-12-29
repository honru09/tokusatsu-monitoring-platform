import importlib.util
from pathlib import Path
import unittest


def load_tokuprice_module():
    path = Path(__file__).resolve().parent / "tokuprice-export.py"
    spec = importlib.util.spec_from_file_location("tokuprice_export", path)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    return module


class TokupriceExportK11AuditTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = load_tokuprice_module()

    def test_push_is_disabled_by_default_and_under_audit_flags(self):
        self.assertFalse(self.mod.is_push_allowed([], {}))
        self.assertFalse(
            self.mod.is_push_allowed(
                [],
                {"TOKUPRICE_EXPORT_ALLOW_PUSH": "true", "AI_PUBLISH_DISABLED": "true"},
            )
        )
        self.assertFalse(
            self.mod.is_push_allowed(
                ["--no-push"],
                {"TOKUPRICE_EXPORT_ALLOW_PUSH": "true", "AI_PUBLISH_DISABLED": "false"},
            )
        )
        self.assertFalse(
            self.mod.is_push_allowed(
                ["--audit-only"],
                {"TOKUPRICE_EXPORT_ALLOW_PUSH": "true", "AI_PUBLISH_DISABLED": "false"},
            )
        )
        self.assertTrue(
            self.mod.is_push_allowed(
                [],
                {"TOKUPRICE_EXPORT_ALLOW_PUSH": "true", "AI_PUBLISH_DISABLED": "false"},
            )
        )

    def test_e1_to_e4_classification_and_30d_90d_bias(self):
        day = 86400
        now_ts = 1_800_000_000.0
        records = [
            # Discovered 45d before now, won 5d ago -> missed by OLD 30d, rescued by NEW 30d
            {
                "id": "late-sold",
                "source_key": "yahoo_auctions",
                "status": "sold",
                "price": 12000,
                "shipping_fee": 0,
                "price_total_est": 12000,
                "bid_count": 7,
                "status_signal": "yahoo_auction_won",
                "detected_ts": now_ts - 45 * day,
                "event_ts": now_ts - 5 * day,
            },
            # Jimoty 0-yen free local pickup -> E4 dropped in NEW
            {
                "id": "jimoty-free",
                "source_key": "jimoty",
                "status": "sold",
                "price": 0,
                "shipping_status": "local_pickup",
                "price_total_est": 0,
                "detected_ts": now_ts - 6 * day,
            },
            # Scrape failure -> E4 dropped
            {
                "id": "scrape-fail",
                "source_key": "mercari",
                "status": "sold",
                "price": 4000,
                "price_total_est": 4000,
                "scrape_failed": True,
                "http_status": 429,
                "detected_ts": now_ts - 7 * day,
            },
            # Interval straddling 30d boundary -> boundary uncertain in 30d
            {
                "id": "interval-straddle",
                "source_key": "mercari",
                "status": "sold",
                "price": 11000,
                "shipping_fee": 0,
                "price_total_est": 11000,
                "detected_ts": now_ts - 40 * day,
                "last_active_ts": now_ts - 35 * day,
                "first_sold_ts": now_ts - 22 * day,
            },
            # Recent E2 inside 30d
            {
                "id": "recent-e2",
                "source_key": "rakuma",
                "status": "sold",
                "price": 10000,
                "shipping_fee": 0,
                "price_total_est": 10000,
                "detected_ts": now_ts - 10 * day,
                "last_active_ts": now_ts - 5 * day,
                "first_sold_ts": now_ts - 3 * day,
            },
        ]

        bias30 = self.mod.compare_old_vs_new_window_bias(records, now_ts, 30)
        self.assertEqual(bias30["oldCount"], 3)
        self.assertEqual(bias30["oldMedianJpy"], 4000)
        self.assertEqual(bias30["newE1Count"], 1)
        self.assertEqual(bias30["rescuedLateSoldCount"], 1)
        self.assertEqual(bias30["droppedE4Count"], 2)
        self.assertEqual(bias30["e2BoundaryUncertainCount"], 1)
        self.assertEqual(bias30["newE1MedianJpy"], 12000)
        self.assertEqual(bias30["medianBiasJpy"], -8000)

        bias90 = self.mod.compare_old_vs_new_window_bias(records, now_ts, 90)
        self.assertEqual(bias90["newE2Count"], 2)
        self.assertEqual(bias90["e2BoundaryUncertainCount"], 0)


if __name__ == "__main__":
    unittest.main()
