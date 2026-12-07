#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""server.py 的标准库 unittest：规则引擎 + 推荐状态机 + HTTP 冒烟。

运行：python3 tests/test_server.py
"""
import json
import os
import sys
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import server  # noqa: E402


def cfg_groups(groups):
    """用出厂 12 键 + 指定点组构造配置 payload。"""
    return {"dots": [dict(d) for d in server.DEFAULT_DOTS], "groups": groups}


def events(*seq):
    """seq 形如 ('down','KeyF') / ('up','KeyF')，生成带递增时间戳的事件流。"""
    out = []
    t = 0
    for kind, code in seq:
        t += 20
        out.append({"t": t, "type": kind, "code": code})
    return out


def round_payload(gi, bits, evs, blurred=False):
    return {"groupIndex": gi, "bits": bits, "events": evs, "blurred": blurred}


class ValidationTests(unittest.TestCase):
    def test_default_config_valid(self):
        cfg = server.validate_config(cfg_groups([[0], [0, 1]]))
        self.assertEqual(len(cfg["dots"]), 6)
        self.assertEqual(cfg["groups"], [[0], [0, 1]])

    def test_duplicate_key_rejected(self):
        payload = cfg_groups([[0]])
        payload["dots"][1]["primary"] = "f"  # 与点1原键 f 重复
        with self.assertRaisesRegex(ValueError, "互不相同"):
            server.validate_config(payload)

    def test_same_dot_primary_backup_distinct(self):
        payload = cfg_groups([[0]])
        payload["dots"][0]["backup"] = "F"  # 规范后与原键相同
        with self.assertRaises(ValueError):
            server.validate_config(payload)

    def test_non_letter_rejected(self):
        payload = cfg_groups([[0]])
        payload["dots"][0]["primary"] = "1"
        with self.assertRaisesRegex(ValueError, "单个字母"):
            server.validate_config(payload)
        payload2 = cfg_groups([[0]])
        payload2["dots"][0]["primary"] = "space"
        with self.assertRaises(ValueError):
            server.validate_config(payload2)

    def test_empty_and_bad_groups(self):
        with self.assertRaises(ValueError):
            server.validate_config(cfg_groups([]))
        with self.assertRaisesRegex(ValueError, "非法点位"):
            server.validate_config(cfg_groups([[0, 6]]))
        with self.assertRaisesRegex(ValueError, "重复"):
            server.validate_config(cfg_groups([[0, 1], [1, 0]]))


class EvaluationTests(unittest.TestCase):
    def test_single_key_press_passes(self):
        verdict, reasons, detail = server.evaluate_round(
            events(("down", "KeyF"), ("up", "KeyF")), ["KeyF"], False)
        self.assertEqual(verdict, "pass")
        self.assertEqual(reasons, [])
        self.assertTrue(detail["chordEver"])

    def test_missing_chord_when_one_of_two_never_down(self):
        # 目标 F+D，只按了 F -> 漏键失败
        verdict, reasons, detail = server.evaluate_round(
            events(("down", "KeyF"), ("up", "KeyF")),
            ["KeyF", "KeyD"], False)
        self.assertEqual(verdict, "fail")
        self.assertIn("missing-chord", reasons)
        self.assertFalse(detail["chordEver"])

    def test_chord_order_independent_and_latched(self):
        # 先按 D 再按 F，全部同按时刻出现过即可
        verdict, _, detail = server.evaluate_round(
            events(("down", "KeyD"), ("down", "KeyF"),
                   ("up", "KeyD"), ("up", "KeyF")),
            ["KeyF", "KeyD"], False)
        self.assertEqual(verdict, "pass")
        self.assertEqual(detail["maxSimultaneous"], 2)

    def test_extra_key_fails_even_if_chord_complete(self):
        verdict, reasons, detail = server.evaluate_round(
            events(("down", "KeyF"), ("down", "KeyD"), ("down", "KeyJ"),
                   ("up", "KeyJ"), ("up", "KeyF"), ("up", "KeyD")),
            ["KeyF", "KeyD"], False)
        self.assertEqual(verdict, "fail")
        self.assertIn("extra-keys", reasons)
        self.assertIn("KeyJ", detail["extraCodes"])
        self.assertTrue(detail["chordEver"])

    def test_modifier_counts_as_extra(self):
        verdict, reasons, _ = server.evaluate_round(
            events(("down", "KeyF"), ("down", "ShiftLeft"),
                   ("up", "ShiftLeft"), ("up", "KeyF")),
            ["KeyF"], False)
        self.assertEqual(verdict, "fail")
        self.assertIn("extra-keys", reasons)

    def test_blur_voids_regardless_of_events(self):
        verdict, reasons, _ = server.evaluate_round(
            events(("down", "KeyF")), ["KeyF"], True)
        self.assertEqual(verdict, "void")
        self.assertIn("blur", reasons)

    def test_repeated_down_is_idempotent(self):
        # 自动重复不会污染同按集合
        evs = [
            {"t": 1, "type": "down", "code": "KeyF"},
            {"t": 2, "type": "down", "code": "KeyF"},
            {"t": 3, "type": "down", "code": "KeyD"},
        ]
        verdict, _, detail = server.evaluate_round(evs, ["KeyF", "KeyD"], False)
        self.assertEqual(verdict, "pass")
        self.assertEqual(detail["downCount"], 2)


class RecommendationArcTests(unittest.TestCase):
    """完整复现验收脚本的弧线：漏键失败 -> 失焦作废 -> 换键1通过推荐
    -> 复测失败撤回 -> 继续排除 -> 全部无解。"""

    def setUp(self):
        self.state = server.AppState()
        self.state.replace_config(cfg_groups([[0, 1]]))  # 只用点组 12

    def snap(self):
        return self.state.snapshot()["analysis"]

    def test_full_arc(self):
        a = self.snap()
        self.assertEqual(a["status"], "insufficient")
        self.assertIsNotNone(a["next"])
        # 首轮引导：摆法 #0（全原键），点组 12 -> F D
        self.assertEqual(a["next"]["bits"], 0)
        self.assertEqual(a["next"]["keys"], ["f", "d"])

        # 1) 漏键：只按 F -> {f,d} 失败，排除所有 b0=0,b1=0 的 16 个摆法
        trial = self.state.add_trial(round_payload(
            0, 0, events(("down", "KeyF"), ("up", "KeyF"))))
        self.assertEqual(trial["verdict"], "fail")
        a = self.snap()
        self.assertEqual(a["status"], "insufficient")
        # 最小存活摆法变为 #1（点1 换备用 R），目标 R D
        self.assertEqual(a["next"]["bits"], 1)
        self.assertEqual(a["next"]["keys"], ["r", "d"])

        # 2) 失焦：即使键都按下也作废，不写证据，引导目标不变
        void_trial = self.state.add_trial(round_payload(
            0, 1, events(("down", "KeyR"), ("down", "KeyD")), blurred=True))
        self.assertEqual(void_trial["verdict"], "void")
        self.assertNotIn("dr", self.state.evidence)
        a = self.snap()
        self.assertEqual(a["next"]["bits"], 1)
        self.assertEqual(a["next"]["keys"], ["r", "d"])

        # 3) 正式并击 R+D 通过 -> 摆法 #1 全组通过；唯一更少换键的 #0 已失败
        ok = self.state.add_trial(round_payload(
            0, 1, events(("down", "KeyR"), ("down", "KeyD"),
                          ("up", "KeyR"), ("up", "KeyD"))))
        self.assertEqual(ok["verdict"], "pass")
        a = self.snap()
        self.assertEqual(a["status"], "recommended")
        self.assertIsNotNone(a["recommendation"])
        self.assertEqual(a["recommendation"]["id"], 1)
        self.assertEqual(a["recommendation"]["swaps"], 1)
        self.assertEqual(a["recommendation"]["keys"][0], "r")
        self.assertEqual(a["next"], None)
        # 同一实体键集的最近有效记录是 pass
        self.assertEqual(self.state.evidence["dr"]["verdict"], "pass")

        # 4) 复测同一组 R D 但漏按 D -> 最近有效记录变 fail -> 推荐撤回
        retest = self.state.add_trial(round_payload(
            0, 1, events(("down", "KeyR"), ("up", "KeyR"))))
        self.assertEqual(retest["verdict"], "fail")
        self.assertEqual(self.state.evidence["dr"]["id"], retest["id"])
        a = self.snap()
        self.assertEqual(a["status"], "insufficient")
        self.assertIsNone(a["recommendation"])
        # #1 被排除后，最小存活为 #2（点2 换备用 E）-> F E
        self.assertEqual(a["next"]["bits"], 2)
        self.assertEqual(a["next"]["keys"], ["f", "e"])

        # 5) 再排除 {f,e}（bits=2）
        self.state.add_trial(round_payload(
            0, 2, events(("down", "KeyF"), ("up", "KeyF"))))
        a = self.snap()
        self.assertEqual(a["next"]["bits"], 3)
        self.assertEqual(a["next"]["keys"], ["r", "e"])

        # 6) 排除 {r,e}（bits=3）-> 低两位四种组合全覆盖 -> 64 摆法全排除
        self.state.add_trial(round_payload(
            0, 3, events(("down", "KeyR"), ("up", "KeyR"))))
        a = self.snap()
        self.assertEqual(a["status"], "no-solution")
        self.assertIsNone(a["next"])
        self.assertEqual(a["counts"]["excluded"], 64)

    def test_shared_physical_keys_across_layouts(self):
        # 点组只有 [0]：bits 中仅第 0 位影响键集；
        # bits=0/2/4...（b0=0）对单点组都是 F，同一组实体键的结果应被
        # 全部 32 个这样的摆法共用。这里用“F 之外多按 J”制造失败轮。
        self.state.replace_config(cfg_groups([[0]]))
        self.state.add_trial(round_payload(
            0, 0, events(("down", "KeyF"), ("down", "KeyJ"),
                          ("up", "KeyJ"), ("up", "KeyF"))))
        a = self.snap()
        self.assertEqual(self.state.evidence["f"]["verdict"], "fail")
        f_only = [l for l in a["layouts"] if l["groups"][0]["keySet"] == "f"]
        self.assertEqual(len(f_only), 32)  # 其余 5 个点的摆法差异不影响该键集
        self.assertTrue(all(l["state"] == "excluded" for l in f_only))
        # 引导转到 b0=1 的键 R（最小存活摆法 #1）
        self.assertEqual(a["next"]["bits"], 1)
        self.assertEqual(a["next"]["keys"], ["r"])


class HttpSmokeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.state = server.AppState()
        handler = server.build_handler(cls.state)
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        cls.port = cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.thread.join(timeout=5)

    def get(self, path):
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}{path}", timeout=5) as r:
            return r.status, r.read().decode("utf-8")

    def request_json(self, method, path, obj):
        data = json.dumps(obj).encode("utf-8")
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}", data=data, method=method,
            headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                return r.status, json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:  # noqa: F821
            return e.code, json.loads(e.read().decode("utf-8"))

    def test_health_and_static(self):
        status, body = self.get("/api/health")
        self.assertEqual(status, 200)
        self.assertIn('"ok": true', body)
        status, html = self.get("/")
        self.assertEqual(status, 200)
        self.assertIn("盲文并击键盘确认", html)
        status, js = self.get("/app.js")
        self.assertEqual(status, 200)
        self.assertIn("addEventListener", js)
        status, css = self.get("/styles.css")
        self.assertEqual(status, 200)
        self.assertIn("keycap", css)

    def test_config_validation_endpoint(self):
        bad = cfg_groups([[0]])
        bad["dots"][0]["primary"] = "9"
        status, body = self.request_json("PUT", "/api/config", bad)
        self.assertEqual(status, 400)
        self.assertIn("字母", body["error"])

    def test_trial_endpoint_and_state(self):
        # 恢复一个干净的两点组配置
        status, snap = self.request_json("PUT", "/api/config", cfg_groups([[0, 1]]))
        self.assertEqual(status, 200)
        self.assertEqual(snap["analysis"]["status"], "insufficient")

        payload = round_payload(0, 0, events(("down", "KeyF"), ("down", "KeyD"),
                                               ("up", "KeyF"), ("up", "KeyD")))
        status, snap = self.request_json("POST", "/api/trials", payload)
        self.assertEqual(status, 201)
        self.assertEqual(snap["trial"]["verdict"], "pass")
        self.assertEqual(snap["analysis"]["recommendation"]["id"], 0)

        # 非法目标 -> 400
        status, body = self.request_json("POST", "/api/trials",
                                         round_payload(0, 99, []))
        self.assertEqual(status, 400)


if __name__ == "__main__":
    unittest.main(verbosity=2)
