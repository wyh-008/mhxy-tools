#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""把「跑宝宝环助手」注册成 Agent Platform 的「业务应用 / 本地应用」，工作台一键点开。

用法：
    python tools/register_business_app.py            # 注册/更新
    python tools/register_business_app.py --list     # 看现有业务应用
    python tools/register_business_app.py --remove   # 从业务应用移除
"""

import argparse
import json
import os
import sys
import urllib.error
import urllib.request

try:
    sys.stdout.reconfigure(errors="replace")
    sys.stderr.reconfigure(errors="replace")
except Exception:
    pass

APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
START_BAT = os.path.join(APP_DIR, "start.bat")
PORT = 7810
APP_ID = "mhxy-tools"
NAME = "梦幻西游工具助手"

TOKEN_CANDIDATES = [
    os.environ.get("AP_TOKEN") or "",
    r"D:\devdesk\Agent Platform\portable-data\data\auth-token.txt",
    os.path.expanduser(r"~\AgentPlatform\portable-data\data\auth-token.txt"),
    os.path.join(os.path.dirname(APP_DIR), "portable-data", "data", "auth-token.txt"),
]


def _norm(p):
    return os.path.normcase(os.path.abspath(p)).replace("/", "\\")


def _match(listResp):
    want = _norm(START_BAT)
    out = []
    for app in listResp.get("apps") or []:
        cmd = app.get("cmd") or ""
        if cmd and _norm(cmd) == want:
            out.append(app)
        elif app.get("name") in (NAME, "跑宝宝环助手") and (not cmd or "pao-huan" in cmd.lower() or "mhxy-tools" in cmd.lower()):
            out.append(app)
    return out


def find_token(explicit=None):
    if explicit:
        return explicit.strip()
    for p in TOKEN_CANDIDATES:
        if p and os.path.isfile(p):
            with open(p, "r", encoding="utf-8", errors="ignore") as f:
                t = f.read().strip()
            if t:
                return t
    return None


def detect_base():
    for port in (9600, 9500, 9010, 8080, 8800, 3000):
        base = "http://127.0.0.1:%d" % port
        try:
            with urllib.request.urlopen(base + "/api/health", timeout=1.5) as resp:
                body = resp.read().decode("utf-8", "ignore")
            if "agent-platform" in body:
                return base
        except Exception:
            continue
    return "http://127.0.0.1:9600"


def call(base, token, method, path, body=None):
    url = base.rstrip("/") + path
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={
        "Content-Type": "application/json",
        "X-AP-Token": token,
    })
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            raw = resp.read().decode("utf-8", "ignore")
            return resp.status, (json.loads(raw) if raw.strip().startswith(("{", "[")) else raw)
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "ignore")
    except urllib.error.URLError as e:
        raise SystemExit("连不上平台（%s）：%s" % (url, e.reason))


def payload(port):
    return {
        "id": APP_ID,
        "name": NAME,
        "icon": "🎮",
        "description": "梦幻西游工具助手：首页 + 跑宝宝环计数/预测 + 区物价维护（本地服务 %d，http://127.0.0.1:%d/）" % (port, port),
        "cmd": START_BAT,
        "args": None,
        "workDir": APP_DIR,
        "url": "http://127.0.0.1:%d/" % port,
        "healthUrl": "http://127.0.0.1:%d/api/health" % port,
        "autoStart": True,
        "enabled": True,
    }


def main():
    ap = argparse.ArgumentParser(description="注册/移除本应用为平台业务应用")
    ap.add_argument("--base", default=os.environ.get("AP_BASE") or None)
    ap.add_argument("--token", default=None)
    ap.add_argument("--port", type=int, default=PORT)
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--remove", action="store_true")
    a = ap.parse_args()
    base = a.base or detect_base()
    print("平台地址：", base)

    token = find_token(a.token)
    if not token:
        raise SystemExit("找不到平台令牌 auth-token.txt，请用 --token 显式指定。")

    if a.list:
        code, data = call(base, token, "GET", "/api/local-apps")
        print("HTTP", code)
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return

    if a.remove:
        code, data = call(base, token, "GET", "/api/local-apps")
        hit = _match(data) if code == 200 and isinstance(data, dict) else []
        if not hit:
            print("没有找到已注册的「%s」，无需移除。" % NAME)
            return
        for app in hit:
            c, d = call(base, token, "DELETE", "/api/local-apps/" + str(app.get("id")))
            print("已移除", app.get("id"), "HTTP", c)
        return

    body = payload(a.port)
    if not os.path.isfile(START_BAT):
        raise SystemExit("缺少启动脚本：" + START_BAT)

    code, data = call(base, token, "GET", "/api/local-apps")
    hits = _match(data) if code == 200 and isinstance(data, dict) else []
    keep = hits[0].get("id") if hits else None
    for app in hits[1:]:
        call(base, token, "DELETE", "/api/local-apps/" + str(app.get("id")))
        print("清理重复条目：", app.get("id"))

    if keep:
        code, data = call(base, token, "PUT", "/api/local-apps/" + str(keep), body)
        print("HTTP", code, "（更新已有条目 %s）" % keep)
    else:
        code, data = call(base, token, "POST", "/api/local-apps", body)
        print("HTTP", code, "（新建条目）")
    print(json.dumps(data, ensure_ascii=False, indent=2) if isinstance(data, (dict, list)) else data)
    if code != 200:
        sys.exit(1)
    app_id = data.get("id") if isinstance(data, dict) else keep

    code, stt = call(base, token, "GET", "/api/local-apps/%s/status" % (app_id or keep))
    if isinstance(stt, dict):
        print("探活：state=%s up=%s  %s" % (stt.get("state"), stt.get("up"), stt.get("message")))
    else:
        print("探活 HTTP", code, stt)
    print("\n已注册。打开平台工作台 → 业务应用 → 本地应用 →「%s」，点一下即自动启动。" % NAME)


if __name__ == "__main__":
    main()
