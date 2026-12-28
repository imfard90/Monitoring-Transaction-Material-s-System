#!/usr/bin/env python3
"""Sync SN NTE/ONT inventory and deduplicated regional logs from SCMT API to PostgreSQL.

Requires env vars:
  DATABASE_URL       PostgreSQL connection string
  SCMT_BEARER_TOKEN  Active Bearer JWT for https://api-item-mgt-scm.telkom.co.id

Usage:
  python3 scripts/sync-scmt-nte.py               # Incremental delta sync (new/changed SNs)
  python3 scripts/sync-scmt-nte.py --full-enrich # Enrich all enabled WH + existing non-WH SNs
"""

from __future__ import annotations

import argparse
import concurrent.futures
import http.client
import json
import os
import re
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid
from typing import Any

API_BASE = os.environ.get("SCMT_API_BASE", "https://api-item-mgt-scm.telkom.co.id").rstrip("/")
SCMT_ORIGIN = "https://newscmt-nte.telkom.co.id"
SCMT_USER_AGENT = os.environ.get(
    "SCMT_USER_AGENT",
    (
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
)
_PARSED_BASE = urllib.parse.urlsplit(API_BASE)
_BASE_PATH = _PARSED_BASE.path.rstrip("/")
_THREAD_LOCAL = threading.local()
LOCAL_EXTRA_WH_CODES: dict[str, str] = {}
EXIT_OK = 0
EXIT_ERROR = 1
EXIT_AUTH_EXPIRED = 2


class ScmtAuthError(RuntimeError):
    """Raised when SCMT API rejects the Bearer Tokenx (HTTP 401/403)."""

    def __init__(self, status_code: int, path: str) -> None:
        self.status_code = status_code
        self.path = path
        super().__init__(f"SCMT auth error HTTP {status_code} on {path}")


def sql_str(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def dollar_quote_json(obj: Any, prefix: str = "SCMT") -> str:
    raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    tag = f"{prefix}_{uuid.uuid4().hex[:8]}"
    while f"${tag}$" in raw:
        tag += "X"
    return f"${tag}${raw}${tag}$::jsonb"


def run_psql(db_url: str, sql: str, tuples_only: bool = False) -> str:
    cmd = ["psql", db_url, "-v", "ON_ERROR_STOP=1"]
    if tuples_only:
        cmd.extend(["-At", "-F", "\t"])
    else:
        cmd.append("--single-transaction")
    cmd.extend(["-f", "-"])
    proc = subprocess.run(cmd, input=sql, text=True, capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(f"psql failed (rc={proc.returncode}):\n{proc.stderr}\n{proc.stdout}")
    return proc.stdout


def emit_result_line(payload: dict[str, Any]) -> None:
    print("__SCMT_SYNC_RESULT__:" + json.dumps(payload, ensure_ascii=False), flush=True)


def record_failure_in_db(
    db_url: str,
    sync_mode: str,
    triggered_by: str,
    error_code: str,
    error_message: str,
) -> None:
    sql = (
        "CALL nte_inventory.sp_record_scmt_sync_failure("
        f"{sql_str(sync_mode[:20])}, "
        f"{sql_str(triggered_by[:50])}, "
        f"{sql_str(error_code[:40])}, "
        f"{sql_str(error_message[:500])}"
        ");"
    )
    run_psql(db_url, sql, tuples_only=True)


def _get_thread_conn() -> http.client.HTTPConnection | http.client.HTTPSConnection:
    conn = getattr(_THREAD_LOCAL, "conn", None)
    if conn is None:
        if _PARSED_BASE.scheme == "http":
            conn = http.client.HTTPConnection(
                _PARSED_BASE.hostname or "",
                _PARSED_BASE.port or 80,
                timeout=30,
            )
        else:
            conn = http.client.HTTPSConnection(
                _PARSED_BASE.hostname or "",
                _PARSED_BASE.port or 443,
                timeout=30,
            )
        _THREAD_LOCAL.conn = conn
    return conn


def _reset_thread_conn() -> None:
    conn = getattr(_THREAD_LOCAL, "conn", None)
    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass
        _THREAD_LOCAL.conn = None


def build_scmt_headers(token: str, *, use_keep_alive: bool = True) -> dict[str, str]:
    """Build SCMT API headers including User-Agent required by upstream WAF."""
    return {
        "Accept": "application/json, text/plain, */*",
        "Authorization": f"Bearer {token}",
        "Origin": SCMT_ORIGIN,
        "Referer": f"{SCMT_ORIGIN}/",
        "User-Agent": SCMT_USER_AGENT,
        "Connection": "keep-alive" if use_keep_alive else "close",
    }


def http_get_json(path: str, token: str, retries: int = 3) -> dict[str, Any]:
    req_path = f"{_BASE_PATH}{path}" if _BASE_PATH else path
    last_err: Exception | None = None
    for attempt in range(retries):
        use_keep_alive = attempt == 0
        headers = build_scmt_headers(token, use_keep_alive=use_keep_alive)
        try:
            conn = _get_thread_conn()
            conn.request("GET", req_path, headers=headers)
            resp = conn.getresponse()
            raw_bytes = resp.read()
            status = resp.status
            if not use_keep_alive or resp.will_close:
                _reset_thread_conn()
            if status == 422:
                return {"body": [], "_http_status": 422}
            if status in (401, 403):
                raise ScmtAuthError(status, path)
            if status >= 400:
                raise RuntimeError(f"HTTP {status} on {path}")
            data = json.loads(raw_bytes.decode("utf-8", errors="replace"))
            if isinstance(data, dict):
                data.pop("token", None)
                return data
            return {"body": data}
        except ScmtAuthError:
            _reset_thread_conn()
            raise
        except Exception as e:
            _reset_thread_conn()
            last_err = e
        time.sleep(0.35 * (attempt + 1))
    raise RuntimeError(f"SCMT GET failed on {path}: {last_err!r}")


def split_party(val: Any) -> tuple[str | None, str | None]:
    if not val:
        return None, None
    s = str(val).strip()
    if s in ("", "-"):
        return None, None
    code, sep, name = s.partition(" - ")
    if not sep:
        return (code.strip()[:80] or None), None
    c = code.strip()
    n = name.strip()
    return (c[:80] if c and c != "-" else None), (n[:150] if n and n != "-" else None)


def infer_item_type(desc: str) -> str:
    upper = desc.upper()
    if upper.startswith("ONT") or "FH AN " in upper:
        return "ONT"
    if upper.startswith("SETTOPBOX") or "STB" in upper:
        return "STB"
    if upper.startswith("L2SW"):
        return "L2SW"
    if upper.startswith("SFP"):
        return "SFP"
    if upper.startswith("AP_MESH") or upper.startswith("PLC") or upper.startswith("WIFI") or upper.startswith("IP_"):
        return "ADD ON"
    if upper.startswith("AP_"):
        return "ACCESS POINT (AP)"
    return "NTE"


def infer_merek(desc: str, brand: str | None) -> str:
    if brand and brand.strip():
        return brand.strip()[:30]
    upper = desc.upper()
    for m in ("FIBERHOME", "HUAWEI", "ZTE", "NOKIA", "CISCO", "TP LINK", "EDIMAX", "ICODE"):
        if m in upper:
            return m
    return "UNKNOWN"


def infer_type_sn(desc: str, merek: str) -> str:
    parts = desc.split("_", 2)
    if len(parts) == 3:
        return parts[2][:50]
    return desc[:50]


def resolve_scope_and_last_wh(
    loc_type: str,
    inv_status: str,
    cur_address: str | None,
    loc_code: str | None,
    loc_desc: str | None,
    lb: list[dict[str, Any]],
    enabled_code_to_addr: dict[str, str],
) -> tuple[bool, str, str | None, str | None, str | None]:
    """Determine whether an SN belongs in scope (11 Lamongan/TIF+CCAN locations) or is quarantined."""
    clean_loc_code = (loc_code or "").strip()[:80] or None
    clean_loc_desc = (loc_desc or "").strip()[:150] or None

    if cur_address is not None:
        return True, "IN_WAREHOUSE", cur_address, None, None

    if loc_type == "WAREHOUSE":
        if inv_status in ("ONDELIVERY", "ONDELIVERY REFURBISHED"):
            for lr in lb:
                ast = lr.get("location_source_type")
                dst = lr.get("location_destination_type")
                if ast != "WAREHOUSE" and dst != "WAREHOUSE":
                    continue
                tc, _ = split_party(lr.get("tujuan"))
                if dst == "WAREHOUSE" and tc in enabled_code_to_addr:
                    return True, "IN_WAREHOUSE", enabled_code_to_addr[tc], None, None
                break
        return False, "QUARANTINED", None, clean_loc_code, clean_loc_desc

    # For TECHNICIAN / CUSTOMER: inspect only the MOST RECENT warehouse transaction in /log/{sn}
    for lr in lb:
        ast = lr.get("location_source_type")
        dst = lr.get("location_destination_type")
        if ast != "WAREHOUSE" and dst != "WAREHOUSE":
            continue

        ac, an = split_party(lr.get("asal"))
        tc, tn = split_party(lr.get("tujuan"))

        if dst == "WAREHOUSE" and tc in enabled_code_to_addr:
            scope_status = "IN_TECHNICIAN" if loc_type == "TECHNICIAN" else "INSTALLED"
            return True, scope_status, enabled_code_to_addr[tc], None, None

        if ast == "WAREHOUSE" and dst != "WAREHOUSE" and ac in enabled_code_to_addr:
            scope_status = "IN_TECHNICIAN" if loc_type == "TECHNICIAN" else "INSTALLED"
            return True, scope_status, enabled_code_to_addr[ac], None, None

        # Hit a warehouse handoff outside the 11 active locations -> quarantine immediately
        if dst == "WAREHOUSE":
            return False, "QUARANTINED", None, (tc or clean_loc_code), (tn or clean_loc_desc)
        return False, "QUARANTINED", None, (ac or clean_loc_code), (an or clean_loc_desc)

    # No warehouse history found (e.g., legacy bulk upload outside 11 WH) -> quarantine
    return False, "QUARANTINED", None, clean_loc_code, clean_loc_desc


def extract_scmt_batch(
    db_url: str,
    token: str,
    sync_mode: str,
    workers: int,
) -> dict[str, Any]:
    # 1. Load metadata from DB (only sync_enabled = TRUE warehouses are considered active scope)
    addr_raw = run_psql(
        db_url,
        """
        SELECT address_name, owner::text, COALESCE(scmt_location_id::text, ''), COALESCE(scmt_location_code, ''), sync_enabled::text
        FROM nte_inventory.mas_address_nte
        WHERE sync_enabled = TRUE;
        """,
        tuples_only=True,
    )
    pid_to_addr: dict[str, tuple[str, str]] = {}
    code_to_addr: dict[str, str] = dict(LOCAL_EXTRA_WH_CODES)
    sync_targets: list[tuple[str, str, str]] = []  # (address_name, owner, scmt_location_id)
    for line in addr_raw.strip().splitlines():
        if not line:
            continue
        addr_name, owner, loc_id, loc_code, _ = line.split("\t")
        if loc_id:
            pid_to_addr[loc_id] = (addr_name, owner)
            sync_targets.append((addr_name, owner, loc_id))
        if loc_code:
            code_to_addr[loc_code] = addr_name

    existing_raw = run_psql(
        db_url,
        """
        SELECT serial_number, COALESCE(address, ''), inventory_status, COALESCE(last_trx_id, ''), (scmt_item_id IS NOT NULL)::text, is_in_scope::text
        FROM nte_inventory.mas_sn_nte;
        """,
        tuples_only=True,
    )
    existing_sn_state: dict[str, dict[str, Any]] = {}
    for line in existing_raw.strip().splitlines():
        if not line:
            continue
        sn, addr, status, last_trx_id, has_scmt_id, is_in_scope_str = line.split("\t")
        existing_sn_state[sn] = {
            "address": addr or None,
            "inventory_status": status,
            "last_trx_id": last_trx_id or None,
            "has_scmt_id": has_scmt_id in ("t", "true"),
            "is_in_scope": is_in_scope_str in ("t", "true"),
        }

    # 2. Fetch active location summary endpoints
    loc_summary_by_sn: dict[str, tuple[str, str, dict[str, Any]]] = {}
    wh_total_counts: dict[str, int] = {addr: 0 for addr, _, _ in sync_targets}
    for addr_name, owner, loc_id in sync_targets:
        res = http_get_json(f"/product-detail-by-location-id/?type_location_id=3&parent_location_id={loc_id}&product_id=ALL", token)
        rows = res.get("body") or []
        wh_total_counts[addr_name] = len(rows)
        for row in rows:
            loc_summary_by_sn[row["serial_number"]] = (addr_name, owner, row)

    # 3. Determine which SNs need /item/search + /log calls
    target_sns: list[str] = []
    if sync_mode == "full_enrich":
        # Re-enrich active 11-WH SNs (including quarantined SNs that just re-entered!) + current in-scope SNs
        target_sns = sorted(
            set(loc_summary_by_sn.keys())
            | {sn for sn, prev in existing_sn_state.items() if prev["is_in_scope"]}
        )
    else:
        for sn, (addr_name, _, row) in loc_summary_by_sn.items():
            prev = existing_sn_state.get(sn)
            if (
                prev is None
                or prev["address"] != addr_name
                or prev["inventory_status"] != row.get("inventory_status")
                or not prev["last_trx_id"]
                or not prev["is_in_scope"]
            ):
                target_sns.append(sn)
        # Re-check SNs that were previously in one of the 11 WHs or in-transit in-scope
        for sn, prev in existing_sn_state.items():
            if sn not in loc_summary_by_sn and (
                prev["address"] is not None
                or (prev["is_in_scope"] and str(prev["inventory_status"]).startswith("ONDELIVERY"))
            ):
                target_sns.append(sn)
        target_sns = sorted(set(target_sns))

    print(
        f"Sync scope: warehouses={len(sync_targets)}, active_wh_sns={len(loc_summary_by_sn)}, "
        f"existing_db_sns={len(existing_sn_state)}, enrich_queue={len(target_sns)}",
        flush=True,
    )

    enriched: dict[str, tuple[list[dict[str, Any]], list[dict[str, Any]]]] = {}
    if target_sns:
        def fetch_detail(sn: str):
            item_res = http_get_json(f"/item/search/serial_number/{sn}", token)
            log_res = http_get_json(f"/log/{sn}", token)
            return sn, (item_res.get("body") or []), (log_res.get("body") or [])

        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            for sn, ib, lb in pool.map(fetch_detail, target_sns):
                enriched[sn] = (ib, lb)

    # 4. Assemble normalized records for SQL upsert
    new_items_map: dict[str, dict[str, Any]] = {}
    headers_map: dict[str, dict[str, Any]] = {}
    log_items: list[dict[str, Any]] = []
    sn_rows: list[dict[str, Any]] = []

    for sn in sorted(set(loc_summary_by_sn.keys()) | set(enriched.keys())):
        loc_entry = loc_summary_by_sn.get(sn)
        ib, lb = enriched.get(sn, ([], []))

        if sn in loc_summary_by_sn and sn not in enriched:
            # Unchanged SN in incremental mode: only bump last_synced_at
            addr_name, owner, row = loc_entry
            pdesc = row["product_description"]
            new_items_map[pdesc] = {
                "type": infer_item_type(pdesc),
                "merek": infer_merek(pdesc, None),
                "type_sn": infer_type_sn(pdesc, ""),
                "item_description": pdesc,
                "scmt_product_id": row.get("product_id"),
                "scmt_product_code": row.get("product_code"),
            }
            sn_rows.append({
                "mode": "touch_unchanged",
                "serial_number": sn,
                "item_description": pdesc,
                "owner": owner,
                "address": addr_name,
                "last_warehouse_address": addr_name,
                "inventory_status": row["inventory_status"],
            })
            continue

        it = ib[0] if ib else {}
        ls = loc_entry[2] if loc_entry else {}
        item_desc = it.get("item_description") or ls.get("product_description")
        if not item_desc:
            raise RuntimeError(f"Missing item_description for SN {sn}")

        brand = it.get("brand")
        new_items_map[item_desc] = {
            "type": infer_item_type(item_desc),
            "merek": infer_merek(item_desc, brand),
            "type_sn": infer_type_sn(item_desc, brand or ""),
            "item_description": item_desc,
            "scmt_product_id": ls.get("product_id"),
            "scmt_product_code": it.get("item_code") or ls.get("product_code"),
        }

        if it.get("owner"):
            owner = str(it["owner"]).strip().lower()
        elif loc_entry:
            owner = loc_entry[1]
        else:
            raise RuntimeError(f"Missing owner for SN {sn}")

        inv_status = it.get("inventory_status") or ls.get("inventory_status")
        if not inv_status:
            raise RuntimeError(f"Missing inventory_status for SN {sn}")

        cond_status = ((it.get("unit_status") or (lb[0].get("condition_status") if lb else None) or "NORMAL")).upper()
        loc_type = it.get("location_type") or ("WAREHOUSE" if loc_entry else "WAREHOUSE")

        address = None
        loc_code = it.get("location_code")
        loc_desc = it.get("location_description")
        if loc_type == "WAREHOUSE":
            if loc_entry:
                address = loc_entry[0]
            elif loc_code and loc_code in code_to_addr:
                address = code_to_addr[loc_code]
            if not loc_code and address:
                for c, a in code_to_addr.items():
                    if a == address:
                        loc_code = c
                        break
            if not loc_desc and lb and lb[0].get("location_destination_type") == "WAREHOUSE":
                _, loc_desc = split_party(lb[0].get("tujuan"))

        is_in_scope, scope_status, last_wh, ext_code, ext_name = resolve_scope_and_last_wh(
            loc_type=loc_type,
            inv_status=inv_status,
            cur_address=address,
            loc_code=loc_code,
            loc_desc=loc_desc,
            lb=lb,
            enabled_code_to_addr=code_to_addr,
        )

        latest_log = lb[0] if lb else {}
        holder_type = loc_type
        holder_code = loc_code
        holder_name = (loc_desc or "").strip() or None
        if inv_status in ("ALLOCATED", "ONPROCESS") and latest_log:
            holder_type = latest_log.get("location_destination_type") or "TECHNICIAN"
            holder_code, holder_name = split_party(latest_log.get("tujuan"))
        elif inv_status in ("ONDELIVERY", "ONDELIVERY REFURBISHED") and latest_log:
            holder_type = latest_log.get("location_destination_type") or "WAREHOUSE"
            holder_code, holder_name = split_party(latest_log.get("tujuan"))

        wo_number = None
        inet_number = None
        if loc_type == "CUSTOMER" or inv_status in ("INSTALLED", "READY TO DISMANTLE"):
            inet_number = it.get("sid") or loc_code
            ntx0 = latest_log.get("no_transaksi", "")
            m = re.match(r"^INS_((?:WO|INC)[A-Za-z0-9]+)-", ntx0)
            if m:
                wo_number = m.group(1)[:50]

        for lr in lb:
            ac, an = split_party(lr.get("asal"))
            tc, tn = split_party(lr.get("tujuan"))
            ast = lr.get("location_source_type")
            dst = lr.get("location_destination_type")
            is_local = (
                (ac in code_to_addr)
                or (tc in code_to_addr)
                or (ast in ("TECHNICIAN", "CUSTOMER"))
                or (dst in ("TECHNICIAN", "CUSTOMER"))
                or (lr.get("index") == 1)
            )
            if not is_local:
                continue
            ntx = lr["no_transaksi"]
            asal_addr = code_to_addr[ac] if (ast == "WAREHOUSE" and ac in code_to_addr) else None
            tujuan_addr = code_to_addr[tc] if (dst == "WAREHOUSE" and tc in code_to_addr) else None
            trx_at = lr.get("created_at") or lr.get("created_at2")
            headers_map[ntx] = {
                "id_transaksi": ntx[:120],
                "type_transaksi": (lr.get("type_transaksi") or "")[:60],
                "asal": asal_addr,
                "tujuan": tujuan_addr,
                "asal_type": ast,
                "asal_code": ac,
                "asal_name": an,
                "tujuan_type": dst,
                "tujuan_code": tc,
                "tujuan_name": tn,
                "status": lr.get("status_approval") or "approved",
                "scan_status": (lr.get("scan_status") or "").upper() or None,
                "created_by": ((lr.get("username") or "SCMT").strip() or "SCMT")[:100],
                "approved_by": (lambda x: x[:100] if x and x != "-" else None)((lr.get("username2") or "").strip()),
                "created_at": trx_at,
                "approved_at": lr.get("approved_at"),
                "raw_created_at": lr.get("created_at2"),
            }
            log_items.append({
                "id_transaksi": ntx[:120],
                "serial_number": sn,
                "item_description": item_desc,
                "trx_created_at": trx_at,
                "condition_status": (lr.get("condition_status") or "NORMAL").upper(),
                "asset_status": lr.get("asset_status"),
                "scmt_log_index": lr.get("index"),
            })

        sn_rows.append({
            "mode": "full_upsert",
            "serial_number": sn,
            "item_description": item_desc,
            "owner": owner,
            "address": address,
            "last_warehouse_address": last_wh,
            "inventory_status": inv_status,
            "condition_status": cond_status,
            "location_type": loc_type,
            "location_code": loc_code,
            "location_description": (loc_desc or "").strip()[:150] or None,
            "scmt_item_id": it.get("id"),
            "mac_address": it.get("mac_address"),
            "status_sap": it.get("status_sap"),
            "asset_number": it.get("asset_number"),
            "sap_id": it.get("sap_id"),
            "purchase_reference": it.get("purchase_reference"),
            "supplier": (it.get("supplier") or "").strip()[:100] or None,
            "received_at": it.get("received_date"),
            "warranty_start_at": it.get("warranty_start_date"),
            "warranty_expired_at": it.get("warranty_expired_date"),
            "wo_number": wo_number,
            "inet_number": inet_number,
            "holder_type": holder_type,
            "holder_code": holder_code,
            "holder_name": holder_name[:150] if holder_name else None,
            "last_trx_id": (latest_log.get("no_transaksi") or "")[:120] or None,
            "last_trx_type": latest_log.get("type_transaksi"),
            "last_trx_status": latest_log.get("status_approval"),
            "last_trx_at": latest_log.get("created_at") or latest_log.get("created_at2"),
            "is_in_scope": is_in_scope,
            "scope_status": scope_status,
            "external_location_code": ext_code,
            "external_location_name": ext_name,
        })

    sns_full = [r for r in sn_rows if r["mode"] == "full_upsert"]
    sns_touch = [r for r in sn_rows if r["mode"] == "touch_unchanged"]
    wh_ckpt_rows = [
        {"address_name": addr, "scmt_location_id": int(lid), "total_sn": wh_total_counts[addr]}
        for addr, _, lid in sync_targets
    ]

    return {
        "warehouses": len(sync_targets),
        "sn_count": len(sn_rows),
        "log_header_count": len(headers_map),
        "log_item_count": len(log_items),
        "raw_payload": {
            "items": list(new_items_map.values()),
            "headers": list(headers_map.values()),
            "sns_full": sns_full,
            "sns_touch": sns_touch,
            "log_items": log_items,
            "checkpoints": wh_ckpt_rows,
        },
    }


def stage_and_call_sp(
    db_url: str,
    extracted: dict[str, Any],
    source_action: str,
    sync_mode: str,
    triggered_by: str,
) -> dict[str, Any]:
    batch_id = str(uuid.uuid4())
    payload_sql = dollar_quote_json(extracted["raw_payload"], "SCMTRAW")

    insert_sql = f"""
    INSERT INTO etl.stg_scmt_nte_raw (
        batch_id,
        source_action,
        sync_mode,
        triggered_by,
        raw_payload,
        warehouse_count,
        sn_count,
        log_header_count,
        log_item_count,
        status,
        created_at
    ) VALUES (
        {sql_str(batch_id)}::uuid,
        {sql_str(source_action)},
        {sql_str(sync_mode)},
        {sql_str(triggered_by[:50])},
        {payload_sql},
        {int(extracted["warehouses"])},
        {int(extracted["sn_count"])},
        {int(extracted["log_header_count"])},
        {int(extracted["log_item_count"])},
        'PENDING',
        NOW()
    );
    """
    run_psql(db_url, insert_sql, tuples_only=False)

    sp_out = run_psql(
        db_url,
        f"CALL nte_inventory.sp_process_scmt_nte_batch({sql_str(batch_id)}::uuid, NULL, NULL, NULL, NULL, NULL);",
        tuples_only=True,
    ).strip()

    parts = sp_out.splitlines()[-1].split("\t") if sp_out else []
    if len(parts) != 5:
        raise RuntimeError(f"Unexpected SP output from sp_process_scmt_nte_batch: {sp_out!r}")

    inserted_sn, updated_sn, touched_sn, new_log_items, error_count = [int(p) for p in parts]
    if error_count > 0:
        raise RuntimeError(f"SP ELT failed for batch {batch_id} (check etl.stg_scmt_nte_raw)")

    return {
        "ok": True,
        "batch_id": batch_id,
        "mode": sync_mode,
        "warehouses": int(extracted["warehouses"]),
        "sn_count": int(extracted["sn_count"]),
        "inserted_sn": inserted_sn,
        "updated_sn": updated_sn,
        "touched_sn": touched_sn,
        "new_log_items": new_log_items,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Sync SCMT NTE inventory into nte_inventory schema via SP ELT")
    parser.add_argument("--full-enrich", action="store_true", help="Call /item/search & /log for all active + existing SNs")
    parser.add_argument("--mode", choices=["incremental", "full_enrich"], default=None, help="Sync mode")
    parser.add_argument("--action", choices=["system", "manual"], default="manual", help="Trigger action type")
    parser.add_argument("--triggered-by", default=None, help="Actor identifier (e.g. NIK or system)")
    parser.add_argument("--workers", type=int, default=12, help="HTTP worker concurrency (default: 12)")
    args = parser.parse_args()

    sync_mode = args.mode or ("full_enrich" if args.full_enrich else "incremental")
    triggered_by = (args.triggered_by or ("system" if args.action == "system" else "cli")).strip() or "cli"

    db_url = os.environ.get("DATABASE_URL")
    token = (os.environ.get("SCMT_BEARER_TOKEN") or "").strip()
    if not db_url:
        print("ERROR: DATABASE_URL environment variable is required.", file=sys.stderr)
        return EXIT_ERROR

    if not token:
        msg = "Token SCMT tidak tersedia (NO_TOKEN)."
        try:
            record_failure_in_db(db_url, sync_mode, triggered_by, "NO_TOKEN", msg)
        except Exception as rec_err:
            print(f"WARN: failed recording NO_TOKEN state: {rec_err}", file=sys.stderr)
        emit_result_line({
            "ok": False,
            "auth_expired": True,
            "error_code": "NO_TOKEN",
            "error_message": msg,
        })
        return EXIT_AUTH_EXPIRED

    try:
        extracted = extract_scmt_batch(db_url, token, sync_mode, max(1, min(args.workers, 24)))
        result = stage_and_call_sp(db_url, extracted, args.action, sync_mode, triggered_by)
        print(f"SQL_COMMIT_OUTPUT:\n{json.dumps(result)}", flush=True)
        emit_result_line(result)
        return EXIT_OK
    except ScmtAuthError as auth_err:
        err_code = f"HTTP_{auth_err.status_code}"
        msg = f"Token SCMT ditolak atau kedaluwarsa ({err_code} pada {auth_err.path})."
        try:
            record_failure_in_db(db_url, sync_mode, triggered_by, err_code, msg)
        except Exception as rec_err:
            print(f"WARN: failed recording auth error state: {rec_err}", file=sys.stderr)
        emit_result_line({
            "ok": False,
            "auth_expired": True,
            "error_code": err_code,
            "error_message": msg,
        })
        print(msg, file=sys.stderr)
        return EXIT_AUTH_EXPIRED
    except Exception as exc:
        msg = str(exc) or repr(exc)
        try:
            record_failure_in_db(db_url, sync_mode, triggered_by, "SYNC_ERROR", msg)
        except Exception as rec_err:
            print(f"WARN: failed recording general error state: {rec_err}", file=sys.stderr)
        emit_result_line({
            "ok": False,
            "auth_expired": False,
            "error_code": "SYNC_ERROR",
            "error_message": msg[:500],
        })
        print(f"ERROR: {msg}", file=sys.stderr)
        return EXIT_ERROR


if __name__ == "__main__":
    raise SystemExit(main())
