# -*- coding: utf-8 -*-
"""Unit tests for dashboard.py — rule thresholds (two clocks), severity
ladders + basis selection, value coercion from search-API shapes,
per-warehouse grouping, fetch + cache. Offline: lark readers are mocked.

Run:  python -m unittest discover webapp/tests -v
"""
import os
import sys
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import dashboard as db       # noqa: E402
import lark_client as lark   # noqa: E402

H = 3.6e6
NOW = 1_792_770_000_000       # fixed "now" (ms)


def rec(rid="r1", wh="BESTAR", hours_ago=None, plan="", appt_hours_ago=None, actual="1",
        age_h=None, awb="ZCSU1", batch="B-1", route="YVR2", est=4, boxes=120,
        anomaly=None, cref=None, note=None):
    f = {"仓库供应商": wh, "柜号/AWB": [{"text": awb, "type": "text"}],
         "客户批次号": [{"text": batch, "type": "text"}], "目的地路线": route,
         "预计板数": {"type": 2, "value": [est]} if est is not None else None,
         "箱数": boxes,
         "派送计划": {"type": 1, "value": [{"text": plan, "type": "text"}]},
         "实际板数": [{"text": actual, "type": "text"}] if actual else None,
         "库期状态-多伦多用": {"type": 1, "value": [{"text": "\n待出库：74小时", "type": "text"}]}}
    if hours_ago is not None:
        f["实际到仓时间"] = {"type": 5, "value": [int(NOW - hours_ago * H)]}
    if appt_hours_ago is not None:
        f["预约时间"] = {"type": 5, "value": [int(NOW - appt_hours_ago * H)]}
    if age_h is not None:
        f["库龄"] = {"type": 2, "value": [age_h]}
    if anomaly:
        f["库存异常"] = anomaly
    if cref:
        f["客户自单号"] = [{"text": cref, "type": "text"}]
    if note:
        f["内部备注"] = [{"text": n, "type": "text"} for n in note]
    return {"record_id": rid, "fields": {k: v for k, v in f.items() if v is not None}}


class TestRules(unittest.TestCase):
    def ev(self, **kw):
        return db.evaluate(rec(**kw), NOW)

    # ---- 安排计划: arrival clock, 3 days ----
    def test_no_plan_under_72h_is_quiet(self):
        self.assertIsNone(self.ev(hours_ago=71, age_h=10))

    def test_no_plan_over_72h_needs_plan(self):
        r = self.ev(hours_ago=73, age_h=10)
        self.assertEqual(r["alerts"], ["plan"])

    def test_plan_present_suppresses_plan_alert(self):
        self.assertIsNone(self.ev(hours_ago=100, age_h=10, plan="2026/10/18 09:00 ISA:1"))
        self.assertIsNone(self.ev(hours_ago=100, age_h=10, plan="10.21 客户通知改自提"))

    # ---- 库龄超期: post-unloading clock, 2 days ----
    def test_age_over_48h_without_plan(self):
        self.assertIsNone(self.ev(hours_ago=60, age_h=47))
        r = self.ev(hours_ago=60, age_h=49)
        self.assertEqual(r["alerts"], ["age"])
        self.assertEqual(r["basis"]["age_h"], 49.0)

    def test_age_ignored_before_unloading(self):
        # 实际板数 empty -> 库龄 has not started; whatever the formula shows is ignored
        r = self.ev(hours_ago=60, age_h=200, actual="")
        self.assertIsNone(r)

    def test_age_alert_respects_plan_switch(self):
        self.assertIsNone(self.ev(hours_ago=60, age_h=60, plan="x"))
        with mock.patch.object(db, "AGE_ALERT_NEEDS_NO_PLAN", False):
            r = self.ev(hours_ago=60, age_h=60, plan="x")
            self.assertEqual(r["alerts"], ["age"])

    def test_both_clocks_can_fire_together(self):
        r = self.ev(hours_ago=100, age_h=60)
        self.assertEqual(r["alerts"], ["plan", "age"])

    # ---- 回收POD ----
    def test_pod_after_48h_past_appointment(self):
        self.assertIsNone(self.ev(hours_ago=100, age_h=10, plan="x", appt_hours_ago=47))
        r = self.ev(hours_ago=100, age_h=10, plan="x", appt_hours_ago=49)
        self.assertEqual(r["alerts"], ["pod"])
        self.assertEqual(r["basis"]["since_appt_h"], 49.0)

    def test_future_appointment_is_quiet(self):
        self.assertIsNone(self.ev(hours_ago=100, age_h=10, plan="x", appt_hours_ago=-30))

    # ---- 检查拆空板数 ----
    def test_pallets_after_72h_without_actual(self):
        self.assertIsNone(self.ev(hours_ago=71, plan="x", actual=""))
        r = self.ev(hours_ago=73, plan="x", actual="")
        self.assertEqual(r["alerts"], ["pallets"])

    def test_text_actual_counts_as_filled(self):
        self.assertIsNone(self.ev(hours_ago=100, age_h=10, plan="x", actual="转运中"))

    def test_combined_alerts(self):
        r = self.ev(hours_ago=80, actual="")
        self.assertEqual(r["alerts"], ["plan", "pallets"])
        r = self.ev(hours_ago=200, plan="x", appt_hours_ago=60, actual="")
        self.assertEqual(r["alerts"], ["pod", "pallets"])

    def test_no_arrival_time(self):
        self.assertIsNone(self.ev(actual=""))                      # nothing to judge
        r = self.ev(age_h=50)                                      # 库龄 alone still works
        self.assertEqual(r["alerts"], ["age"])
        self.assertIsNone(r["basis"]["hours"])


class TestSeverity(unittest.TestCase):
    def test_age_ladder(self):
        self.assertEqual(db.severity(10, False, None)[0], 1)
        self.assertEqual(db.severity(48, False, None)[0], 2)
        self.assertEqual(db.severity(72, False, None)[0], 3)
        self.assertEqual(db.severity(170, False, None)[0], 7)
        self.assertEqual(db.severity(336, False, None)[0], 10)
        self.assertEqual(db.severity(9999, False, None)[0], 10)

    def test_wait_ladder_for_planned(self):
        self.assertEqual(db.severity(500, True, -5), (1, "wait"))      # appointment still ahead
        self.assertEqual(db.severity(500, True, 24), (2, "wait"))
        self.assertEqual(db.severity(500, True, 100), (5, "wait"))
        self.assertEqual(db.severity(500, True, 400), (10, "wait"))

    def test_no_plan_unloaded_uses_age_field(self):
        # operator's rule: no plan -> urgency from 库龄, not from arrival
        self.assertEqual(db.severity(300, False, None, age_h=50, unloaded=True), (2, "age_field"))
        self.assertEqual(db.severity(300, False, None, age_h=340, unloaded=True), (10, "age_field"))

    def test_no_plan_not_unloaded_uses_arrival(self):
        self.assertEqual(db.severity(100, False, None, age_h=5, unloaded=False), (4, "arrival"))

    def test_planned_without_appointment_falls_back(self):
        self.assertEqual(db.severity(72, True, None), (3, "arrival"))
        self.assertEqual(db.severity(72, True, None, age_h=100, unloaded=True), (4, "age_field"))

    def test_monotone(self):
        last = 0
        for h in range(0, 400, 7):
            s = db.severity(h, False, None)[0]
            self.assertGreaterEqual(s, last)
            self.assertTrue(1 <= s <= 10)
            last = s

    def test_row_severity_and_basis(self):
        r = db.evaluate(rec(hours_ago=200, age_h=74), NOW)            # no plan, unloaded
        self.assertEqual((r["severity"], r["basis"]["severity_from"]), (3, "age_field"))
        r = db.evaluate(rec(hours_ago=100, actual=""), NOW)           # not unloaded
        self.assertEqual((r["severity"], r["basis"]["severity_from"]), (4, "arrival"))
        r = db.evaluate(rec(hours_ago=400, age_h=300, plan="x", appt_hours_ago=49), NOW)
        self.assertEqual((r["severity"], r["basis"]["severity_from"]), (3, "wait"))


class TestCoercion(unittest.TestCase):
    def test_display_fields(self):
        r = db.evaluate(rec(hours_ago=80, est=5.0, boxes=91, anomaly=["扣货拦截", "多货-内部"],
                            cref="AST27", note=["NB改UPS\n", "客户改UPS已指令下单"]), NOW)
        f = r["fields"]
        self.assertEqual(f["预计板数"], "5")
        self.assertEqual(f["箱数"], "91")
        self.assertEqual(f["库存异常"], "扣货拦截、多货-内部")
        self.assertEqual(f["客户自单号"], "AST27")
        self.assertEqual(f["内部备注"], "NB改UPS\n客户改UPS已指令下单")
        self.assertEqual(f["柜号/AWB"], "ZCSU1")
        self.assertEqual(list(f), ["客户批次号", "柜号/AWB", "目的地路线", "预计板数", "箱数",
                                   "库存异常", "客户自单号", "内部备注"])

    def test_missing_fields_render_empty(self):
        r = db.evaluate(rec(hours_ago=80, est=None), NOW)
        self.assertEqual(r["fields"]["预计板数"], "")
        self.assertEqual(r["fields"]["库存异常"], "")
        self.assertEqual(r["basis"]["age_status"], "待出库：74小时")

    def test_ms_and_text_helpers(self):
        self.assertEqual(db._ms({"type": 5, "value": [123456]}), 123456)
        self.assertIsNone(db._ms(None))
        self.assertIsNone(db._ms({"type": 5, "value": []}))
        self.assertEqual(db._text(["a", "b"]), "a、b")
        self.assertEqual(db._text({"type": 1, "value": [{"text": "x"}]}), "x")


class TestSnapshot(unittest.TestCase):
    def test_grouping_sorting_counts(self):
        items = [rec("a", "CAL-5505", hours_ago=80, age_h=10),                    # plan, sev 1 (库龄 10)
                 rec("b", "CAL-5505", hours_ago=400, actual=""),                  # plan+pallets, sev 10 (arrival)
                 rec("c", "BESTAR", hours_ago=100, age_h=10, plan="x", appt_hours_ago=60),   # pod, sev 3
                 rec("d", "BESTAR", hours_ago=10, age_h=1),                       # quiet
                 rec("e", "WBLL", hours_ago=20, age_h=1)]                         # quiet warehouse
        snap = db.build_snapshot(items, NOW, {"view_name": "v"})
        names = [w["name"] for w in snap["warehouses"]]
        self.assertEqual(names, ["CAL-5505", "BESTAR"])                 # by max severity
        cal = snap["warehouses"][0]
        self.assertEqual([r["record_id"] for r in cal["rows"]], ["b", "a"])
        self.assertEqual(cal["counts"], {"urgent": 0, "plan": 2, "age": 0, "pod": 0, "pallets": 1})
        self.assertEqual(cal["records"], 2)
        self.assertEqual(cal["max_severity"], 10)
        s = snap["summary"]
        self.assertEqual(s["records"], 5)
        self.assertEqual(s["alert_rows"], 3)
        self.assertEqual(s["counts"], {"urgent": 0, "plan": 2, "age": 0, "pod": 1, "pallets": 1})
        self.assertEqual(s["quiet"], ["WBLL"])
        self.assertEqual(snap["rules"]["plan_after_h"], 72)
        self.assertEqual(snap["rules"]["age_after_h"], 48)
        self.assertEqual(snap["alerts"]["age"], "库龄超2天")
        self.assertEqual(snap["meta"]["view_name"], "v")

    def test_hold_rows_are_excluded(self):
        items = [rec("a", "BESTAR", hours_ago=400, actual="", anomaly=["扣货拦截"]),
                 rec("b", "BESTAR", hours_ago=400, actual="", anomaly=["多货-内部", "扣货拦截"]),
                 rec("c", "BESTAR", hours_ago=400, actual="", anomaly=["多货-内部"]),
                 rec("d", "WBLL", hours_ago=10, age_h=1, anomaly=["扣货拦截"])]
        snap = db.build_snapshot(items, NOW)
        self.assertEqual(snap["summary"]["records"], 1)
        self.assertEqual(snap["summary"]["excluded"], 3)
        self.assertEqual([r["record_id"] for w in snap["warehouses"] for r in w["rows"]], ["c"])
        self.assertEqual(snap["summary"]["quiet"], [])           # WBLL had only held rows
        self.assertTrue(db._excluded({"库存异常": "扣货拦截"}))
        self.assertFalse(db._excluded({}))

    def test_urgent_tags_force_level_10(self):
        for tag in ("解除扣货", "加急出库", "内循环-内部"):
            r = db.evaluate(rec(hours_ago=80, age_h=1, anomaly=["多货-内部", tag]), NOW)
            self.assertEqual((r["severity"], r["basis"]["severity_from"]), (10, "tag"))
            self.assertEqual(r["basis"]["urgent_tags"], [tag])
            self.assertEqual(r["alerts"], ["urgent", "plan"])
        r = db.evaluate(rec(hours_ago=80, age_h=1, anomaly=["尾板内循环-内部"]), NOW)
        self.assertEqual(r["severity"], 1)                       # exact tag names only
        # tagged rows appear even when no other rule fires
        r = db.evaluate(rec(hours_ago=10, age_h=1, anomaly=["加急出库"]), NOW)
        self.assertEqual((r["alerts"], r["severity"]), (["urgent"], 10))
        r = db.evaluate(rec(anomaly=["内循环-内部"]), NOW)       # even with no times at all
        self.assertEqual(r["alerts"], ["urgent"])

    def test_urgent_settled_by_future_plan(self):
        fut = dict(hours_ago=10, age_h=1, plan="2026/12/01 09:00 ISA:1", appt_hours_ago=-30)
        for tag in ("解除扣货", "内循环-内部", "加急出库"):
            self.assertIsNone(db.evaluate(rec(anomaly=[tag], **fut), NOW))
        self.assertIsNone(db.evaluate(rec(anomaly=["加急出库", "解除扣货"], **fut), NOW))
        # plan already past, or no plan at all -> still urgent
        r = db.evaluate(rec(hours_ago=10, age_h=1, plan="x", appt_hours_ago=5, anomaly=["解除扣货"]), NOW)
        self.assertEqual((r["alerts"], r["severity"]), (["urgent"], 10))
        r = db.evaluate(rec(hours_ago=10, age_h=1, anomaly=["内循环-内部"]), NOW)
        self.assertEqual(r["alerts"], ["urgent"])
        # settled tag does not hide other alerts, and no longer forces level 10
        r = db.evaluate(rec(hours_ago=100, actual="", plan="x", appt_hours_ago=-30, anomaly=["解除扣货"]), NOW)
        self.assertEqual((r["alerts"], r["severity"]), (["pallets"], 1))

    def test_empty_view(self):
        snap = db.build_snapshot([], NOW)
        self.assertEqual(snap["warehouses"], [])
        self.assertEqual(snap["summary"]["max_severity"], 0)


class TestFetchAndCache(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.pages = [{"items": [rec("a", hours_ago=80, age_h=60)], "has_more": True, "page_token": "p2"},
                      {"items": [rec("b", hours_ago=10, age_h=1)], "has_more": False}]

        def api(method, path, payload=None, query=None):
            self.calls.append((path, payload, query))
            return self.pages[len(self.calls) - 1]
        self.patches = [
            mock.patch.object(lark, "_api", api),
            mock.patch.object(lark, "table_id", lambda label: "t31"),
            mock.patch.object(lark, "list_views", lambda t: [{"view_id": "vewX", "view_name": "加西在仓无备注附件"}]),
            mock.patch.object(lark, "config_values", lambda: {"base_token": "b", "dashboard": {}}),
        ]
        for p in self.patches:
            p.start()
        db._state.update(snapshot=None, error=None, fetched_at=0.0, refreshing=False, next_at=0.0)

    def tearDown(self):
        for p in self.patches:
            p.stop()
        db._state.update(snapshot=None, error=None, fetched_at=0.0)

    def test_fetch_uses_view_and_paginates(self):
        items, meta = db.fetch_items()
        self.assertEqual([i["record_id"] for i in items], ["a", "b"])
        self.assertEqual(meta["view_id"], "vewX")
        self.assertEqual(self.calls[0][1]["view_id"], "vewX")
        self.assertNotIn("filter", self.calls[0][1])          # view filter must apply
        self.assertEqual(self.calls[0][2]["page_size"], 500)
        self.assertEqual(self.calls[1][2]["page_token"], "p2")
        self.assertIn("实际到仓时间", self.calls[0][1]["field_names"])
        self.assertIn("库龄", self.calls[0][1]["field_names"])

    def test_missing_view_is_a_clear_error(self):
        with mock.patch.object(lark, "list_views", lambda t: []):
            with self.assertRaises(lark.LarkError) as cm:
                db.fetch_items()
        self.assertIn("找不到视图", str(cm.exception))

    def test_refresh_caches_and_keeps_last_good_on_error(self):
        # fixtures are dated relative to NOW; pin the clock so the test does not age
        with mock.patch.object(db.time, "time", lambda: NOW / 1000):
            out = db.refresh(force=True)
        self.assertIsNone(out["error"])
        self.assertEqual(out["snapshot"]["summary"]["records"], 2)
        self.assertEqual(out["snapshot"]["summary"]["alert_rows"], 1)
        self.assertEqual(out["snapshot"]["warehouses"][0]["rows"][0]["alerts"], ["plan", "age"])
        self.assertGreater(out["fetched_at"], 0)
        self.assertGreater(out["next_at"], NOW / 1000)            # pinned clock
        self.assertIs(db.get()["snapshot"], out["snapshot"])      # no I/O on get()

        def boom(*a, **k):
            raise lark.LarkError("net", code="net")
        with mock.patch.object(lark, "_api", boom):
            out2 = db.refresh(force=True)
        self.assertEqual(out2["snapshot"]["summary"]["records"], 2)   # last good kept
        self.assertIn("net", out2["error"])

    def test_refresh_is_single_flight_window(self):
        db.refresh(force=True)
        n = len(self.calls)
        db.refresh(force=False)                                   # fresh -> no fetch
        self.assertEqual(len(self.calls), n)


if __name__ == "__main__":
    unittest.main()
