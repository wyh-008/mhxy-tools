#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""梦幻西游 · 跑宝宝环助手 —— 独立本地应用（零第三方依赖，Python 3.8+ 标准库）。

启动：
    python app.py                # http://127.0.0.1:7810
    python app.py --port 7811
    python app.py --open         # 启动后自动打开浏览器

接口：
    GET  /                 -> web/index.html（单文件前端，含计数器面板/积分/奖励预测）
    GET  /api/health       -> {"ok":true,...}
    GET  /api/state        -> 读取 data/state.json（本轮计数与历史，跨浏览器/跨次保留）
    POST /api/state        -> 覆盖保存 data/state.json
    POST /api/reset        -> 清空（可选 scope: state|all）
    GET  /api/rounds       -> 读取 data/rounds.json（已保存的历史战绩，跑完 100 环点「保存本轮」归档）
    POST /api/rounds       -> 追加保存一条战绩 {"round": {...}}（服务端分配 id 与保存时间）
    POST /api/rounds/delete-> 删除一条战绩 {"id": "..."}
    GET  /api/rounds.csv   -> 导出全部战绩为 CSV（Excel 可直接打开）

    GET  /cbg/*          -> 藏宝阁查询（cbg/ 子项目 · Node）：反代到本机 127.0.0.1:17399，
                              首次访问时自动拉起 Node 子服务（见 _cbg_start）
"""

import argparse
import atexit
import csv
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import unquote
import uuid
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(HERE, "web")
DATA_DIR = os.path.join(HERE, "data")
STATE_FILE = os.path.join(DATA_DIR, "state.json")
ROUNDS_FILE = os.path.join(DATA_DIR, "rounds.json")
SERVERS_FILE = os.path.join(DATA_DIR, "servers.json")

# 藏宝阁查询（cbg/ 子项目 · Node）：页面挂在 /cbg/ 下，接口反代到本机 Node 子服务
CBG_DIR = os.path.join(HERE, "cbg")
CBG_ENTRY = os.path.join(CBG_DIR, "src", "web.mjs")
CBG_PORT = int(os.environ.get("MHXYTOOLS_CBG_PORT") or 17399)
# 藏宝阁抓下来的「大区 + 区服」清单 → 区物价维护里选「区分」用（选择而不是手填）
CBG_SERVERS_FILE = os.path.join(CBG_DIR, "data", "servers.json")

APP_NAME = "梦幻西游·工具助手"
APP_ID = "mhxy-tools"
APP_VERSION = "2.43.0"
DEFAULT_PORT = 7810

_wlock = threading.Lock()


def load_state():
    """读取本轮存档。`rev` 是乐观并发版本号（每写一次 +1）：页面带着自己那份 rev 提交，
    比服务器旧就拒收 —— 防止"旧标签页把新数据覆盖回去"（曾出现：另一个标签页还在显示上一轮）。"""
    try:
        with open(STATE_FILE, "r", encoding="utf-8") as f:
            d = json.load(f)
    except Exception:
        return {"rev": 0}
    if not isinstance(d, dict):
        return {"rev": 0}
    try:
        d["rev"] = int(d.get("rev") or 0)
    except Exception:
        d["rev"] = 0
    return d


def _write_state(d):
    """真正落盘（调用方自己持有 _wlock）。"""
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = STATE_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(d, f, ensure_ascii=False)
    os.replace(tmp, STATE_FILE)


def save_state(d):
    with _wlock:
        _write_state(d)


def load_rounds():
    """已保存的历史战绩（按保存时间倒序，最新在前）。"""
    try:
        with open(ROUNDS_FILE, "r", encoding="utf-8") as f:
            d = json.load(f)
        if isinstance(d, dict):
            d = d.get("rounds")
        return d if isinstance(d, list) else []
    except Exception:
        return []


def save_rounds(lst):
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = ROUNDS_FILE + ".tmp"
    with _wlock:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"rounds": lst}, f, ensure_ascii=False, indent=1)
        os.replace(tmp, ROUNDS_FILE)


# ---------- 收益统计（data/income.json）----------
# {"version":1,"days":[{"date":"2026-12-24","note":"","coins":0.0,"coinsNote":"","cost":0.0,
#    "items":[{"name":"黑宝石","qty":1,"price":0.0,"note":""}],
#    "itemTotal":0.0,"total":0.0,"createdAt":ms,"updatedAt":ms}]}
# 金额统一用「万梦幻币」口径（和区物价一列一致：22.5 = 22.5 万）；total = 物品合计 + 梦幻币 - 支出
INCOME_FILE = os.path.join(DATA_DIR, "income.json")
ICON_DIR = os.path.join(WEB_DIR, "icons")


def load_income():
    try:
        with open(INCOME_FILE, "r", encoding="utf-8") as f:
            d = json.load(f)
    except Exception:
        return {"version": 1, "days": []}
    days = d.get("days") if isinstance(d, dict) else None
    return {"version": 1, "days": days if isinstance(days, list) else []}


def save_income(d):
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = INCOME_FILE + ".tmp"
    with _wlock:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(d, f, ensure_ascii=False, indent=1)
        os.replace(tmp, INCOME_FILE)


def _fnum(v, nd=4):
    """安全转 float（空/NaN/inf 一律当 0）。"""
    try:
        x = float(v)
    except Exception:
        return 0.0
    if x != x or x in (float("inf"), float("-inf")):
        return 0.0
    return round(x, nd)


def load_icons():
    """物品小图标索引（web/icons/index.json）：{"黑宝石": "icons/黑宝石.jpg"}。
    图标来源：官网 游戏资料 物品/道具各章节（xyq.163.com/introduce/dj008.html 宝石、dj002 药品、dj003 食物、
    dj011 魔兽要诀、dj006 剧情道具/五宝、dj019 家具、dj014 渔类道具 等，官方 80x80 图标，本地存放不联网）。"""
    try:
        with open(os.path.join(ICON_DIR, "index.json"), "r", encoding="utf-8") as f:
            d = json.load(f)
        ic = d.get("icons") if isinstance(d, dict) else None
        return ic if isinstance(ic, dict) else {}
    except Exception:
        return {}


def _is_date(s):
    """YYYY-MM-DD（不引 re：逐位判，避免给一份零依赖脚本再加 import）。"""
    s = str(s or "")
    return (len(s) == 10 and s[4] == "-" and s[7] == "-"
            and s[:4].isdigit() and s[5:7].isdigit() and s[8:].isdigit())


def norm_income_day(body):
    """一天的收益记录：date 必填（同一天只留一条，保存即覆盖），items 为物品明细。"""
    date = str(body.get("date") or "").strip()
    if not _is_date(date):
        return None, "日期格式应为 YYYY-MM-DD（例：2026-12-24）"
    items = []
    for it in (body.get("items") or []):
        if not isinstance(it, dict):
            continue
        nm = str(it.get("name") or "").strip()[:40]
        qty = _fnum(it.get("qty") or 1)
        if not nm or qty <= 0:
            continue
        items.append({"name": nm, "qty": qty, "price": max(0.0, _fnum(it.get("price"))),
                      "note": str(it.get("note") or "").strip()[:60]})
    coins = _fnum(body.get("coins"))
    cost = max(0.0, _fnum(body.get("cost")))
    item_total = round(sum(it["qty"] * it["price"] for it in items), 4)
    now = int(time.time() * 1000)
    return {
        "date": date,
        "note": str(body.get("note") or "").strip()[:120],
        "coins": coins,
        "coinsNote": str(body.get("coinsNote") or "").strip()[:60],
        "cost": cost,
        "items": items,
        "itemTotal": item_total,
        "total": round(item_total + coins - cost, 4),
        "updatedAt": now,
    }, ""


def income_summary(days):
    """今日 / 本月 / 累计 汇总（万梦幻币）。"""
    today = time.strftime("%Y-%m-%d")
    month = time.strftime("%Y-%m")
    t_day = t_month = t_all = 0.0
    for x in days:
        v = _fnum(x.get("total"))
        t_all += v
        if str(x.get("date") or "").startswith(month):
            t_month += v
        if str(x.get("date") or "") == today:
            t_day += v
    return {"today": round(t_day, 4), "month": round(t_month, 4), "all": round(t_all, 4),
            "todayDate": today, "monthLabel": month, "days": len(days)}


# ---------- 区物价（data/servers.json）----------
# {"activeId": "<id>", "servers": [{"id","name","note","prices":{物品id:单价},"grades":{书铁等级:估价},"fruit":修炼果单价,"updatedAt":ms}]}
# ---------- 物品目录（按「物品」而不是按「类别」记价）----------
# 来源：官方游戏资料页
#   防具部位/名称 http://xyq.163.com/introduce/dj005.html (+ dj005_2~5)
#   武器类型/名称 http://xyq.163.com/introduce/dj004.html (+ dj004_2~19)
#   三级药       http://xyq.163.com/dj002_3.html
#   烹饪         http://xyq.163.com/jn003.html
# 每个物品都带 cat = 跑宝宝环里对应的计分「类别」(17 类)，区物价里逐物品填价，
# 套用到宝宝环时该类别单价 = 该类别下「非 0 物品」的平均价。

# (cat, 分组名, 默认单价)
_EQ_SLOTS = [  # 60/70/80 防具七部位（男/女分开：头盔=男头 / 发钗=女头 / 铠甲=男衣 / 女衣；名称来自官方 dj005 系列）
    ("hd", "头盔", "水晶帽", "乾坤帽", "黑魔冠"),
    ("fc", "发钗", "玉女发冠", "魔女发冠", "七彩花环"),
    ("ar", "铠甲", "夜魔披风", "龙骨甲", "死亡斗篷"),
    ("ny", "女衣", "霓裳羽衣", "流云素裙", "七宝天衣"),
    ("bl", "腰带", "攫魂铃 / 双魂引", "兽王腰带 / 百窜云", "八卦锻带 / 圣王坠"),
    ("bt", "靴子", "追星踏月", "九州履", "万里追云履"),
    ("nk", "饰品(项链)", "风月宝链 / 八卦坠", "碧水青龙 / 鬼牙攫魂", "万里卷云 / 疾风之铃"),
]
_EQ_DEF = {  # 默认单价（头盔/发钗/铠甲/女衣/腰带/靴子/饰品）
    60: (18, 16, 20, 18, 25, 25, 28),
    70: (8, 7, 8, 7, 11, 11, 12),
    80: (45, 40, 45, 40, 60, 60, 60),
}
_WEAPONS = [  # (类型, 60级名, 70级名, 80级名)
    ("枪矛", "玄铁矛", "金蛇信", "丈八点钢矛"),
    ("斧钺", "乌金鬼头镰", "狂魔镰", "恶龙之齿"),
    ("剑", "游龙剑", "北斗七星剑", "碧玉剑"),
    ("双短剑", "赤焰双剑", "墨玉双剑", "梅花双剑"),
    ("飘带", "七彩罗刹", "缚神绫", "九天仙绫"),
    ("爪刺", "青刚刺", "华光刺", "龙鳞刺"),
    ("扇", "神火扇", "阴风扇", "风云雷电"),
    ("魔棒", "满天星", "水晶棒", "日月光华"),
    ("锤", "震天锤", "巨灵神锤", "天崩地裂"),
    ("鞭", "青藤柳叶鞭", "雷鸣嗜血鞭", "混元金钩"),
    ("环圈", "蛇形月", "子母双月", "斜月狼牙"),
    ("刀", "狼牙刀", "龙鳞宝刀", "黑炎魔刀"),
    ("法杖", "腾云杖", "引魂杖", "碧玺杖"),
    ("宝珠", "如意宝珠", "沧海明珠", "无量玉璧"),
    ("弓弩", "连珠神弓", "游鱼戏珠", "灵犀望月"),
    ("伞", "孔雀羽", "金刚伞", "落梅伞"),
    ("灯笼", "玲珑盏", "玉兔盏", "冰心盏"),
    ("巨剑", "惊涛雪", "醉浮生", "沉戟天戉"),
    ("双巨斧", "飞头蛮(乾坤)", "竹叶青(乾坤)", "鲛煞(乾坤)"),
]
_W_DEF = {60: 22.5, 70: 10, 80: 55}
# 注：90~150 级打造装备（防具按部位 / 武器按类型）已于 2026-12-27 按要求删除，只保留「书/铁」价格维护。
_SANYAO = ["金创药", "金香玉", "小还丹", "千年保心丹", "风水混元丹", "定神香",
           "蛇蝎美人", "九转回魂丹", "佛光舍利子", "十香返生丸", "红雪散", "五龙丹"]
_PENGREN = ["包子", "佛跳墙", "烤鸭", "珍露酒", "女儿红", "虎骨酒", "豆斋果", "臭豆腐",
            "烤肉", "桂花丸", "翡翠豆腐", "长寿面", "梅花酒", "百味酒", "蛇胆酒", "醉生梦死"]
# 花卉 6 种 / 乐器 8 种（跑环会要；官方站点无整页清单，来源：玩家整理＋长安杂货店/乐器店在售）
_HUAHUI = ["玫瑰花", "百合花", "牡丹", "康乃馨"]   # 2026-12-27：去掉「桃花」「兰花」（游戏里没有这两种花卉）
_YUEQI = ["琵琶", "笛子", "唢呐", "竖琴", "编钟", "萧", "钹", "木鱼"]

# ---- 全物品（2026-12：物价维护是「全物品物价」，不再只围着跑宝宝环的 17 个计分类别转）----
# 2026-12-27：去掉「神秘石」（游戏里没有），新增「五色灵尘」
# (物品 id, 名称)：id 沿用旧编号（神秘石是 gem_7，删除后该 id 不再使用；五色灵尘用新 id gem_9）
_GEM = [("gem_0", "太阳石"), ("gem_1", "月亮石"), ("gem_2", "光芒石"), ("gem_3", "黑宝石"),
        ("gem_4", "红玛瑙"), ("gem_5", "舍利子"), ("gem_6", "翡翠石"), ("gem_8", "星辉石"),
        ("gem_9", "五色灵尘")]
_QIANGHUA = ["青龙石", "白虎石", "朱雀石", "玄武石"]   # 官方只有 4 种（无「麒麟石」，2026-12-24 删）
_WUBAO = ["金刚石", "定魂珠", "夜光珠", "龙鳞", "避水珠"]
_SHOUJUE_LOW = ["必杀", "连击", "偷袭", "吸血", "夜战", "神佑复生", "法术暴击", "法术连击",
                "法术波动", "魔之心", "敏捷", "防御", "冥思", "幸运", "毒", "强壮"]
_NEIDAN = ["生死决", "舍身击", "双星爆", "碎甲刃", "玄武躯", "腾挪劲", "迅敏", "狂怒",
           "阴伤", "静岳", "矫健", "无畏", "愤恨", "灵光"]
_BIANSHEN = ["%d级变身卡" % i for i in range(1, 9)]
_ZALIAO = ["金柳露", "超级金柳露", "藏宝图", "高级藏宝图", "摇钱树苗", "珍珠", "附魔宝珠"]

# 页签 key（前端 prices.html 的 TABS 按它分页签；改这里要同步改前端）
TAB_G60, TAB_G70, TAB_G80 = "g60", "g70", "g80"   # 旧页签 key（已合并成 TAB_EQ，保留常量兼容旧自定义物品）
TAB_EQ = "g60"   # 60/70/80 级环装（防具按部位 + 武器 1 格）合并成一个页签
TAB_SH, TAB_YAO, TAB_PEN = "sh", "yao", "pen"
TAB_HUA, TAB_GEM, TAB_SKL, TAB_MAT, TAB_PH = "hua", "gem", "skl", "mat", "ph"


def _build_catalog():
    cat = []
    for lv in (60, 70, 80):
        tab = TAB_EQ   # 60/70/80 合并成一个「环装」页签
        # 2026-12-27 再改：60/70/80 环装「装备不分种类、武器也不分种类」→ 每级只 2 格：
        #   eq{lv}a = 该级装备（防具全部部位合并一格）、wp{lv} = 该级武器（19 种类型合并一格）
        cat.append({"id": "eq%da" % lv, "name": "%d级装备" % lv,
                    "g": "%d级环装（装备 / 武器 各 1 格）" % lv, "cat": "eq%da" % lv, "tab": tab,
                    "note": "防具不分种类", "def": round(sum(_EQ_DEF[lv]) / len(_EQ_DEF[lv]), 1)})
        cat.append({"id": "wp%d" % lv, "name": "%d级武器" % lv,
                    "g": "%d级环装（装备 / 武器 各 1 格）" % lv, "cat": "eq%dw" % lv, "tab": tab,
                    "note": "武器不分类型", "def": _W_DEF[lv]})
    for i, nm in enumerate(_SANYAO):
        cat.append({"id": "sy_%d" % i, "name": nm, "g": "三级药", "cat": "sanyao", "tab": TAB_YAO,
                    "note": "", "def": 1.5})
    for i, nm in enumerate(_PENGREN):
        # 烹饪页签已并入「三药·烹饪」→ tab 统一用 TAB_YAO
        cat.append({"id": "pr_%d" % i, "name": nm, "g": "烹饪", "cat": "pengren", "tab": TAB_YAO,
                    "note": "", "def": 1})
    for i, nm in enumerate(_HUAHUI):
        cat.append({"id": "hh_%d" % i, "name": nm, "g": "花卉（4 种）", "cat": "hua", "tab": TAB_HUA,
                    "note": "", "def": 2})
    for i, nm in enumerate(_YUEQI):
        cat.append({"id": "yq_%d" % i, "name": nm, "g": "乐器（8 种）", "cat": "yueqi", "tab": TAB_HUA,
                    "note": "", "def": 2})
    cat.append({"id": "jy1", "name": "一级家具", "g": "家具", "cat": "jy1", "tab": TAB_HUA,
                "note": "按需增删", "def": 2})
    cat.append({"id": "jy2", "name": "二级家具", "g": "家具", "cat": "jy2", "tab": TAB_HUA,
                "note": "按需增删", "def": 3})
    # ---- 以下为全物品扩充：默认价 0 = 等你填；cat 留空 → 不参与宝宝环的类别均价 ----
    for gid, nm in _GEM:
        cat.append({"id": gid, "name": nm, "g": "宝石（9 种）", "cat": "", "tab": TAB_GEM,
                    "note": "", "def": 0})
    for i, nm in enumerate(_QIANGHUA):
        cat.append({"id": "qhs_%d" % i, "name": nm, "g": "强化石（5 种）", "cat": "", "tab": TAB_GEM,
                    "note": "", "def": 0})
    for i, nm in enumerate(_WUBAO):
        cat.append({"id": "wb_%d" % i, "name": nm, "g": "五宝（5 种）", "cat": "", "tab": TAB_GEM,
                    "note": "", "def": 0})
    for i, nm in enumerate(_SHOUJUE_LOW):
        cat.append({"id": "sk_%d" % i, "name": nm, "g": "魔兽要诀 · 低级", "cat": "", "tab": TAB_SKL,
                    "note": "", "def": 0})
    for i, nm in enumerate(_SHOUJUE_LOW):
        cat.append({"id": "skh_%d" % i, "name": "高级" + nm, "g": "魔兽要诀 · 高级", "cat": "", "tab": TAB_SKL,
                    "note": "", "def": 0})
    for i, nm in enumerate(_NEIDAN):
        cat.append({"id": "nd_%d" % i, "name": nm, "g": "召唤兽内丹", "cat": "", "tab": TAB_SKL,
                    "note": "", "def": 0})
    for i, nm in enumerate(_BIANSHEN):
        cat.append({"id": "bsk_%d" % (i + 1), "name": nm, "g": "变身卡（按等级）", "cat": "", "tab": TAB_SKL,
                    "note": "", "def": 0})
    for i, nm in enumerate(_ZALIAO):
        cat.append({"id": "mat_%d" % i, "name": nm, "g": "其它常用材料", "cat": "", "tab": TAB_MAT,
                    "note": "", "def": 0})
    # 跑宝宝环的计分项（不是实体物品，是估价口径）→ 单独一页签，保留给宝宝环盈亏统计用
    cat.append({"id": "zhaoren", "name": "找人", "g": "跑宝宝环计分项（估价用）", "cat": "zhaoren", "tab": TAB_PH,
                "note": "无花费", "def": 0})
    cat.append({"id": "bysp", "name": "变异宝宝·垃圾", "g": "跑宝宝环计分项（估价用）", "cat": "bysp", "tab": TAB_PH,
                "note": "", "def": 155})
    cat.append({"id": "bysz", "name": "变异宝宝·指定", "g": "跑宝宝环计分项（估价用）", "cat": "bysz", "tab": TAB_PH,
                "note": "", "def": 0})
    cat.append({"id": "ptbb", "name": "普通宝宝·指定", "g": "跑宝宝环计分项（估价用）", "cat": "ptbb", "tab": TAB_PH,
                "note": "交错要扣分", "def": 0})
    cat.append({"id": "giveup", "name": "放弃 / 不交", "g": "跑宝宝环计分项（估价用）", "cat": "giveup", "tab": TAB_PH,
                "note": "", "def": 0})
    return cat


CATALOG = _build_catalog()
CATALOG_BY_ID = {c["id"]: c for c in CATALOG}
DEFAULT_PRICES = {c["id"]: c["def"] for c in CATALOG}
# 老版区物价是按 17 个类别存的（eq60a/eq60w/...）→ 迁移到细项
LEGACY_PRICES = {"eq60a": "eq60a", "eq60w": "eq60w", "eq70a": "eq70a", "eq70w": "eq70w",
                 "eq80a": "eq80a", "eq80w": "eq80w", "jy1": "jy1", "jy2": "jy2",
                 "zhaoren": "zhaoren", "bysp": "bysp", "bysz": "bysz", "pengren": "pengren",
                 "sanyao": "sanyao", "yueqi": "yueqi", "hua": "hua", "ptbb": "ptbb",
                 "giveup": "giveup"}


def cat_prices(prices, extra=None):
    """把细项价格折算成 17 个计分类别的单价（该类非 0 物品的均价），给宝宝环用。"""
    acc = {}
    for c in list(CATALOG) + list(extra or []):
        v = prices.get(c.get("id"))
        try:
            v = float(v)
        except Exception:
            continue
        if v <= 0:
            continue
        a = acc.setdefault(c.get("cat") or "", [0.0, 0])
        a[0] += v
        a[1] += 1
    out = {}
    for k, (s, n) in acc.items():
        if k:
            out[k] = round(s / n, 2)
    return out


def norm_custom(lst):
    """区里自己加的物品（花卉/乐器/家具等官方没给清单的，可自行增删）。"""
    out = []
    for x in (lst if isinstance(lst, list) else []):
        if not isinstance(x, dict):
            continue
        i = str(x.get("id") or "").strip()[:32]
        nm = str(x.get("name") or "").strip()[:24]
        if not i or not nm:
            continue
        tb = str(x.get("tab") or "")[:12]
        tb = {"g70": TAB_EQ, "g80": TAB_EQ, "pen": TAB_YAO}.get(tb, tb)   # 页签合并后的旧 tab 归并
        out.append({"id": i, "name": nm, "g": str(x.get("g") or "自定义")[:24],
                    "cat": str(x.get("cat") or "")[:16], "note": str(x.get("note") or "")[:40],
                    "tab": tb})
    return out[:80]
# 60/70/80 级也维护书价（武器书不分武器类型）；90~150 级武器书按 19 种武器类型分
DEFAULT_GRADES = {"60": 1, "70": 2, "80": 3, "90": 8, "100": 20, "110": 45, "120": 90,
                  "130": 200, "140": 500, "150": 1500}
# 书 / 铁 分开记价（同一等级的书和铁行情不同）；旧数据只有一份「估价」→ 书、铁都先填那个值，用户再分开改
DEFAULT_BOOKS = dict(DEFAULT_GRADES)
DEFAULT_IRONS = dict(DEFAULT_GRADES)
# 制造指南书按「部位」分开记价（项链/腰带/头盔/发钗/铠甲/女衣/靴子）；武器书：60~150 按 19 种武器类型
BOOK_SLOTS = [("nk", "项链"), ("bl", "腰带"), ("hd", "头盔"), ("fc", "发钗"), ("ar", "铠甲"), ("ny", "女衣"), ("bt", "靴子")]
NEW_BOOK_SLOTS = ("fc", "ny")   # 2026-12-27 新增：发钗（女头）书、女衣书；旧数据没有这两个键
BOOK_WEAPON_SLOTS = [("w%d" % i, t[0]) for i, t in enumerate(_WEAPONS)]
BOOK_WEAPON_CODES = [c for c, _ in BOOK_WEAPON_SLOTS]
BOOK_LOW_GRADES = ("60", "70", "80")            # 旧数据：这三个等级武器书曾是 1 格 wp（现统一按 19 种武器类型，wp 只作兼容兜底）
BOOK_SLOT_CODES = [c for c, _ in BOOK_SLOTS] + BOOK_WEAPON_CODES            # 60~150 全部：7 部位（项链/腰带/头盔/发钗/铠甲/女衣/靴子）+ 19 武器类型


def _book_codes(lv):
    return BOOK_SLOT_CODES


DEFAULT_BOOK_SLOTS = {k: {c: DEFAULT_BOOKS[k] for c in _book_codes(k)} for k in DEFAULT_BOOKS}
# 灵饰：只有 60/80/100/120/140 五个等级；灵饰书按部位（戒指/耳饰/佩饰/手镯），灵饰晶石不分部位
LS_GRADES = ("60", "80", "100", "120", "140")
LS_SLOTS = [("jz", "戒指"), ("es", "耳饰"), ("pz", "佩饰"), ("sz", "手镯")]
LS_SLOT_CODES = [c for c, _ in LS_SLOTS]
DEFAULT_LS_SLOT_PRICE = {"60": 5, "80": 20, "100": 60, "120": 200, "140": 600}   # 灵饰制造指南书（万）
DEFAULT_LS_STONE = {"60": 3, "80": 12, "100": 40, "120": 120, "140": 400}        # 灵饰晶石（万）
DEFAULT_LS_SLOTS = {lv: {c: DEFAULT_LS_SLOT_PRICE[lv] for c in LS_SLOT_CODES} for lv in LS_GRADES}

DEFAULT_FRUIT = 100
DEFAULT_CLAIM = 10   # 领取宝宝环任务的固定花费（万）：50 体力 + 10 万两


def _book_avg_parts(m, lv=None):
    """等级均价用到的分量：7 个防具部位（含发钗 / 女衣）+ 武器书（19 种武器类型取均价，算 1 份）。"""
    out = [float(m[c]) for c, _ in BOOK_SLOTS if float(m.get(c) or 0) > 0]
    wv = [float(m[c]) for c in BOOK_WEAPON_CODES if float(m.get(c) or 0) > 0]
    if wv:
        out.append(sum(wv) / len(wv))
    return out


def _book_slot_row(inner, fallback, lv=None):
    """某一等级的书价：60~150 全部 = 7 部位（含发钗 / 女衣）+ 19 种武器书。
    兜底：若旧数据里只有 1 格「wp」（60/70/80 早前不分类型），用它铺满 19 个武器类型；
    新增部位「发钗 / 女衣」旧数据没有 → 用该等级已维护的防具部位非 0 均值兜底。"""
    inner = inner if isinstance(inner, dict) else {}
    codes = BOOK_SLOT_CODES
    dflt = {}
    wfb = inner.get("wp") if isinstance(inner.get("wp"), (int, float)) else fallback
    known = []
    for c, _ in BOOK_SLOTS:
        if c in NEW_BOOK_SLOTS:
            continue
        try:
            v = float(inner.get(c) or 0)
        except Exception:
            v = 0.0
        if v > 0:
            known.append(v)
    nfb = (sum(known) / len(known)) if known else fallback
    nfb = int(nfb) if float(nfb).is_integer() else round(nfb, 2)
    for c in codes:
        if c in BOOK_WEAPON_CODES:
            dflt[c] = wfb
        elif c in NEW_BOOK_SLOTS:
            dflt[c] = nfb
        else:
            dflt[c] = fallback
    return _num_map(inner, dflt)


def _num_map(src, defaults):
    out = {}
    src = src if isinstance(src, dict) else {}
    for k, dv in defaults.items():
        try:
            v = float(src.get(k, dv))
        except Exception:
            v = dv
        if v < 0 or v != v:
            v = dv
        out[k] = int(v) if float(v).is_integer() else v
    return out


def norm_server(d, sid=None):
    """把一条区物价数据结构化/补齐默认值。老版（按 17 类别存价的）自动迁移到细项。"""
    d = d if isinstance(d, dict) else {}
    name = str(d.get("name") or "").strip()[:40]
    src = d.get("prices") if isinstance(d.get("prices"), dict) else {}
    legacy = {k: v for k, v in src.items() if k in LEGACY_PRICES and k not in CATALOG_BY_ID}
    prices = _num_map(src, DEFAULT_PRICES)
    # 2026-12-27：60/70/80 环装「装备不分种类」→ 防具 7 部位（eq{lv}_hd/fc/ar/ny/bl/bt/nk）
    # 已合并成 1 格 eq{lv}a。旧数据有 7 部位价 → 取非 0 均值填进 eq{lv}a（已有 eq{lv}a 则保留）
    for lv in (60, 70, 80):
        cur_a = src.get("eq%da" % lv)
        try:
            cur_a = float(cur_a) if cur_a not in (None, "") else 0.0
        except Exception:
            cur_a = 0.0
        if cur_a > 0:
            continue
        sib = []
        for code in ("hd", "fc", "ar", "ny", "bl", "bt", "nk"):
            k = "eq%d_%s" % (lv, code)
            if k in src:
                try:
                    fv = float(src[k])
                except Exception:
                    fv = 0.0
                if fv > 0:
                    sib.append(fv)
        if not sib:
            continue
        a = sum(sib) / len(sib)
        prices["eq%da" % lv] = int(a) if float(a).is_integer() else round(a, 2)
    # 60/70/80 级武器：旧数据是按 19 种武器类型存的 wp{lv}_{j} → 合并成 1 个 wp{lv}（非 0 取均值）
    for lv in (60, 70, 80):
        old = []
        for k, v in src.items():
            if k.startswith("wp%d_" % lv):
                try:
                    fv = float(v)
                except Exception:
                    continue
                if fv > 0:
                    old.append(fv)
        if not old:
            continue
        cur = src.get("wp%d" % lv)
        try:
            cur = float(cur) if cur not in (None, "") else 0.0
        except Exception:
            cur = 0.0
        if cur > 0:
            continue
        a = sum(old) / len(old)
        prices["wp%d" % lv] = int(a) if float(a).is_integer() else round(a, 2)
    if legacy:
        # 老数据只有类别价：把该类的所有细项都填成那个价（用户之后可再逐项改）
        for c in CATALOG:
            if c["cat"] in legacy:
                try:
                    v = float(legacy[c["cat"]])
                except Exception:
                    continue
                if v >= 0:
                    prices[c["id"]] = int(v) if float(v).is_integer() else v
    # 书：先取旧的「按等级一份价」当兜底（没有 bookSlots 的旧数据 → 7 个部位都铺成那个价）
    books_lv = _num_map(d.get("books") if isinstance(d.get("books"), dict) else d.get("grades"),
                        DEFAULT_BOOKS)
    bslots_src = d.get("bookSlots") if isinstance(d.get("bookSlots"), dict) else {}
    bookSlots = {}
    for k in DEFAULT_BOOK_SLOTS:
        inner = bslots_src.get(k)
        bookSlots[k] = _book_slot_row(inner, books_lv[k], k)   # 60~150 统一：7 部位（含发钗/女衣）+ 19 武器类型
        # 旧版（6 部位）由 _book_slot_row 取代
        # 
    irons = _num_map(d.get("irons") if isinstance(d.get("irons"), dict) else d.get("grades"),
                     DEFAULT_IRONS)
    # 书的等级均价 = 该等级 7 个部位（含发钗/女衣）里非 0 值的均值（派生值，盈亏统计用）
    books = {}
    for k, m in bookSlots.items():
        vals = _book_avg_parts(m, k)
        a = (sum(vals) / len(vals)) if vals else 0
        books[k] = int(a) if float(a).is_integer() else round(a, 2)
    grades = {k: (int((books[k] + irons[k]) / 2) if float((books[k] + irons[k]) / 2).is_integer()
                  else round((books[k] + irons[k]) / 2, 2)) for k in books}
    # 灵饰：灵饰制造指南书（按部位）+ 灵饰晶石（不分部位），等级 60/80/100/120/140
    ls_src = d.get("lsSlots") if isinstance(d.get("lsSlots"), dict) else {}
    lsSlots = {}
    for lv in LS_GRADES:
        inner = ls_src.get(lv) if isinstance(ls_src.get(lv), dict) else {}
        lsSlots[lv] = _num_map(inner, {c: DEFAULT_LS_SLOT_PRICE[lv] for c in LS_SLOT_CODES})
    lsStones = _num_map(d.get("lsStones") if isinstance(d.get("lsStones"), dict) else {}, DEFAULT_LS_STONE)
    return {
        "id": str(d.get("id") or sid or uuid.uuid4().hex[:10]),
        "name": name or "未命名区",
        # 区分（大区 + 区服）来自区服清单的下拉选择；老数据没有 → 空串（在弹框里选一次即可）
        "area": str(d.get("area") or "").strip()[:40],
        "areaId": str(d.get("areaId") or "").strip()[:16],
        "serverId": str(d.get("serverId") or "").strip()[:16],
        "note": str(d.get("note") or "").strip()[:200],
        "prices": prices,
        "custom": norm_custom(d.get("custom")),
        "books": books,
        "bookSlots": bookSlots,   # {等级: {nk/bl/hd/ar/bt/wp: 单价}} 制造指南书按部位分开记价
        "irons": irons,
        "lsSlots": lsSlots,   # {等级: {jz/es/pz/sz: 单价}} 灵饰制造指南书按部位
        "lsStones": lsStones,  # {等级: 单价} 灵饰晶石（不分部位）
        "grades": grades,   # 兼容：各等级书/铁的平均估价（盈亏统计的「收入估值」用）
        "fruit": _num_map({"v": d.get("fruit", DEFAULT_FRUIT)}, {"v": DEFAULT_FRUIT})["v"],
        "claimCost": _num_map({"v": d.get("claimCost", DEFAULT_CLAIM)}, {"v": DEFAULT_CLAIM})["v"],
        "updatedAt": int(d.get("updatedAt") or time.time() * 1000),
    }


def load_servers():
    try:
        with open(SERVERS_FILE, "r", encoding="utf-8") as f:
            d = json.load(f)
    except Exception:
        d = {}
    if not isinstance(d, dict):
        d = {}
    lst = d.get("servers")
    lst = lst if isinstance(lst, list) else []
    out = [norm_server(x) for x in lst if isinstance(x, dict)]
    active = str(d.get("activeId") or "")
    if active and not any(s["id"] == active for s in out):
        active = ""
    return {"activeId": active, "servers": out}


def load_areas():
    """大区 + 区服清单（从藏宝阁子项目抓下来的 cbg/data/servers.json 读，只读）。

    区物价的「区分」从这份清单里选（大区 → 区服 两级下拉），不再手填。
    返回 {"areas": [{"id","name","servers":[{"id","name"}]}], "fetchedAt": "..."}
    """
    try:
        with open(CBG_SERVERS_FILE, "r", encoding="utf-8") as f:
            d = json.load(f)
    except Exception:
        return {"areas": [], "fetchedAt": "", "message": "没读到区服清单（cbg/data/servers.json）"}
    out = []
    for a in (d.get("areas") if isinstance(d.get("areas"), list) else []):
        if not isinstance(a, dict):
            continue
        svs = []
        for s in (a.get("servers") if isinstance(a.get("servers"), list) else []):
            if not isinstance(s, dict):
                continue
            nm = str(s.get("name") or "").strip()
            if nm:
                svs.append({"id": str(s.get("id") or ""), "name": nm})
        if svs:
            out.append({"id": str(a.get("id") or ""), "name": str(a.get("name") or "").strip(),
                        "servers": svs})
    return {"areas": out, "fetchedAt": str(d.get("fetchedAt") or "")}


def save_servers(d):
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = SERVERS_FILE + ".tmp"
    with _wlock:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(d, f, ensure_ascii=False, indent=1)
        os.replace(tmp, SERVERS_FILE)


# 物品 id → 中文名（用于 CSV 明细列）
ITEM_NAMES = [
    ("eq60a", "60级装备"), ("eq60w", "60级武器"), ("eq70a", "70级装备"), ("eq70w", "70级武器"),
    ("eq80a", "80级装备"), ("eq80w", "80级武器"), ("jy1", "一级家具"), ("jy2", "二级家具"),
    ("zhaoren", "找人"), ("bysp", "变异宝宝·垃圾"), ("bysz", "变异宝宝·指定"),
    ("pengren", "烹饪"), ("sanyao", "三药"), ("yueqi", "乐器"), ("hua", "花"),
    ("ptbb", "普通宝宝·指定"), ("giveup", "放弃 / 不交"), ("quality", "品质不足扣分"),
]


# ---------- 藏宝阁查询（cbg/ 子服务：Node，本机 17399）----------
# 它是个独立的 Node 小程序，自己的 HTTP 服务跑在 127.0.0.1:17399。这里做两件事：
#   1) /cbg/* 反向代理过去 —— 对外仍然只有 7810 一个端口、一个入口
#   2) 第一次用到时才把 Node 子服务拉起来（不占资源，也不用另开黑窗）
_CBG = {"proc": None, "port": 0, "err": ""}
_cbg_lock = threading.Lock()


def _cbg_tcp(port, timeout=0.35):
    """只做一次 TCP 连接测试：这个端口上有没有东西在听。

    ⚠️ 千万别拿 urlopen 去"问"一个没人听的端口：本机实测连不通也要等 ~2 秒才超时
    （Windows 上被拒的连接不会立刻返回），10 个候选端口串行探一遍 = 20 秒 ——
    这正是「点藏宝阁查询要等很久才打开」的元凶（实测冷启动 24.7s）。"""
    if not port:
        return False
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.settimeout(timeout)
        s.connect(("127.0.0.1", int(port)))
        return True
    except Exception:
        return False
    finally:
        try:
            s.close()
        except Exception:
            pass


def _cbg_probe(port, timeout=1.5):
    """该端口上是不是「藏宝阁查询」子服务？是 → 返回它的 /api/meta，不是 → None。"""
    if not port or not _cbg_tcp(port):
        return None
    try:
        with urllib.request.urlopen("http://127.0.0.1:%d/api/meta" % port, timeout=timeout) as r:
            d = json.loads(r.read().decode("utf-8", "ignore"))
    except Exception:
        return None
    return d if isinstance(d, dict) and d.get("ok") and isinstance(d.get("areas"), list) else None


def _cbg_live_ports(cands):
    """并发探候选端口，返回「有人在听」的那些（整体耗时 ≈ 单次探测的 0.35 秒，不是 10×2 秒）。"""
    live = []

    def work(p):
        if _cbg_tcp(p):
            live.append(p)

    ths = [threading.Thread(target=work, args=(p,), daemon=True) for p in cands if p]
    for t in ths:
        t.start()
    for t in ths:
        t.join(1.0)
    return sorted(live)


def _node_exe():
    """找 node.exe：PATH 优先，再试几个常见安装位置。"""
    exe = shutil.which("node")
    if exe:
        return exe
    for p in (r"C:\Program Files\nodejs\node.exe", r"C:\Program Files (x86)\nodejs\node.exe",
              os.path.expandvars(r"%LOCALAPPDATA%\Programs\nodejs\node.exe")):
        if os.path.isfile(p):
            return p
    return ""


def _cbg_alive():
    """我们自己拉起的子服务还活着吗（不打扰它，只看进程和端口）。"""
    p = _CBG.get("proc")
    if p is None:
        return False
    try:
        if p.poll() is not None:
            _CBG["proc"] = None
            return False
    except Exception:
        return False
    return _cbg_tcp(_CBG["port"] or 0)


def _cbg_start():
    """确保藏宝阁子服务在跑。返回 (端口, 错误说明)；出错时端口为 0。

    ⚠️ 2026-12-23 踩坑（用户反馈「点开登录整机发卡」的直接原因）：
    以前这里**每个请求**都先 `_cbg_probe()` 打一次 /api/meta（它内部还要探登录态、发外网），
    而且超时只有 1.5 秒；node 正忙（比如登录轮询占着）时 probe 超 → 被当成"服务没了" →
    又 spawn 一个新 node 到下一个端口。实测机器上被这样拉起了 3 个 node 子服务
    （17399/17400/17401，各占 ~68MB），每次还重读 4.2MB 缓存 → 越用越卡。
    现在：① 自己拉起的进程还活着就直接用缓存端口，零开销；② 真的没了才去找/重起，
    重起前先把旧实例收掉；③ 判定"端口上是我们的服务"的超时放宽到 6 秒，别误杀。
    """
    if _CBG["port"] and _cbg_alive():
        return _CBG["port"], ""
    if _CBG["port"] and _CBG["proc"] is None and _cbg_tcp(_CBG["port"]):
        # 不是我们起的（比如用 启动界面.bat 单独起着）→ TCP 通就先当它活着，
        # 真出问题由转发那一步报错，绝不因为一次 probe 慢就多起一个实例
        return _CBG["port"], ""
    with _cbg_lock:
        if _CBG["port"] and (_cbg_alive() or (_CBG["proc"] is None and _cbg_tcp(_CBG["port"]))):
            return _CBG["port"], ""
        # 已经有别的实例（比如用 启动界面.bat 单独起着）→ 直接复用，不重复起。
        # 先并发确认端口上真有人在听（0.35s），再对活着的端口验一次 /api/meta。
        cands = [p for p in dict.fromkeys(
            ([_CBG["port"]] if _CBG["port"] else []) + list(range(CBG_PORT, CBG_PORT + 10))) if p]
        for p in _cbg_live_ports(cands):
            if _cbg_probe(p, timeout=6.0):
                _CBG["port"] = p
                _CBG["err"] = ""
                return p, ""
        if not os.path.isfile(CBG_ENTRY):
            _CBG["err"] = "缺少 %s（藏宝阁查询子项目）" % CBG_ENTRY
            return 0, _CBG["err"]
        node = _node_exe()
        if not node:
            _CBG["err"] = "没找到 node.exe —— 藏宝阁查询需要 Node.js 20+（装完重开本工具即可）"
            return 0, _CBG["err"]
        _cbg_kill_proc()      # 重起前先收掉旧实例，避免越积越多（一人一份 4.2MB 缓存 + 68MB 内存）
        port = pick_port("127.0.0.1", CBG_PORT)
        try:
            os.makedirs(os.path.join(HERE, "logs"), exist_ok=True)
            logf = open(os.path.join(HERE, "logs", "cbg.log"), "a", encoding="utf-8", buffering=1)
        except Exception:
            logf = subprocess.DEVNULL
        env = dict(os.environ)
        env["CBG_PARENT_PID"] = str(os.getpid())   # 本进程没了 → 子服务自己退出，不留孤儿
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        try:
            proc = subprocess.Popen([node, CBG_ENTRY, "--port", str(port)], cwd=CBG_DIR,
                                    stdin=subprocess.DEVNULL, stdout=logf, stderr=logf,
                                    env=env, creationflags=flags)
        except Exception as e:
            _CBG["err"] = "拉起藏宝阁子服务失败：%s" % e
            return 0, _CBG["err"]
        _CBG["proc"] = proc
        deadline = time.time() + 25
        while time.time() < deadline:
            if proc.poll() is not None:
                _CBG["err"] = "藏宝阁子服务启动后立即退出（看 logs/cbg.log）"
                _CBG["proc"] = None
                return 0, _CBG["err"]
            if _cbg_probe(port, timeout=3.0):
                _CBG["port"] = port
                _CBG["err"] = ""
                print("藏宝阁查询子服务就绪：http://127.0.0.1:%d/" % port, flush=True)
                return port, ""
            time.sleep(0.4)
        _CBG["err"] = "藏宝阁子服务 25 秒内没起来（看 logs/cbg.log）"
        return 0, _CBG["err"]


def _cbg_kill_proc():
    """收掉我们自己拉起的 node 子服务（换端口重起前 / 进程退出时用）。"""
    p = _CBG.get("proc")
    _CBG["proc"] = None
    if p is not None:
        try:
            if p.poll() is None:
                p.terminate()
                try:
                    p.wait(timeout=3)
                except Exception:
                    p.kill()
        except Exception:
            pass


def _cbg_stop():
    """本进程退出时顺手关掉子服务（正常退出走这里；被强杀时子服务靠 CBG_PARENT_PID 自查退出）。"""
    _cbg_kill_proc()


atexit.register(_cbg_stop)


class Handler(BaseHTTPRequestHandler):
    server_version = "MhxyTools/" + APP_VERSION
    protocol_version = "HTTP/1.1"
    timeout = 60          # keep-alive 空闲连接 60 秒后自动断开，别让线程一直挂着

    def log_message(self, fmt, *args):  # 精简日志
        sys.stderr.write("[%s] %s\n" % (time.strftime("%H:%M:%S"), fmt % args))

    def handle_one_request(self):
        """浏览器关掉/刷新页面时会断开 keep-alive 连接（WinError 10053）。
        默认实现会往 stderr 打一大坨 traceback（日志里一大片 Exception occurred…），
        既吵又占 IO —— 这种断开是正常现象，静默处理即可。"""
        try:
            return BaseHTTPRequestHandler.handle_one_request(self)
        except (ConnectionError, TimeoutError):
            self.close_connection = True

    # ---------- 基础 ----------
    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        if not isinstance(body, (bytes, bytearray)):
            body = str(body).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False))

    # ---------- 藏宝阁查询：把 /cbg/* 原样转给本机 Node 子服务 ----------
    def _cbg_proxy(self, target):
        port, err = _cbg_start()
        if not port:
            return self._json({"ok": False, "message": err or "藏宝阁子服务不可用"}, 502)
        body = None
        if self.command == "POST":
            try:
                n = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                n = 0
            body = self.rfile.read(n) if n > 0 else b""
        req = urllib.request.Request("http://127.0.0.1:%d%s" % (port, target), data=body, method=self.command)
        if body is not None:
            req.add_header("Content-Type", self.headers.get("Content-Type") or "application/json; charset=utf-8")
        status, ctype = 200, "application/json; charset=utf-8"
        try:
            with urllib.request.urlopen(req, timeout=600) as r:
                data = r.read()
                ctype = r.headers.get("Content-Type") or ctype
        except urllib.error.HTTPError as e:
            status = e.code
            data = e.read()
            ctype = e.headers.get("Content-Type") or ctype
        except Exception as e:
            return self._json({"ok": False, "message": "藏宝阁子服务没有响应：%s" % e}, 502)
        self._send(status, data, ctype)

    def _body(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        if n <= 0:
            return {}
        raw = self.rfile.read(n)
        try:
            d = json.loads(raw.decode("utf-8", "ignore"))
            return d if isinstance(d, dict) else {}
        except Exception:
            return {}

    # ---------- 路由 ----------
    def _page(self, fname, fallback="index.html"):
        p = os.path.join(WEB_DIR, fname)
        if not os.path.isfile(p):
            p = os.path.join(WEB_DIR, fallback)
        if not os.path.isfile(p):
            return self._send(500, "缺少 web/%s" % fname, "text/plain; charset=utf-8")
        with open(p, "rb") as f:
            return self._send(200, f.read(), "text/html; charset=utf-8")

    _CTYPES = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
               ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
               ".json": "application/json; charset=utf-8"}

    def _static_web(self, rel):
        """web/ 下的静态文件（物品小图标等）：只允许 web 目录内，拒绝 .. 穿越。
        rel 是浏览器发来的原始路径 —— 中文文件名是 percent-encode 过的（黑宝石.jpg →
        %E9%BB%91%E5%AE%9D%E7%9F%B3.jpg），先解码再找文件。"""
        rel = unquote(rel).replace("\\", "/").lstrip("/")
        full = os.path.normpath(os.path.join(WEB_DIR, rel))
        if not full.startswith(WEB_DIR) or not os.path.isfile(full):
            return self._json({"ok": False, "message": "没有这个文件：" + rel}, 404)
        ctype = self._CTYPES.get(os.path.splitext(full)[1].lower(), "application/octet-stream")
        with open(full, "rb") as f:
            return self._send(200, f.read(), ctype)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        # /         -> 首页（梦幻西游工具助手：工具列表）
        # /paohuan  -> 跑宝宝环助手（原 index.html）
        # /prices   -> 区物价维护
        # /cbg/*  -> 藏宝阁查询（Node 子服务，反代）
        if path in ("/", "/home", "/home.html"):
            return self._page("home.html")
        if path in ("/paohuan", "/paohuan.html", "/index.html"):
            return self._page("index.html")
        if path in ("/prices", "/prices.html"):
            return self._page("prices.html")
        if path in ("/income", "/income.html"):
            return self._page("income.html")
        if path.startswith("/icons/"):
            # 物品小图标（收益统计里用）——官方宝石图标放 web/icons/
            return self._static_web(path)
        if path == "/cbg":
            # 少了结尾斜杠时页面里的相对路径（style.css / app.js）会跑到根上 → 统一补斜杠
            self.send_response(302)
            self.send_header("Location", "/cbg/")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if path.startswith("/cbg/"):
            return self._cbg_proxy(self.path[len("/cbg"):] or "/")
        if path == "/api/servers":
            d = load_servers()
            for s in d["servers"]:
                s["catPrices"] = cat_prices(s.get("prices") or {}, s.get("custom") or [])
            return self._json({"ok": True, "activeId": d["activeId"], "servers": d["servers"],
                               "total": len(d["servers"]), "catalog": CATALOG,
                               "bookSlotsMeta": [{"code": c, "label": l} for c, l in BOOK_SLOTS],
                               "bookWeaponSlotsMeta": [{"code": c, "label": l} for c, l in BOOK_WEAPON_SLOTS],
                               "lsGrades": list(LS_GRADES),
                               "lsSlotsMeta": [{"code": c, "label": l} for c, l in LS_SLOTS],
                               "defaults": {"prices": DEFAULT_PRICES, "grades": DEFAULT_GRADES,
                                            "books": DEFAULT_BOOKS, "bookSlots": DEFAULT_BOOK_SLOTS,
                                            "irons": DEFAULT_IRONS,
                                            "lsSlots": DEFAULT_LS_SLOTS, "lsStones": DEFAULT_LS_STONE,
                                            "fruit": DEFAULT_FRUIT, "claimCost": DEFAULT_CLAIM}})
        if path == "/api/areas":
            a = load_areas()
            return self._json({"ok": True, "areas": a["areas"], "fetchedAt": a.get("fetchedAt") or "",
                               "total": len(a["areas"]), "message": a.get("message") or ""})
        if path == "/api/health":
            return self._json({"ok": True, "app": APP_ID, "name": APP_NAME,
                               "version": APP_VERSION, "ts": int(time.time() * 1000)})
        if path == "/api/state":
            s = load_state()
            return self._json({"ok": True, "state": s, "rev": int(s.get("rev") or 0)})
        if path == "/api/rounds":
            rs = load_rounds()
            return self._json({"ok": True, "rounds": rs, "total": len(rs)})
        if path == "/api/rounds.csv":
            return self._export_csv(load_rounds())
        if path == "/api/income":
            days = sorted(load_income()["days"], key=lambda x: str(x.get("date") or ""), reverse=True)
            return self._json({"ok": True, "days": days, "total": len(days),
                               "icons": load_icons(), "summary": income_summary(days),
                               "unit": "万"})
        if path == "/api/income.csv":
            return self._export_income_csv(load_income()["days"])
        if path == "/favicon.ico":
            return self._send(204, b"", "image/x-icon")
        return self._json({"ok": False, "message": "未知接口：" + path}, 404)

    def _export_csv(self, rounds):
        buf = io.StringIO()
        w = csv.writer(buf, lineterminator="\r\n")
        w.writerow(["序号", "保存时间", "角色等级", "修炼类型", "环数", "积分", "成本(万)",
                    "收入(万)", "盈亏(万)",
                    "书铁等级", "书铁数量", "额外奖励(≥170)", "修炼点", "修炼果(修炼点兑换)", "修炼点收益(万)",
                    "备注", "物品明细", "收益明细"])
        for i, r in enumerate(rounds, 1):
            cnt = r.get("counts") if isinstance(r.get("counts"), dict) else {}
            detail = " ".join("%s×%d" % (nm, cnt[k]) for k, nm in ITEM_NAMES if cnt.get(k))
            ts = r.get("savedAt") or r.get("t") or 0
            try:
                tstr = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ts / 1000.0))
            except Exception:
                tstr = ""
            rw = r.get("rewards") if isinstance(r.get("rewards"), list) else []
            rw_txt = " ".join("%s×%s(单价%s)" % (x.get("name", ""), x.get("qty", 0), x.get("price", 0))
                              for x in rw if isinstance(x, dict))
            w.writerow([len(rounds) - i + 1, tstr, r.get("level", ""), r.get("type", ""),
                        r.get("rings", ""), r.get("score", ""), r.get("cost", 0),
                        r.get("income", 0), r.get("profit", 0),
                        r.get("grade", ""), r.get("qty", ""),
                        "是" if r.get("extra") else "否",
                        r.get("xiuPoints", ""), r.get("xiuFruits", ""), r.get("xiuIncome", ""),
                        r.get("note", ""), detail, rw_txt])
        data = ("\ufeff" + buf.getvalue()).encode("utf-8")  # BOM 让 Excel 正确识别中文
        self.send_response(200)
        self.send_header("Content-Type", "text/csv; charset=utf-8")
        self.send_header("Content-Disposition", 'attachment; filename="mhxy-tools-rounds.csv"')
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(data)
        except Exception:
            pass

    def _export_income_csv(self, days):
        buf = io.StringIO()
        w = csv.writer(buf, lineterminator="\r\n")
        w.writerow(["日期", "物品/项目", "数量", "单价(万)", "小计(万)", "梦幻币(万)", "梦幻币来源",
                    "支出(万)", "当天净收益(万)", "备注"])
        for x in sorted(days, key=lambda y: str(y.get("date") or "")):
            date = x.get("date") or ""
            items = x.get("items") if isinstance(x.get("items"), list) else []
            base = [x.get("coins", 0), x.get("coinsNote", ""), x.get("cost", 0), x.get("total", 0)]
            if not items:
                w.writerow([date, "（无物品明细）", "", "", ""] + base + [x.get("note", "")])
                continue
            for it in items:
                sub = round(_fnum(it.get("qty")) * _fnum(it.get("price")), 4)
                w.writerow([date, it.get("name", ""), it.get("qty", ""), it.get("price", ""), sub]
                           + base + [it.get("note") or x.get("note") or ""])
        data = ("\ufeff" + buf.getvalue()).encode("utf-8")  # BOM 让 Excel 正确识别中文
        self.send_response(200)
        self.send_header("Content-Type", "text/csv; charset=utf-8")
        self.send_header("Content-Disposition", 'attachment; filename="mhxy-tools-income.csv"')
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(data)
        except Exception:
            pass

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if path.startswith("/cbg/"):
            # 必须先于 _body()：请求体要原样转给藏宝阁子服务，不能被这里读掉
            return self._cbg_proxy(self.path[len("/cbg"):] or "/")
        body = self._body()
        if path == "/api/rounds":
            r = body.get("round") if isinstance(body.get("round"), dict) else {}
            if not r:
                return self._json({"ok": False, "message": "缺少 round"}, 400)
            now = int(time.time() * 1000)
            rec = {
                "id": uuid.uuid4().hex[:12],
                "savedAt": now,
                "level": int(r.get("level") or 175),
                "type": r.get("type") or "",
                "rings": int(r.get("rings") or 0),
                "score": int(r.get("score") or 0),
                "grade": int(r.get("grade") or 0),
                "qty": int(r.get("qty") or 0),
                "X": int(r.get("X") or 0),
                "extra": bool(r.get("extra")),
                "xiuPoints": int(r.get("xiuPoints") or 0),
                "xiuFruits": int(r.get("xiuFruits") or 0),
                "xiuIncome": float(r.get("xiuIncome") or 0),
                "cost": float(r.get("cost") or 0),
                "income": float(r.get("income") or 0),
                "profit": float(r.get("profit") or 0),
                "rewards": r.get("rewards") if isinstance(r.get("rewards"), list) else [],
                "autoFilled": bool(r.get("autoFilled")),
                "note": str(r.get("note") or "")[:120],
                "counts": r.get("counts") if isinstance(r.get("counts"), dict) else {},
                # 保存那一刻页面上显示的「每环积分」概率分布快照（下一轮做涨跌箭头基线）
                "probDist": [{"pts": int(d["pts"]), "p": round(float(d.get("p") or 0), 5)} for d in (r.get("probDist") if isinstance(r.get("probDist"), list) else []) if isinstance(d, dict) and isinstance(d.get("pts"), (int, float)) and float(d.get("p") or 0) > 0],
                "probLabel": str(r.get("probLabel") or "")[:80],
            }
            lst = load_rounds()
            lst.insert(0, rec)          # 最新的一轮排最前
            save_rounds(lst)
            return self._json({"ok": True, "round": rec, "rounds": lst, "total": len(lst)})
        if path == "/api/rounds/delete":
            rid = str(body.get("id") or "")
            lst = load_rounds()
            new = [x for x in lst if str(x.get("id")) != rid]
            if len(new) == len(lst):
                return self._json({"ok": False, "message": "没有这条战绩：" + rid}, 404)
            save_rounds(new)
            return self._json({"ok": True, "rounds": new, "total": len(new)})
        if path == "/api/income/save":
            rec, err = norm_income_day(body)
            if err:
                return self._json({"ok": False, "message": err}, 400)
            d = load_income()
            idx = next((i for i, x in enumerate(d["days"]) if str(x.get("date")) == rec["date"]), -1)
            if idx >= 0:      # 同一天只留一条 → 保存即覆盖（保留首次创建时间）
                rec["createdAt"] = d["days"][idx].get("createdAt") or rec["updatedAt"]
                d["days"][idx] = rec
            else:
                rec["createdAt"] = rec["updatedAt"]
                d["days"].append(rec)
            d["days"].sort(key=lambda x: str(x.get("date") or ""), reverse=True)
            save_income(d)
            return self._json({"ok": True, "day": rec, "days": d["days"], "total": len(d["days"]),
                               "summary": income_summary(d["days"])})
        if path == "/api/income/delete":
            date = str(body.get("date") or "")
            d = load_income()
            new = [x for x in d["days"] if str(x.get("date")) != date]
            if len(new) == len(d["days"]):
                return self._json({"ok": False, "message": "没有这一天的记录：" + date}, 404)
            save_income({"version": 1, "days": new})
            return self._json({"ok": True, "days": new, "total": len(new),
                               "summary": income_summary(new)})
        if path == "/api/servers/save":
            srv = body.get("server") if isinstance(body.get("server"), dict) else body
            name = str(srv.get("name") or "").strip()
            if not name:
                return self._json({"ok": False, "message": "区名不能为空"}, 400)
            d = load_servers()
            rec = norm_server(srv)
            rec["updatedAt"] = int(time.time() * 1000)
            # 「大区 + 区服」唯一（不同大区可能有同名区服）→ 同一个区不重复建两份物价
            dup = next((x for x in d["servers"]
                        if x["id"] != rec["id"] and x.get("name") == rec["name"]
                        and (x.get("area") or "") == (rec.get("area") or "")), None)
            if dup:
                return self._json({"ok": False, "dupId": dup["id"],
                                   "message": "该区已有物价记录：" +
                                              ((rec.get("area") or "") + " · " if rec.get("area") else "") +
                                              rec["name"]}, 400)
            idx = next((i for i, x in enumerate(d["servers"]) if x["id"] == rec["id"]), -1)
            if idx >= 0:
                d["servers"][idx] = rec
            else:
                d["servers"].insert(0, rec)
                if not d.get("activeId"):
                    d["activeId"] = rec["id"]
            save_servers(d)
            return self._json({"ok": True, "server": rec, "activeId": d["activeId"], "servers": d["servers"],
                               "total": len(d["servers"])})
        if path == "/api/servers/delete":
            sid = str(body.get("id") or "")
            d = load_servers()
            new = [x for x in d["servers"] if x["id"] != sid]
            if len(new) == len(d["servers"]):
                return self._json({"ok": False, "message": "没有这个区：" + sid}, 404)
            d["servers"] = new
            if d.get("activeId") == sid:
                d["activeId"] = new[0]["id"] if new else ""
            save_servers(d)
            return self._json({"ok": True, "activeId": d["activeId"], "servers": new, "total": len(new)})
        if path == "/api/servers/active":
            sid = str(body.get("id") or "")
            d = load_servers()
            if sid and not any(x["id"] == sid for x in d["servers"]):
                return self._json({"ok": False, "message": "没有这个区：" + sid}, 404)
            d["activeId"] = sid
            save_servers(d)
            return self._json({"ok": True, "activeId": sid, "servers": d["servers"]})
        if path == "/api/state":
            st = body.get("state") if isinstance(body.get("state"), dict) else body
            st = dict(st) if isinstance(st, dict) else {}
            try:
                client_rev = int(body.get("rev"))
            except Exception:
                client_rev = None
            with _wlock:
                cur = load_state()
                srv_rev = int(cur.get("rev") or 0)
                # 不带 rev 的请求来自"改造前的旧页面"（还缓存着上一轮的旧数据）：
                # 只要服务器已经有过一次带版本号的写入，就一律拒收 —— 否则旧标签页会把新一轮覆盖回去。
                if client_rev is None:
                    client_rev = 0 if srv_rev > 0 else srv_rev
                if client_rev < srv_rev:
                    # 页面拿的是旧版本（另一个标签页/设备已经改过）→ 拒收并把它最新的一份还回去
                    return self._json({"ok": False, "stale": True, "rev": srv_rev, "state": cur})
                st["rev"] = srv_rev + 1
                _write_state(st)
            return self._json({"ok": True, "saved": True, "rev": st["rev"]})
        if path == "/api/reset":
            scope = body.get("scope") or "state"
            with _wlock:
                srv_rev = int(load_state().get("rev") or 0)
                new = body.get("state") if isinstance(body.get("state"), dict) else {}
                new = dict(new) if scope != "all" else {}
                new["rev"] = srv_rev + 1
                _write_state(new)
            return self._json({"ok": True, "scope": scope, "rev": new["rev"]})
        return self._json({"ok": False, "message": "未知接口：" + path}, 404)


def _already_running(host, port):
    """该端口上是不是已经有一个「跑宝宝环助手」在跑（是 → 不要再起第二个实例）。"""
    try:
        with urllib.request.urlopen("http://%s:%d/api/health" % (host, port), timeout=1.5) as r:
            body = r.read().decode("utf-8", "ignore")
        return '"app"' in body and APP_ID in body
    except Exception:
        return False


def pick_port(host, port):
    for p in range(port, port + 20):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            s.bind((host, p))
            return p
        except OSError:
            continue
        finally:
            s.close()
    return port


def _fix_std_streams():
    """pythonw.exe 下 sys.stdout / sys.stderr 是 None，直接写会抛异常导致请求无响应。
    这里把丢失的输出重定向到 logs/app.log（没有就丢弃）。"""
    log_dir = os.path.join(HERE, "logs")
    for name in ("stdout", "stderr"):
        if getattr(sys, name) is None:
            try:
                os.makedirs(log_dir, exist_ok=True)
                f = open(os.path.join(log_dir, "app.log"), "a", encoding="utf-8", buffering=1)
                setattr(sys, name, f)
            except Exception:
                setattr(sys, name, open(os.devnull, "w"))


def main():
    _fix_std_streams()
    ap = argparse.ArgumentParser(description=APP_NAME)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=int(os.environ.get("MHXYTOOLS_PORT") or os.environ.get("PAOHUAN_PORT") or DEFAULT_PORT))
    ap.add_argument("--open", action="store_true")
    args = ap.parse_args()

    os.makedirs(DATA_DIR, exist_ok=True)
    # 单实例：端口上已经有一个本工具在跑 → 直接退出（以前会另起一个 7811 的实例，
    # 两个进程抢同一份 state.json，页面各看各的数据 =「不是最新的记录」）
    if _already_running(args.host, args.port):
        print("已在运行：http://%s:%d/ （不再重复启动）" % (args.host, args.port), flush=True)
        return
    port = pick_port(args.host, args.port)
    # 并发连接排队上限：socketserver 默认只有 5，页面一次并发几条请求（进门 meta + 轮询 + 静态资源）
    # 就会溢出 → Windows 直接回 ECONNREFUSED（实测 42 并发里有连接被拒）。调大 + 超时兜底。
    class _Server(ThreadingHTTPServer):
        daemon_threads = True
        request_queue_size = 128
        allow_reuse_address = True

    httpd = _Server((args.host, port), Handler)
    httpd.daemon_threads = True

    url = "http://127.0.0.1:%d/" % port
    print("=" * 56)
    print(" %s  v%s" % (APP_NAME, APP_VERSION))
    print(" 打开： %s" % url)
    print(" 数据： %s" % STATE_FILE)
    print(" 停止： Ctrl+C" % ())
    print("=" * 56, flush=True)

    # 预热藏宝阁子服务（后台线程，不挡主服务）：否则第一次点「藏宝阁查询」要现场等 Node 起来（≈1.3s）
    threading.Thread(target=lambda: _cbg_start(), daemon=True).start()

    if args.open:
        threading.Timer(1.0, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n再见。")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
