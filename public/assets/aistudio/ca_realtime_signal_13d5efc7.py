# -*- coding: utf-8 -*-
"""
ca_realtime_signal.py
----------------------
Module bổ sung cho x-call-monitor.py: xử lý REALTIME phần "CA được nhiều
tài khoản X gọi" thay vì chỉ thấy được sau khi lượt chạy kết thúc.

Gồm 2 phần:
  1. RollingCAIndex  — index CA -> các lần gọi trong 1 cửa sổ trượt,
     phân loại tight/wide-spread, gộp cụm tài khoản hay "đi cùng nhau".
  2. evaluate_case_gates — cổng lọc MC 35K-250K / tuổi mint 6h-7 ngày /
     holder tối thiểu 450 (cộng thêm vào các cổng cũ, không thay thế).

Cách tích hợp vào bot hiện tại:
  - Mỗi khi bot parse xong 1 case mới (ngay sau bước đọc bài X + đối
    chiếu Debot.ai, TRƯỚC khi ghi vào file markdown batch), gọi:

        case = CaseEvent(ca=..., token=..., account=..., ts=...,
                         mc=..., lp=..., mint_age_min=..., delay_min=...,
                         holder=...,  # None nếu bot CHƯA đọc field này
                         status=..., score=..., x_link=..., debot_link=...)
        result = index.add_case(case)
        if result.is_alert:
            send_realtime(format_alert(result))   # webhook/telegram/log riêng

  - Khởi tạo 1 lần khi bot start:
        index = RollingCAIndex(persist_path="/home/user/x-call-monitor/ca_index_state.json")
    persist_path PHẢI nằm trong cùng thư mục được backup bền (giống thư
    mục bot) — không thì mỗi lần restore sẽ mất sạch lịch sử đối chiếu.
"""

from __future__ import annotations

import json
import os
import re
import sys
from dataclasses import dataclass, asdict
from datetime import datetime, timedelta, timezone
from collections import defaultdict
from typing import Optional


# ----------------------------------------------------------------------
# 1. Dữ liệu 1 case
# ----------------------------------------------------------------------

@dataclass
class CaseEvent:
    ca: str                         # địa chỉ contract — KHÓA DUY NHẤT, không dùng token name
    token: str
    account: str                    # không kèm "@"
    ts: datetime                    # thời điểm bài X được đăng (phải có tzinfo, dùng UTC)
    mc: Optional[float] = None
    lp: Optional[float] = None
    mint_age_min: Optional[float] = None
    delay_min: Optional[float] = None
    holder: Optional[int] = None    # None = bot chưa đọc field này (xem docstring trên)
    status: Optional[str] = None    # candidate / incomplete / reject (nhãn cũ, nếu có)
    score: Optional[float] = None
    x_link: Optional[str] = None
    debot_link: Optional[str] = None

    def to_json(self) -> dict:
        d = asdict(self)
        d["ts"] = self.ts.isoformat()
        return d

    @staticmethod
    def from_json(d: dict) -> "CaseEvent":
        d = dict(d)
        d["ts"] = datetime.fromisoformat(d["ts"])
        return CaseEvent(**d)


# ----------------------------------------------------------------------
# 2. Cổng lọc MC / tuổi mint / holder (cộng thêm vào cổng cũ)
# ----------------------------------------------------------------------

MC_LO, MC_HI = 35_000.0, 250_000.0
AGE_LO_MIN, AGE_HI_MIN = 6 * 60, 7 * 24 * 60           # 6h .. 7 ngày, tính bằng phút
HOLDER_MIN = 450


def passes_mc(mc: Optional[float]) -> Optional[bool]:
    if mc is None:
        return None
    return MC_LO <= mc <= MC_HI


def passes_age(age_min: Optional[float]) -> Optional[bool]:
    if age_min is None:
        return None
    return AGE_LO_MIN <= age_min <= AGE_HI_MIN


def passes_holder(holder: Optional[int]) -> Optional[bool]:
    if holder is None:
        return None
    return holder >= HOLDER_MIN


def evaluate_case_gates(case: CaseEvent) -> dict:
    """True/False/None (None = thiếu dữ liệu, chưa chấm được — giữ đúng
    tinh thần 'incomplete' đã dùng trong hệ thống cũ)."""
    g = {
        "mc_ok": passes_mc(case.mc),
        "age_ok": passes_age(case.mint_age_min),
        "holder_ok": passes_holder(case.holder),
    }
    vals = [v for v in g.values() if v is not None]
    if any(v is False for v in g.values()):
        g["overall"] = "reject"
    elif len(vals) < 3:
        g["overall"] = "incomplete"          # thiếu ít nhất 1 trong 3 field
    else:
        g["overall"] = "candidate"
    return g


# ----------------------------------------------------------------------
# 3. Rolling index theo CA + phân loại tight/wide-spread
# ----------------------------------------------------------------------

@dataclass
class SignalResult:
    ca: str
    token: str
    raw_distinct_accounts: list
    effective_independent_sources: list   # sau khi gộp cụm "hay đi cùng nhau"
    spread_minutes: float
    tier: str                              # single_account / co_blast / borderline / independent_confirmation
    gates: dict
    latest_case: CaseEvent
    is_alert: bool = False


class RollingCAIndex:
    def __init__(self,
                 window_minutes: int = 90,
                 tight_minutes: int = 5,
                 wide_minutes: int = 15,
                 min_distinct_for_alert: int = 2,
                 cluster_min_cooccur: int = 3,
                 persist_path: Optional[str] = None):
        self.window = timedelta(minutes=window_minutes)
        self.tight = timedelta(minutes=tight_minutes)
        self.wide = timedelta(minutes=wide_minutes)
        self.min_distinct_for_alert = min_distinct_for_alert
        self.cluster_min_cooccur = cluster_min_cooccur
        self.persist_path = persist_path

        self._by_ca: dict[str, list[CaseEvent]] = defaultdict(list)
        # frozenset({accA,accB}) -> set các CA KHÁC NHAU từng thấy 2 ví này đi cùng
        # nhau trong khung ngắn. Đếm theo SỐ CA, không phải số lần add_case, vì 1 CA
        # có thể có nhiều reading (re-chấm điểm) -> nếu đếm theo lượt gọi sẽ bị gộp
        # cụm sai chỉ sau đúng 1 CA có nhiều reading.
        self._pair_tight_cas: dict[frozenset, set] = defaultdict(set)
        self._alerted_ca: set[str] = set()

        if persist_path and os.path.exists(persist_path):
            self._load()

    # ---- core ----

    def add_case(self, case: CaseEvent) -> SignalResult:
        ca = case.ca
        self._prune(ca, case.ts)
        self._by_ca[ca].append(case)
        events = sorted(self._by_ca[ca], key=lambda c: c.ts)

        distinct_accounts = sorted({c.account for c in events})
        times = [c.ts for c in events]
        spread = (max(times) - min(times)) if len(times) > 1 else timedelta(0)

        if spread <= self.tight and len(distinct_accounts) >= 2:
            for i in range(len(distinct_accounts)):
                for j in range(i + 1, len(distinct_accounts)):
                    pair = frozenset((distinct_accounts[i], distinct_accounts[j]))
                    self._pair_tight_cas[pair].add(ca)   # thêm vào set, không +1 vô hạn

        effective = self._collapse_clusters(distinct_accounts)
        tier = self._classify(spread, len(distinct_accounts))
        gates = evaluate_case_gates(case)

        result = SignalResult(
            ca=ca,
            token=case.token,
            raw_distinct_accounts=distinct_accounts,
            effective_independent_sources=effective,
            spread_minutes=spread.total_seconds() / 60,
            tier=tier,
            gates=gates,
            latest_case=case,
        )

        if (len(effective) >= self.min_distinct_for_alert
                and tier != "co_blast"
                and ca not in self._alerted_ca):
            result.is_alert = True
            self._alerted_ca.add(ca)

        if self.persist_path:
            self._save()
        return result

    def _prune(self, ca: str, now: datetime) -> None:
        cutoff = now - self.window
        self._by_ca[ca] = [c for c in self._by_ca[ca] if c.ts >= cutoff]

    def _classify(self, spread: timedelta, n_accounts: int) -> str:
        if n_accounts < 2:
            return "single_account"
        if spread <= self.tight:
            return "co_blast"                   # nghi nhiều bot cùng bắt 1 mint, không tính độc lập
        if spread >= self.wide:
            return "independent_confirmation"   # đáng tin nhất
        return "borderline"

    def _collapse_clusters(self, distinct_accounts: list) -> list:
        """Union-Find: 2 tài khoản từng bị ghi nhận 'đi cùng nhau trong
        khung ngắn' >= cluster_min_cooccur lần thì gộp thành 1 nguồn."""
        parent = {a: a for a in distinct_accounts}

        def find(a):
            while parent[a] != a:
                parent[a] = parent[parent[a]]
                a = parent[a]
            return a

        def union(a, b):
            ra, rb = find(a), find(b)
            if ra != rb:
                parent[ra] = rb

        for i in range(len(distinct_accounts)):
            for j in range(i + 1, len(distinct_accounts)):
                pair = frozenset((distinct_accounts[i], distinct_accounts[j]))
                if len(self._pair_tight_cas[pair]) >= self.cluster_min_cooccur:
                    union(distinct_accounts[i], distinct_accounts[j])

        return sorted({find(a) for a in distinct_accounts})

    # ---- persistence (để sống qua restart / restore backup) ----

    def _save(self) -> None:
        data = {
            "by_ca": {ca: [c.to_json() for c in evs] for ca, evs in self._by_ca.items()},
            "pair_tight_cas": {"|".join(sorted(k)): sorted(v) for k, v in self._pair_tight_cas.items()},
            "alerted_ca": sorted(self._alerted_ca),
        }
        tmp = self.persist_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)
        os.replace(tmp, self.persist_path)   # ghi atomic, tránh hỏng file nếu crash giữa chừng

    def _load(self) -> None:
        with open(self.persist_path, encoding="utf-8") as f:
            data = json.load(f)
        self._by_ca = defaultdict(list, {
            ca: [CaseEvent.from_json(c) for c in evs] for ca, evs in data.get("by_ca", {}).items()
        })
        self._pair_tight_cas = defaultdict(set, {
            frozenset(k.split("|")): set(v) for k, v in data.get("pair_tight_cas", {}).items()
        })
        self._alerted_ca = set(data.get("alerted_ca", []))


# ----------------------------------------------------------------------
# 4. Format cảnh báo realtime (console / log / webhook)
# ----------------------------------------------------------------------

def format_alert(r: SignalResult) -> str:
    gate = r.gates["overall"]
    tier_vn = {
        "co_blast": "nghi cùng nguồn (bị chặn, không alert)",
        "borderline": "chưa rõ ràng",
        "independent_confirmation": "xác nhận độc lập",
        "single_account": "1 tài khoản",
    }[r.tier]
    return (
        f"[MULTI-CALL] {r.token} ({r.ca[:10]}...)\n"
        f"  {len(r.raw_distinct_accounts)} tài khoản gọi, "
        f"{len(r.effective_independent_sources)} nguồn độc lập sau khi gộp cụm "
        f"(spread {r.spread_minutes:.1f} phút — {tier_vn})\n"
        f"  tài khoản: {', '.join(r.raw_distinct_accounts)}\n"
        f"  cổng MC/tuổi/holder: {gate} "
        f"(mc_ok={r.gates['mc_ok']}, age_ok={r.gates['age_ok']}, holder_ok={r.gates['holder_ok']})"
    )


# ----------------------------------------------------------------------
# 5. Đọc lại 1 file case-log markdown đã có (để test / replay quá khứ)
# ----------------------------------------------------------------------

_CASE_RE = re.compile(
    r"- \*\*\[(?P<status>\w+) (?P<score>[\d.]+)\]\*\* · (?P<token>[^·]+) · "
    r"@(?P<account>\S+) · (?P<ts>[\d\-T:Z]+) — (?P<rest>[^\n]+)\n"
    r"\s*- bài X: (?P<xlink>\S+)\n"
    r"\s*- token Debot: (?P<debotlink>\S+)"
)
_NUM_RE = lambda label: re.compile(label + r" \$(-?[\d,.]+)([KM]?)")


def _parse_money(rest: str, label: str) -> Optional[float]:
    m = _NUM_RE(label).search(rest)
    if not m:
        return None
    num = float(m.group(1).replace(",", ""))
    mult = {"K": 1_000, "M": 1_000_000, "": 1}[m.group(2)]
    return num * mult


def load_cases_from_markdown(path: str) -> list[CaseEvent]:
    """Parse file case-log .md (định dạng x-call-monitor hiện tại) thành
    danh sách CaseEvent theo đúng thứ tự thời gian — dùng để replay/test,
    hoặc chạy lại phân tích trên các lượt chạy cũ."""
    with open(path, encoding="utf-8") as f:
        text = f.read()

    seen = set()   # file gốc có thể liệt kê 1 case ở 2 mục khác nhau -> khử trùng
    cases = []
    for m in _CASE_RE.finditer(text):
        d = m.groupdict()
        ca_m = re.search(r"/solana/(\S+)$", d["debotlink"])
        ca = ca_m.group(1) if ca_m else d["debotlink"]
        age_m = re.search(r"tuổi mint ([\d.]+)p", d["rest"])
        delay_m = re.search(r"delay ([\d.]+)p", d["rest"])
        ts = datetime.fromisoformat(d["ts"].replace("Z", "+00:00"))

        key = (ca, d["account"], ts, d["status"], d["score"])
        if key in seen:
            continue
        seen.add(key)

        cases.append(CaseEvent(
            ca=ca,
            token=d["token"].strip(),
            account=d["account"].strip(),
            ts=ts,
            mc=_parse_money(d["rest"], "MC"),
            lp=_parse_money(d["rest"], "LP"),
            mint_age_min=float(age_m.group(1)) if age_m else None,
            delay_min=float(delay_m.group(1)) if delay_m else None,
            holder=None,   # bot hiện chưa ghi field này — xem docstring đầu file
            status=d["status"],
            score=float(d["score"]),
            x_link=d["xlink"],
            debot_link=d["debotlink"],
        ))

    cases.sort(key=lambda c: c.ts)
    return cases


# ----------------------------------------------------------------------
# 6. Demo / self-test
# ----------------------------------------------------------------------

if __name__ == "__main__":
    md_path = sys.argv[1] if len(sys.argv) > 1 else None
    index = RollingCAIndex(persist_path=None)   # demo: không lưu state ra đĩa

    if md_path and os.path.exists(md_path):
        cases = load_cases_from_markdown(md_path)
        print(f"Đã nạp {len(cases)} case từ {md_path}, replay theo thứ tự thời gian...\n")
    else:
        # vài case mẫu tối thiểu để chứng minh pipeline chạy được
        base = datetime(2026, 12, 6, 16, 26, 39, tzinfo=timezone.utc)
        cases = [
            CaseEvent(ca="CA_DEMO_1", token="DEMO", account="acc_a", ts=base, mc=60_000, mint_age_min=400),
            CaseEvent(ca="CA_DEMO_1", token="DEMO", account="acc_b", ts=base + timedelta(minutes=2), mc=61_000, mint_age_min=402),
            CaseEvent(ca="CA_DEMO_1", token="DEMO", account="acc_c", ts=base + timedelta(minutes=25), mc=62_000, mint_age_min=425),
        ]

    n_alerts = 0
    for case in cases:
        result = index.add_case(case)
        if result.is_alert:
            n_alerts += 1
            print(format_alert(result))
            print()

    print(f"--- Tổng: {len(cases)} case, {n_alerts} alert đa-tài-khoản bắn ra ---")
