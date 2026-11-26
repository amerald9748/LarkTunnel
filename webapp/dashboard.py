# -*- coding: utf-8 -*-
"""
dashboard.py — 🏠 仪表盘: per-warehouse action reminders from 3.1 库存总表.
================================================================================

WHAT IT SHOWS (operator-specified 2026-10-23)
    One panel per 仓库供应商, listing the shipments in the 3.1 view
    「加西在仓无备注附件」 that need a coordinator's action:

      安排计划      no 派送计划 and the goods arrived (实际到仓时间) > 72 h ago
      库龄超期      no 派送计划 and the table's 库龄 > 48 h — 库龄 is the
                    post-unloading clock (starts once 实际板数 is filled), so
                    it is a separate, later-starting signal than arrival
      回收POD       a 预约时间 exists and it is already > 48 h in the past
      检查拆空板数   实际板数 still empty > 72 h after arrival

    Every row carries the identifying fields 客户批次号 · 柜号/AWB · 目的地路线 ·
    预计板数 · 箱数 · 库存异常 · 客户自单号 · 内部备注 plus the evidence the
    rules fired on (到仓 time, 库龄, 预约 time).

TWO CLOCKS
    在仓时长  = now − 实际到仓时间            (arrival clock; rules 安排计划 / 检查拆空板数)
    库龄      = the table's own formula, hours since unloading finished
               (rule 库龄超期, and the no-plan severity basis below). It is
               meaningful only once 实际板数 is filled; before that it is ignored.

SEVERITY 1..10 (10 = most urgent), monotone in waiting time
      has 派送计划 + 预约时间 → hours since 预约时间 on WAIT_LADDER_H
                                 (a future appointment = level 1)
      no 派送计划, unloaded    → 库龄 hours on AGE_LADDER_H   (operator's rule)
      no 派送计划, not unloaded→ 在仓时长 on AGE_LADDER_H     (库龄 not started yet)
      has 派送计划, no 预约时间 → same as the no-plan cases
    level = 1 + number of ladder thresholds already passed.

DATA FLOW (read-only towards Lark)
    fetch_items()        POST records/search with view_id — the view's own
                         filter applies server-side, 500 rows per page, ~5 s
                         for ~340 rows. 3.1 resolves via lark.table_id (env
                         aware; the dev copy has no such view → clear notice).
    refresh()            rebuilds the in-memory snapshot (single-flight).
    start_auto_refresh() daemon thread: first refresh at server start, then
                         every REFRESH_MINUTES (config.js dashboard.refreshMinutes).
    GET /api/dashboard   serves the cached snapshot (no Feishu I/O);
                         ?refresh=1 forces a rebuild.
"""
import time
import datetime
import threading

import lark_client as lark
import app_settings

VIEW_NAME_DEFAULT = "加西在仓无备注附件"
REFRESH_MINUTES_DEFAULT = 60
PAGE_SIZE = 500                      # Feishu search maximum

# ---- 3.1 columns the dashboard reads (names, matched exactly) --------------
F = {
    "arrived": "实际到仓时间",        # lookup of a datetime -> {"type":5,"value":[ms]}
    "plan": "派送计划",              # formula text; "" = no plan
    "appt": "预约时间",              # lookup datetime (ms) or None
    "actual": "实际板数",            # text; "" = not unloaded/counted ("转运中" counts as filled)
    "age": "库龄",                   # formula number: hours since unloading finished
    "age_status": "库期状态-多伦多用",  # formula text — reference only
    "warehouse": "仓库供应商",
    "batch": "客户批次号",
    "awb": "柜号/AWB",
    "route": "目的地路线",
    "estimated": "预计板数",
    "boxes": "箱数",
    "anomaly": "库存异常",           # multi-select -> list[str]
    "customer_ref": "客户自单号",
    "note": "内部备注",
}
# identifying columns shown on every alert row, in this order
SHOW = ["batch", "awb", "route", "estimated", "boxes", "anomaly", "customer_ref", "note"]

# ---- rules (hours) -----------------------------------------------------------
PLAN_AFTER_H = 72        # 安排计划: no 派送计划 and arrived longer ago than this
AGE_AFTER_H = 48         # 库龄超期: no 派送计划 and 库龄 (post-unloading) above this
AGE_ALERT_NEEDS_NO_PLAN = True   # False -> 库龄超期 fires even when a plan exists
POD_AFTER_H = 48         # 回收POD: 预约时间 further in the past than this
PALLETS_AFTER_H = 72     # 检查拆空板数: 实际板数 empty and arrived longer ago than this

# ---- severity ladders: level = 1 + thresholds (hours) already reached ------
AGE_LADDER_H = [48, 72, 96, 120, 144, 168, 216, 264, 336]    # no plan: 库龄 (or 在仓 before unloading)
WAIT_LADDER_H = [24, 48, 72, 96, 120, 168, 216, 264, 336]    # with plan: hours since 预约时间

# rows whose 库存异常 contains any of these are left off the dashboard entirely
# (operator-specified 2026-10-23: held / returned goods are not actionable)
EXCLUDE_ANOMALIES = {"扣货拦截", "扣货拦截-内部", "客户退货"}
# rows carrying any of these 库存异常 tags always appear (alert 加急处理) at
# severity 10 (operator-specified 2026-10-23)
URGENT_ANOMALIES = {"解除扣货", "加急出库", "内循环-内部"}
# ...except that these tags count as SETTLED (no 加急处理 reminder) once the
# row has a 派送计划 whose 预约时间 is still in the future (operator-specified
# 2026-11-25; 加急出库 added the same day). Reminder returns once that
# 预约时间 has passed.
SETTLED_BY_FUTURE_PLAN = {"解除扣货", "内循环-内部", "加急出库"}

ALERTS = {"urgent": "加急处理", "plan": "安排计划", "age": f"库龄超{AGE_AFTER_H // 24}天",
          "pod": "回收POD", "pallets": "检查拆空板数"}


# ===========================================================================
# value coercion (search-API shapes)
# ===========================================================================
def _ms(v):
    """Epoch ms out of {"type":5,"value":[ms]} / [ms] / ms."""
    if isinstance(v, dict) and "value" in v:
        v = v["value"]
    if isinstance(v, list):
        v = v[0] if v else None
    try:
        n = int(v)
    except (TypeError, ValueError):
        return None
    return n if n > 0 else None


def _num(v):
    return lark.num_of(v)


def _text(v):
    """Text for display: segments / wrapped formula / multi-select list."""
    if isinstance(v, dict) and "value" in v:
        v = v["value"]
    if isinstance(v, list) and v and all(isinstance(x, str) for x in v):
        return "、".join(x.strip() for x in v if x.strip())
    return lark.flat_text(v)


def _disp(key, v):
    if key in ("estimated", "boxes"):
        n = _num(v)
        if n is None:
            return _text(v)
        return str(int(n)) if float(n).is_integer() else ("%g" % n)
    return _text(v)


def _fmt(ms, now_ms=None):
    """'MM-DD HH:MM' in the app timezone; the year is added when it differs
    from the current one (the view holds rows more than a year old)."""
    try:
        dt = datetime.datetime.fromtimestamp(ms / 1000, lark.TZ)
        now = datetime.datetime.fromtimestamp((now_ms or time.time() * 1000) / 1000, lark.TZ)
        return dt.strftime("%Y-%m-%d %H:%M" if dt.year != now.year else "%m-%d %H:%M")
    except Exception:
        return ""


def _clock(ts):
    try:
        return datetime.datetime.fromtimestamp(ts, lark.TZ).strftime("%H:%M")
    except Exception:
        return ""


# ===========================================================================
# rules
# ===========================================================================
def _ladder(thresholds, hours):
    if hours is None:
        return 1
    return min(10, 1 + sum(1 for t in thresholds if hours >= t))


def severity(hours_in_wh, has_plan, hours_since_appt, age_h=None, unloaded=False):
    """(level, basis) — basis: 'wait' | 'age_field' | 'arrival'."""
    if has_plan and hours_since_appt is not None:
        return _ladder(WAIT_LADDER_H, hours_since_appt), "wait"
    if unloaded and age_h is not None:
        return _ladder(AGE_LADDER_H, age_h), "age_field"
    return _ladder(AGE_LADDER_H, hours_in_wh), "arrival"


def evaluate(record, now_ms):
    """One 3.1 record -> alert row dict, or None when nothing is due."""
    f = record.get("fields") or {}
    arrived = _ms(f.get(F["arrived"]))
    hours = (now_ms - arrived) / 3.6e6 if arrived else None        # arrival clock
    age_h = _num(f.get(F["age"]))                                    # post-unloading clock
    plan_text = _text(f.get(F["plan"]))
    has_plan = bool(plan_text)
    appt = _ms(f.get(F["appt"]))
    since_appt = (now_ms - appt) / 3.6e6 if appt else None
    actual = _text(f.get(F["actual"]))
    unloaded = bool(actual)

    alerts = []
    if not has_plan and hours is not None and hours > PLAN_AFTER_H:
        alerts.append("plan")
    if (unloaded and age_h is not None and age_h > AGE_AFTER_H
            and (not has_plan or not AGE_ALERT_NEEDS_NO_PLAN)):
        alerts.append("age")
    if appt and since_appt > POD_AFTER_H:
        alerts.append("pod")
    if not unloaded and hours is not None and hours > PALLETS_AFTER_H:
        alerts.append("pallets")
    urgent_tags = _tags(f) & URGENT_ANOMALIES
    if has_plan and appt and appt > now_ms:          # plan in the future
        urgent_tags -= SETTLED_BY_FUTURE_PLAN
    if urgent_tags:
        alerts.insert(0, "urgent")
    if not alerts:
        return None

    level, basis = severity(hours, has_plan, since_appt, age_h, unloaded)
    urgent = sorted(urgent_tags)
    if urgent:
        level, basis = 10, "tag"
    return {
        "record_id": record.get("record_id"),
        "warehouse": _text(f.get(F["warehouse"])) or "（未填仓库）",
        "severity": level,
        "alerts": alerts,
        "basis": {
            "severity_from": basis,
            "urgent_tags": urgent,
            "hours": round(hours, 1) if hours is not None else None,
            "arrived": arrived, "arrived_text": _fmt(arrived, now_ms) if arrived else "",
            "age_h": round(age_h, 1) if age_h is not None else None,
            "unloaded": unloaded,
            "age_status": _text(f.get(F["age_status"])).strip(),
            "has_plan": has_plan, "plan_text": plan_text,
            "appt": appt, "appt_text": _fmt(appt, now_ms) if appt else "",
            "since_appt_h": round(since_appt, 1) if since_appt is not None else None,
            "actual": actual,
        },
        "fields": {F[k]: _disp(k, f.get(F[k])) for k in SHOW},
    }


def _tags(fields):
    """库存异常 as a set of option names."""
    v = fields.get(F["anomaly"])
    if isinstance(v, dict) and "value" in v:
        v = v["value"]
    tags = {x.strip() for x in v if isinstance(x, str)} if isinstance(v, list) else set()
    if not tags:
        tags = {t.strip() for t in _text(v).replace("，", "、").replace(",", "、").split("、")}
    return {t for t in tags if t}


def _excluded(fields):
    return bool(_tags(fields) & EXCLUDE_ANOMALIES)


def build_snapshot(items, now_ms, meta=None):
    by_wh, totals, excluded = {}, {}, 0
    for it in items:
        if _excluded(it.get("fields") or {}):
            excluded += 1
            continue
        wh = _text((it.get("fields") or {}).get(F["warehouse"])) or "（未填仓库）"
        totals[wh] = totals.get(wh, 0) + 1
        row = evaluate(it, now_ms)
        if row:
            by_wh.setdefault(wh, []).append(row)
    warehouses = []
    for wh, rows in by_wh.items():
        rows.sort(key=lambda r: (-r["severity"], -(r["basis"]["hours"] or 0),
                                 r["fields"].get(F["awb"], "")))
        counts = {k: sum(1 for r in rows if k in r["alerts"]) for k in ALERTS}
        warehouses.append({"name": wh, "records": totals.get(wh, 0), "rows": rows,
                           "counts": counts, "max_severity": max(r["severity"] for r in rows)})
    warehouses.sort(key=lambda w: (-w["max_severity"], -len(w["rows"]), w["name"]))
    quiet = sorted(wh for wh in totals if wh not in by_wh)
    summary = {
        "records": len(items) - excluded,
        "excluded": excluded, "excluded_tags": sorted(EXCLUDE_ANOMALIES),
        "alert_rows": sum(len(w["rows"]) for w in warehouses),
        "counts": {k: sum(w["counts"][k] for w in warehouses) for k in ALERTS},
        "max_severity": max([w["max_severity"] for w in warehouses] or [0]),
        "warehouses": len(warehouses), "quiet": quiet,
    }
    gen = datetime.datetime.fromtimestamp(now_ms / 1000, lark.TZ)
    return {"generated": now_ms / 1000, "generated_text": gen.strftime("%Y-%m-%d %H:%M"),
            "tz": lark.tz_label(), "meta": meta or {}, "warehouses": warehouses,
            "summary": summary, "alerts": ALERTS,
            "urgent_tags": sorted(URGENT_ANOMALIES), "excluded_tags": sorted(EXCLUDE_ANOMALIES),
            "rules": {"plan_after_h": PLAN_AFTER_H, "age_after_h": AGE_AFTER_H,
                      "age_needs_no_plan": AGE_ALERT_NEEDS_NO_PLAN,
                      "pod_after_h": POD_AFTER_H, "pallets_after_h": PALLETS_AFTER_H,
                      "age_ladder_h": AGE_LADDER_H, "wait_ladder_h": WAIT_LADDER_H}}


# ===========================================================================
# fetch (READ ONLY)
# ===========================================================================
def _cfg():
    d = lark.config_values().get("dashboard") or {}
    try:
        minutes = max(5, int(d.get("refreshMinutes") or REFRESH_MINUTES_DEFAULT))
    except ValueError:
        minutes = REFRESH_MINUTES_DEFAULT
    return {"view": (d.get("view") or VIEW_NAME_DEFAULT).strip(), "refresh_minutes": minutes}


def view_id(table, name):
    for v in lark.list_views(table):
        if (v.get("view_name") or "").strip() == name:
            return v["view_id"]
    return None


def fetch_items():
    """All records of the configured 3.1 view -> (items, meta)."""
    cfg = _cfg()
    table = lark.table_id("3.1")
    vid = view_id(table, cfg["view"])
    if not vid:
        raise lark.LarkError(f"3.1 表（{table}，{lark.env()} 环境）中找不到视图「{cfg['view']}」")
    base = lark.config_values()["base_token"]
    payload = {"automatic_fields": False, "view_id": vid,
               "field_names": sorted(set(F.values()))}
    items, pt, t0 = [], None, time.time()
    while True:
        q = {"page_size": PAGE_SIZE}
        if pt:
            q["page_token"] = pt
        d = lark._api("POST", f"/open-apis/bitable/v1/apps/{base}/tables/{table}/records/search",
                      payload=payload, query=q)
        items.extend(d.get("items", []))
        if not d.get("has_more"):
            break
        pt = d.get("page_token")
    return items, {"table": table, "view_id": vid, "view_name": cfg["view"],
                   "env": lark.env(), "fetch_s": round(time.time() - t0, 1)}


# ===========================================================================
# cache + auto refresh
# ===========================================================================
_run = threading.Lock()
_state = {"snapshot": None, "error": None, "error_at": 0.0, "fetched_at": 0.0,
          "refreshing": False, "next_at": 0.0, "elapsed": 0.0}


def get():
    """Public view of the cache (no I/O)."""
    return {"snapshot": _state["snapshot"], "error": _state["error"],
            "error_at": _state["error_at"], "fetched_at": _state["fetched_at"],
            "refreshing": _state["refreshing"], "next_at": _state["next_at"],
            "next_at_text": _clock(_state["next_at"]) if _state["next_at"] else "",
            "fetched_at_text": _clock(_state["fetched_at"]) if _state["fetched_at"] else "",
            "elapsed": _state["elapsed"], "refresh_minutes": _cfg()["refresh_minutes"]}


def refresh(force=False):
    """Rebuild the snapshot. Single-flight: a concurrent caller waits for the
    in-flight rebuild and reuses it (unless the result is stale)."""
    with _run:
        if not force and _state["snapshot"] and time.time() - _state["fetched_at"] < 5:
            return get()
        _state["refreshing"] = True
        t0 = time.time()
        try:
            items, meta = fetch_items()
            snap = build_snapshot(items, time.time() * 1000, meta)
            _state.update(snapshot=snap, error=None, fetched_at=time.time())
        except Exception as e:            # keep the last good snapshot, show the error
            _state.update(error=str(e), error_at=time.time())
        finally:
            _state["refreshing"] = False
            _state["elapsed"] = round(time.time() - t0, 1)
            _state["next_at"] = time.time() + _cfg()["refresh_minutes"] * 60
    return get()


def _should_run():
    """Only pull data when this installation can and may: credentials exist
    and (team mode) this person's 授权 is on."""
    try:
        if not app_settings.credential_status()["configured"]:
            return False
        import access_control
        return bool(access_control.status().get("ok"))
    except Exception:
        return False


def start_auto_refresh():
    """Startup refresh + periodic rebuild in a daemon thread (idempotent)."""
    if _state.get("thread"):
        return
    minutes = _cfg()["refresh_minutes"]

    def loop():
        while True:
            try:
                if _should_run():
                    refresh(force=True)
                else:
                    _state["next_at"] = time.time() + 60     # retry soon once allowed
            except Exception:
                pass
            # sleep in short steps so a changed cadence / early retry recovers
            wake = _state["next_at"] or (time.time() + minutes * 60)
            while time.time() < wake:
                time.sleep(min(30, max(1, wake - time.time())))

    t = threading.Thread(target=loop, name="dashboard-refresh", daemon=True)
    _state["thread"] = t
    t.start()
    return t
