#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""盲文并击键盘确认工具 —— Python 标准库网页服务。

职责：
  1. 提供 web/ 下的单页网页（HTML/CSS/JS，无第三方依赖）；
  2. 保存老师填写的六点原键/备用键与本课点组配置；
  3. 接收浏览器采集的一轮按键事件，按规则判定 通过/未通过/失焦作废；
  4. 以“实体键集合”为键保存最近一次有效试按，供不同摆法共用；
  5. 枚举 2^6=64 种摆法，按题目规则计算推荐与“下一组要试的键”。

运行：
  python3 server.py            # 默认 0.0.0.0:8000
  HOST=127.0.0.1 PORT=8011 python3 server.py
"""

from __future__ import annotations

import json
import re
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
WEB_DIR = BASE_DIR / "web"

DOT_COUNT = 6
LETTER_RE = re.compile(r"^[a-z]$")
MAX_GROUPS = 32
MAX_TRIALS_KEEP = 500

# 出厂预填：原键为常见盲文六键位 f d s / j k l，备用键取相邻字母，
# 12 个键互不相同。老师可在网页上任意修改。
DEFAULT_DOTS = [
    {"primary": "f", "backup": "r"},  # 点 1（左手食指）
    {"primary": "d", "backup": "e"},  # 点 2（左手中指）
    {"primary": "s", "backup": "w"},  # 点 3（左手无名指）
    {"primary": "j", "backup": "u"},  # 点 4（右手食指）
    {"primary": "k", "backup": "i"},  # 点 5（右手中指）
    {"primary": "l", "backup": "o"},  # 点 6（右手无名指）
]
DEFAULT_GROUPS = [[0], [0, 1], [0, 1, 2]]  # 本课示例点组：1 / 12 / 123


# ---------------------------------------------------------------------------
# 纯逻辑：配置校验、轮次判定、摆法分析（不依赖网络，便于测试）
# ---------------------------------------------------------------------------

def normalize_letter(value) -> str:
    """把输入规范成单个小写字母；非法则抛 ValueError。"""
    if not isinstance(value, str):
        raise ValueError("键位必须是字母")
    ch = value.strip().lower()
    if not LETTER_RE.match(ch):
        raise ValueError(f"“{value}”不是单个字母键（a-z）")
    return ch


def validate_config(payload) -> dict:
    """校验并规范化配置。返回干净的 config；任何问题抛 ValueError(中文信息)。"""
    if not isinstance(payload, dict):
        raise ValueError("配置内容格式不正确")

    raw_dots = payload.get("dots")
    if not isinstance(raw_dots, list) or len(raw_dots) != DOT_COUNT:
        raise ValueError("必须为六个点各填写原键和备用键（共 6 行）")

    dots = []
    seen = {}
    for i, row in enumerate(raw_dots):
        if not isinstance(row, dict):
            raise ValueError(f"第 {i + 1} 个点的键位格式不正确")
        primary = normalize_letter(row.get("primary", ""))
        backup = normalize_letter(row.get("backup", ""))
        for slot, key in (("primary", primary), ("backup", backup)):
            if key in seen:
                raise ValueError(
                    f"12 个键必须互不相同：字母 {key.upper()} 同时被"
                    f"第 {seen[key][0] + 1} 点{seen[key][1]}与第 {i + 1} 点"
                    f"{'原键' if slot == 'primary' else '备用键'}占用"
                )
            seen[key] = (i, "原键" if slot == "primary" else "备用键")
        dots.append({"primary": primary, "backup": backup})

    raw_groups = payload.get("groups")
    if not isinstance(raw_groups, list) or not raw_groups:
        raise ValueError("请至少填写一个本课会用到的点组")
    if len(raw_groups) > MAX_GROUPS:
        raise ValueError(f"点组最多 {MAX_GROUPS} 个")

    groups = []
    group_sets = set()
    for gi, g in enumerate(raw_groups):
        if not isinstance(g, list) or not g:
            raise ValueError(f"第 {gi + 1} 个点组为空：每个点组至少包含一个点")
        dots_in_group = []
        for d in g:
            if isinstance(d, bool) or not isinstance(d, int) or not (0 <= d < DOT_COUNT):
                raise ValueError(f"第 {gi + 1} 个点组包含非法点位：{d!r}")
            if d not in dots_in_group:
                dots_in_group.append(d)
        dots_in_group.sort()
        sig = tuple(dots_in_group)
        if sig in group_sets:
            raise ValueError(f"点组 {group_label(dots_in_group)} 重复填写")
        group_sets.add(sig)
        groups.append(dots_in_group)

    return {"dots": dots, "groups": groups}


def group_label(dots) -> str:
    """点位列表 -> 紧凑标签，如 [0, 1] -> '12'（点号从 1 开始）。"""
    return "".join(str(d + 1) for d in sorted(dots))


def key_set_key(letters) -> str:
    """一组实体键的规范标识：字母排序后拼接，如 ['d','f'] -> 'df'。"""
    return "".join(sorted(letters))


def code_for_letter(letter: str) -> str:
    """配置字母 -> 浏览器 KeyboardEvent.code（物理键位）。"""
    return "Key" + letter.upper()


def evaluate_round(events, expected_codes, blurred: bool):
    """根据浏览器采集的事件流判定一轮结果。

    返回 (verdict, reasons, detail)：
      verdict: 'pass' | 'fail' | 'void'
      reasons: ['missing-chord' / 'extra-keys' / 'blur']
      detail : {chordEver, extraCodes, maxSimultaneous, eventCount}

    规则（题目）：
      - 失焦 -> 作废（void），不进入证据；
      - 否则指定键曾全部同时按住 -> chordEver；
      - 整轮没有收到任何多余键（任何不在指定集合内的 keydown）；
      - 两者同时满足才 pass。
    """
    expected = set(expected_codes)
    detail = {
        "chordEver": False,
        "extraCodes": [],
        "extraLetters": [],
        "maxSimultaneous": 0,
        "eventCount": 0,
        "downCount": 0,
    }

    if blurred:
        return "void", ["blur"], detail

    if not isinstance(events, list):
        events = []

    down = set()
    extra_seen = []
    extra_set = set()

    for ev in events:
        if not isinstance(ev, dict):
            continue
        etype = ev.get("type")
        code = ev.get("code")
        if not isinstance(code, str) or not code:
            continue
        detail["eventCount"] += 1
        if etype == "down":
            if code in down:
                continue  # 重复事件/自动重复，状态幂等
            down.add(code)
            detail["downCount"] += 1
            detail["maxSimultaneous"] = max(detail["maxSimultaneous"], len(down))
            if code not in expected and code not in extra_set:
                extra_set.add(code)
                extra_seen.append(code)
            if expected and expected.issubset(down):
                detail["chordEver"] = True
        elif etype == "up":
            down.discard(code)

    detail["extraCodes"] = extra_seen
    detail["extraLetters"] = [code_letter(c) or c for c in extra_seen]

    reasons = []
    if not detail["chordEver"]:
        reasons.append("missing-chord")
    if extra_seen:
        reasons.append("extra-keys")
    verdict = "pass" if not reasons else "fail"
    return verdict, reasons, detail


def code_letter(code: str):
    """把 KeyF 这类 code 还原成小写字母；非字母键返回 None。"""
    if re.fullmatch(r"Key[A-Z]", code or ""):
        return code[-1].lower()
    return None


def iter_layouts(config: dict):
    """枚举全部 64 种摆法。bits 第 i 位为 1 表示第 i 点用备用键。"""
    dots = config["dots"]
    groups = config["groups"]
    for bits in range(1 << DOT_COUNT):
        keys = [
            dots[i]["backup"] if (bits >> i) & 1 else dots[i]["primary"]
            for i in range(DOT_COUNT)
        ]
        gviews = []
        for gi, g in enumerate(groups):
            gkeys = [keys[i] for i in g]
            gviews.append(
                {
                    "index": gi,
                    "dots": list(g),
                    "label": group_label(g),
                    "keys": gkeys,
                    "keySet": key_set_key(gkeys),
                }
            )
        yield {
            "id": bits,
            "bits": bits,
            "swaps": bits.bit_count(),
            "keys": keys,
            "usingBackup": [bool((bits >> i) & 1) for i in range(DOT_COUNT)],
            "groups": gviews,
        }


def analyze(config: dict, evidence: dict) -> dict:
    """根据配置与证据（keySet -> 最近一次有效试按记录）计算推荐与引导目标。

    推荐规则（题目原文）：
      一套摆法所需的键组全通过（state == passing），
      且换键更少的摆法各有至少一组试按失败（每个低换键数摆法 state==excluded），
      才给出推荐。
    证据不足时给出下一组要试的键；全部摆法被排除时报无解。
    """
    layouts = []
    for layout in iter_layouts(config):
        state = "passing"
        for gv in layout["groups"]:
            trial = evidence.get(gv["keySet"])
            if trial is None:
                gv["evidence"] = None
                gv["trialId"] = None
                gv["trialTs"] = None
                if state == "passing":
                    state = "unknown"
            else:
                gv["evidence"] = trial["verdict"]  # 'pass' / 'fail'
                gv["trialId"] = trial["id"]
                gv["trialTs"] = trial.get("ts")
                if trial["verdict"] == "fail":
                    state = "excluded"
        layout["state"] = state
        layouts.append(layout)

    def sort_key(l):
        return (l["swaps"], l["bits"])

    ordered = sorted(layouts, key=sort_key)

    recommendable = []
    for layout in ordered:
        if layout["state"] != "passing":
            continue
        lower = [m for m in layouts if m["swaps"] < layout["swaps"]]
        if all(m["state"] == "excluded" for m in lower):
            recommendable.append(layout)

    recommendation = recommendable[0] if recommendable else None

    counts = {
        "layouts": len(layouts),
        "passing": sum(1 for l in layouts if l["state"] == "passing"),
        "excluded": sum(1 for l in layouts if l["state"] == "excluded"),
        "unknown": sum(1 for l in layouts if l["state"] == "unknown"),
        "recommendable": len(recommendable),
        "evidenceKeySets": len(evidence),
    }

    next_target = None
    status = "insufficient"

    if recommendation is not None:
        status = "recommended"
    else:
        alive = [l for l in layouts if l["state"] != "excluded"]
        if not alive:
            status = "no-solution"
        else:
            candidate = min(alive, key=sort_key)
            for gv in candidate["groups"]:
                if gv["evidence"] is None:
                    next_target = {
                        "groupIndex": gv["index"],
                        "dots": gv["dots"],
                        "label": gv["label"],
                        "bits": candidate["bits"],
                        "layoutId": candidate["id"],
                        "swaps": candidate["swaps"],
                        "keys": gv["keys"],
                        "keySet": gv["keySet"],
                    }
                    break
            # 理论上不会出现 alive 但找不到未测组（全 pass 即 passing 且应可推荐）
            if next_target is None and candidate["state"] == "passing":
                status = "recommended"
                recommendation = min(
                    (l for l in ordered if l["state"] == "passing"
                     and all(m["state"] == "excluded"
                              for m in layouts if m["swaps"] < l["swaps"])),
                    key=sort_key,
                    default=None,
                )

    groups_meta = [
        {"index": i, "dots": list(g), "label": group_label(g)}
        for i, g in enumerate(config["groups"])
    ]

    return {
        "status": status,
        "recommendation": recommendation,
        "recommendable": recommendable,
        "next": next_target,
        "counts": counts,
        "layouts": layouts,
        "groups": groups_meta,
    }


# ---------------------------------------------------------------------------
# 服务端状态
# ---------------------------------------------------------------------------

class AppState:
    def __init__(self):
        self.lock = threading.RLock()
        self.config = validate_config(
            {"dots": DEFAULT_DOTS, "groups": DEFAULT_GROUPS}
        )
        self.trials = []          # 全部轮次记录（含作废），新的在后
        self.evidence = {}         # keySet -> 最近一次有效（非 void）试按
        self.next_id = 1

    def replace_config(self, payload) -> dict:
        config = validate_config(payload)
        with self.lock:
            # 键位/点组一旦改变，旧证据对应的实体键集合已无意义，整体清空。
            self.config = config
            self.trials = []
            self.evidence = {}
            self.next_id = 1
            return config

    def clear_evidence(self):
        with self.lock:
            self.trials = []
            self.evidence = {}
            self.next_id = 1

    def add_trial(self, payload) -> dict:
        if not isinstance(payload, dict):
            raise ValueError("试按数据格式不正确")
        try:
            gi = int(payload.get("groupIndex"))
            bits = int(payload.get("bits"))
        except (TypeError, ValueError):
            raise ValueError("缺少本轮目标（点组/摆法）")

        with self.lock:
            config = self.config
            if not (0 <= gi < len(config["groups"])):
                raise ValueError("点组编号不存在，请刷新页面后重试")
            if not (0 <= bits < (1 << DOT_COUNT)):
                raise ValueError("摆法编号不存在，请刷新页面后重试")

            group = config["groups"][gi]
            keys = [
                (config["dots"][i]["backup"] if (bits >> i) & 1
                 else config["dots"][i]["primary"])
                for i in group
            ]
            expected_codes = [code_for_letter(k) for k in keys]
            blurred = bool(payload.get("blurred"))
            events = payload.get("events", [])

            verdict, reasons, detail = evaluate_round(
                events, expected_codes, blurred
            )

            trial = {
                "id": self.next_id,
                "ts": time.time(),
                "groupIndex": gi,
                "groupLabel": group_label(group),
                "dots": list(group),
                "bits": bits,
                "swaps": bits.bit_count(),
                "keys": keys,
                "codes": expected_codes,
                "keySet": key_set_key(keys),
                "verdict": verdict,
                "reasons": reasons,
                "detail": detail,
                "blurred": blurred,
            }
            self.next_id += 1
            self.trials.append(trial)
            if len(self.trials) > MAX_TRIALS_KEEP:
                self.trials = self.trials[-MAX_TRIALS_KEEP:]
            if verdict != "void":
                # 同一组实体键只认最近一次有效试按（pass/fail 都覆盖旧结果）。
                self.evidence[trial["keySet"]] = trial
            return trial

    def snapshot(self) -> dict:
        with self.lock:
            analysis = analyze(self.config, self.evidence)
            recent = list(reversed(self.trials[-30:]))
            return {
                "config": self.config,
                "analysis": analysis,
                "recentTrials": recent,
                "evidenceCount": len(self.evidence),
                "serverTime": time.time(),
            }


# ---------------------------------------------------------------------------
# HTTP 处理
# ---------------------------------------------------------------------------

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".png": "image/png",
}


def build_handler(state: AppState):
    class Handler(BaseHTTPRequestHandler):
        server_version = "BrailleChord/1.0"

        def log_message(self, fmt, *args):
            # 简洁日志，Docker logs 可见
            print(f"[{self.log_date_time_string()}] {self.address_string()} {fmt % args}",
                  flush=True)

        # ---- 工具 ----
        def send_json(self, obj, status=200):
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def send_error_json(self, status, message):
            self.send_json({"error": message}, status=status)

        def read_json_body(self):
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0:
                return {}
            if length > 2 * 1024 * 1024:
                raise ValueError("请求体过大")
            raw = self.rfile.read(length)
            try:
                data = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                raise ValueError("请求不是合法 JSON")
            if not isinstance(data, dict):
                raise ValueError("请求内容格式不正确")
            return data

        def serve_static(self, rel_path: str):
            if rel_path in ("", "/"):
                rel_path = "index.html"
            rel = urllib.parse.unquote(rel_path).lstrip("/")
            # 只允许 web 目录内的普通文件
            target = (WEB_DIR / rel).resolve()
            try:
                target.relative_to(WEB_DIR.resolve())
            except ValueError:
                self.send_error_json(404, "资源不存在")
                return
            if not target.is_file():
                self.send_error_json(404, "资源不存在")
                return
            ctype = CONTENT_TYPES.get(target.suffix.lower(),
                                      "application/octet-stream")
            data = target.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            if target.name == "index.html":
                self.send_header("Cache-Control", "no-cache")
            else:
                self.send_header("Cache-Control", "max-age=300")
            self.end_headers()
            self.wfile.write(data)

        # ---- 路由 ----
        def do_GET(self):
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path
            if path == "/api/health":
                self.send_json({"ok": True, "service": "braille-chord-check"})
                return
            if path == "/api/state":
                self.send_json(state.snapshot())
                return
            if path == "/favicon.ico":
                self.send_response(204)
                self.end_headers()
                return
            if path.startswith("/api/"):
                self.send_error_json(404, "接口不存在")
                return
            self.serve_static(path)

        def do_PUT(self):
            parsed = urllib.parse.urlsplit(self.path)
            if parsed.path != "/api/config":
                self.send_error_json(404, "接口不存在")
                return
            try:
                payload = self.read_json_body()
                state.replace_config(payload)
            except ValueError as exc:
                self.send_error_json(400, str(exc))
                return
            self.send_json(state.snapshot())

        def do_POST(self):
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path
            try:
                if path == "/api/trials":
                    payload = self.read_json_body()
                    trial = state.add_trial(payload)
                    snap = state.snapshot()
                    snap["trial"] = trial
                    self.send_json(snap, status=201)
                    return
                if path == "/api/clear-evidence":
                    state.clear_evidence()
                    self.send_json(state.snapshot())
                    return
                self.send_error_json(404, "接口不存在")
            except ValueError as exc:
                self.send_error_json(400, str(exc))
            except Exception as exc:  # noqa: BLE001 - 任何意外都返回 JSON
                self.send_error_json(500, f"服务器内部错误：{exc}")

    return Handler


def create_server(host: str, port: int) -> ThreadingHTTPServer:
    state = AppState()
    httpd = ThreadingHTTPServer((host, port), build_handler(state))
    httpd.daemon_threads = True
    return httpd


def main():
    import os

    host = os.environ.get("HOST", "0.0.0.0")
    port = int(os.environ.get("PORT", "8000"))
    httpd = create_server(host, port)
    print(f"盲文并击键盘确认服务已启动：http://{host}:{port}  "
          f"(网页目录 {WEB_DIR})", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n收到中断，正在关闭…", flush=True)
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
