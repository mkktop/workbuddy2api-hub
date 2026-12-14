"""Bearer credential channels using the gateway's Chat Completions codecs."""

import hashlib
from itertools import count
import json
import re
import secrets
from threading import Lock
import time
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener


CHAT_BASE = {
    "zhipu": "https://open.bigmodel.cn/api/coding/paas/v4",
    "deepseek": "https://api.deepseek.com",
    "loomy": "https://loomyad.xunfei.cn/api/v1",
}
DOCS = {
    "zhipu": "https://docs.bigmodel.cn/cn/coding-plan/overview",
    "deepseek": "https://api-docs.deepseek.com/api/list-models/",
    "loomy": "https://github.com/Patrick130306/loomy2api/blob/main/docs/PROTOCOL.md",
}
BALANCE_PATHS = {"deepseek": "/user/balance",
                 "loomy": "/points/records?record_type=all&page_no=1&page_size=1"}
ZHIPU_QUOTA_URL = "https://open.bigmodel.cn/api/monitor/usage/quota/limit"
_CHAT_FIELDS = ("model", "messages", "tools", "tool_choice", "parallel_tool_calls",
                "temperature", "top_p", "stop", "response_format", "user")
_EFFORTS = {"minimal": "low", "light": "low", "low": "low", "medium": "high",
            "high": "high", "max": "max", "ultra": "max"}
_CATALOG_TTL = 300
_lock = Lock()
_order = count()
_last_used = {}
_deepseek_catalog = {}
_loomy_catalog = {}


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_http = build_opener(_NoRedirect())


class _ApiAccount:
    def __init__(self, uid, realm):
        self.uid = uid
        self.realm = realm


def active_accounts(config):
    now = time.time()
    return [account for account in config["accounts"] if account.get("enabled") is not False
            and not (account.get("loomy_mode") and 0 < account.get("expires_at", 0) <= now)]


def configured(config):
    return config["enabled"] and bool(active_accounts(config))


def public_accounts(config):
    rows = []
    for account in config["accounts"]:
        row = {"uid": account["uid"], "name": account.get("name") or account["uid"],
               "enabled": account.get("enabled") is not False}
        if account.get("loomy_mode"):
            row.update(login_mode=account["loomy_mode"], expires_at=account.get("expires_at"),
                       auto_renew=bool(account.get("loomy_renewal")), renew_failed=bool(account.get("renew_failed")))
        rows.append(row)
    return rows


def _open(url, account, payload=None, timeout=12, *, bearer=True):
    headers = {"Authorization": ("Bearer " if bearer else "") + account["api_key"],
               "Accept": "application/json" if payload is None else "text/event-stream"}
    loomy = url.startswith(CHAT_BASE["loomy"] + "/")
    if loomy:
        # Loomy requires a fresh W3C trace context even on catalogue and points reads.
        headers.update({"token": account["api_key"], "loomy-version": "0.9.38",
                        "traceparent": "00-" + secrets.token_hex(16) + "-" + secrets.token_hex(8) + "-01"})
    if payload is not None or loomy:
        headers["Content-Type"] = "application/json"
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    return _http.open(Request(url, data=data, headers=headers), timeout=timeout)


def _official_json(url, account, *, bearer=True):
    with (_open(url, account) if bearer else _open(url, account, bearer=False)) as response:
        body = response.read(2 * 1024 * 1024 + 1)
    if len(body) > 2 * 1024 * 1024:
        raise ValueError("Upstream response is too large")
    result = json.loads(body)
    if not isinstance(result, dict):
        raise ValueError("Upstream returned an invalid response")
    return result


def _zhipu_models():
    # The Coding Plan publishes its eligible models separately from standard API models.
    return [{"id": model, "object": "model", "owned_by": "zhipu", "name": name,
             "context_length": 1_000_000, "context_window": 1_000_000,
             "max_output_tokens": 131_072, "max_output": 131_072,
             "input_modalities": ["text", "image"] if vision else ["text"],
             "supports_vision": vision, "supports_tool_calls": True,
             "supports_reasoning": True, "reasoning_efforts": ["low", "high", "max"],
             "reasoning_default_effort": "max", "reasoning_can_disable": False}
            for model, name, vision in (("glm-5.4", "GLM-5.4", True),
                                        ("glm-5.3", "GLM-5.3", False),
                                        ("glm-5.3-flash", "GLM-5.3-Flash", True))]


def _deepseek_models(payload):
    data = payload.get("data")
    if not isinstance(data, list):
        raise ValueError("DeepSeek did not return a model catalogue")
    result = []
    for row in data:
        if not isinstance(row, dict) or not isinstance(row.get("id"), str):
            continue
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", row["id"]):
            continue
        effort = row.get("effort")
        effort = effort if isinstance(effort, dict) else {}
        supported = effort.get("supported_levels")
        levels = [level for level in supported if level in ("low", "high", "max")] if isinstance(supported, list) else []
        modalities = row.get("input_modalities")
        modalities = [item for item in modalities if item in ("text", "image")] if isinstance(modalities, list) else []
        result.append({"id": row["id"], "object": "model", "owned_by": "deepseek",
                       "name": row.get("name") or row["id"], "input_modalities": modalities,
                       "context_length": row.get("context_window"), "context_window": row.get("context_window"),
                       "max_output_tokens": row.get("max_output_tokens"), "max_output": row.get("max_output_tokens"),
                       "supports_vision": "image" in modalities, "supports_tool_calls": True,
                       "supports_reasoning": bool(levels), "reasoning_can_disable": True if levels else None,
                       "reasoning_efforts": levels, "reasoning_default_effort": effort.get("default_level")})
    return result


def _loomy_models(payload):
    rows = payload.get("data")
    if not isinstance(rows, list):
        raise ValueError("Loomy did not return a model catalogue")
    models = []
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("id"), str):
            continue
        mid = row["id"]
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}", mid):
            continue
        caps = row.get("capabilities")
        caps = caps if isinstance(caps, dict) else {}
        # Only expose chat models through the shared streaming text adapter.
        if (caps.get("streaming") is False or caps.get("image_generation") or caps.get("embedding")
                or row.get("type") in ("image", "image_generation", "embedding", "embeddings")
                or mid.lower().startswith(("hy-image-", "doubao-seedream-", "qwen-image-"))):
            continue
        levels = row.get("reasoning_efforts")
        levels = [v for v in levels if isinstance(v, str)] if isinstance(levels, list) else []
        modalities = row.get("modalities")
        vision = caps.get("vision", isinstance(modalities, list) and "image" in modalities) is True
        reasoning = caps.get("reasoning", bool(levels)) is True
        multiplier = row.get("multiplier")
        models.append({"id": mid, "object": "model", "owned_by": "loomy",
                       "name": row.get("name") or mid,
                       "credits": multiplier if type(multiplier) in (int, float) and multiplier > 0 else None,
                       "context_length": row.get("context_length"), "context_window": row.get("context_length"),
                       "max_output_tokens": row.get("max_output_tokens"), "max_output": row.get("max_output_tokens"),
                       "input_modalities": ["text", "image"] if vision else ["text"],
                       "supports_vision": vision, "supports_tool_calls": caps.get("function_calling") is True,
                       "supports_reasoning": reasoning, "reasoning_can_disable": reasoning,
                       "reasoning_efforts": levels})
    if not models:
        raise ValueError("Loomy returned no chat models")
    return models


def model_catalog(realm, config, *, force=False):
    meta = {"source": realm, "docs_url": DOCS[realm], "fetched_at": None, "stale": False}
    if not configured(config):
        return [], meta
    if realm == "zhipu":
        return _zhipu_models(), meta
    cache, parse_models = {"deepseek": (_deepseek_catalog, _deepseek_models),
                           "loomy": (_loomy_catalog, _loomy_models)}[realm]
    accounts = active_accounts(config)
    key = tuple(sorted(hashlib.sha256(account["api_key"].encode()).hexdigest() for account in accounts))
    now = time.time()
    with _lock:
        cached = cache.get(key)
    if cached and now < cached["retry_at"] and not force:
        return cached["models"], cached["meta"]
    models = None
    for account in accounts:
        try:
            models = parse_models(_official_json(CHAT_BASE[realm] + "/models", account))
            break
        except HTTPError as exc:
            if exc.fp is not None:
                exc.close()
        except (OSError, ValueError):
            pass
    if models is None:
        models = cached["models"] if cached else []
        meta.update(stale=True, fetched_at=cached["meta"]["fetched_at"] if cached else None)
    else:
        meta["fetched_at"] = now
    with _lock:
        if len(cache) >= 16 and key not in cache:
            cache.pop(next(iter(cache)))
        cache[key] = {"models": models, "meta": meta,
                      "retry_at": now + (30 if meta["stale"] else _CATALOG_TTL)}
    return models, meta


def _deepseek_options(body, payload, effort, disabled):
    body["stream_options"] = {"include_usage": True}
    if disabled:
        body["thinking"] = {"type": "disabled"}
        return "none"
    effort = "high" if effort == "xhigh" else _EFFORTS.get(effort, "high")
    body["thinking"] = {"type": "enabled"}
    body["reasoning_effort"] = effort
    return effort


def _zhipu_options(body, payload, effort, disabled):
    effort = "low" if disabled else ("max" if effort == "xhigh" else _EFFORTS.get(effort, "max"))
    body["thinking"] = {"type": "enabled"}
    thinking = payload.get("thinking")
    if isinstance(thinking, dict) and isinstance(thinking.get("clear_thinking"), bool):
        body["thinking"]["clear_thinking"] = thinking["clear_thinking"]
    body["reasoning_effort"] = effort
    if "tool_stream" in payload:
        body["tool_stream"] = payload["tool_stream"]
    return effort


def _loomy_options(body, payload, effort, disabled):
    body["stream_options"] = {"include_usage": True}
    thinking = payload.get("thinking")
    enabled = payload.get("enable_thinking")
    template = payload.get("chat_template_kwargs")
    if enabled is None and isinstance(template, dict):
        enabled = template.get("enable_thinking")
    if isinstance(thinking, dict) and thinking.get("type") in ("enabled", "adaptive"):
        enabled = True
    if disabled or enabled is False:
        body["enable_thinking"] = False
        body["chat_template_kwargs"] = {"enable_thinking": False}
        return "none"
    if enabled is True:
        body["enable_thinking"] = True
    if effort:
        body["reasoning_effort"] = effort
    return effort or None


_REQUEST_OPTIONS = {"deepseek": _deepseek_options, "zhipu": _zhipu_options, "loomy": _loomy_options}


def _chat_body(realm, payload):
    body = {field: payload[field] for field in _CHAT_FIELDS if field in payload}
    body["stream"] = True
    max_tokens = payload.get("max_completion_tokens")
    if max_tokens is None:
        max_tokens = payload.get("max_tokens")
    if max_tokens is not None:
        body["max_tokens"] = max_tokens
    reasoning = payload.get("reasoning")
    effort = payload.get("reasoning_effort") or payload.get("reasoningEffort")
    if not effort and isinstance(reasoning, dict):
        effort = reasoning.get("effort")
    effort = effort.strip().lower() if isinstance(effort, str) else ""
    thinking = payload.get("thinking")
    mode = thinking.get("type") if isinstance(thinking, dict) else None
    disabled = mode == "disabled" or (mode not in ("enabled", "adaptive") and effort == "none")
    effort = _REQUEST_OPTIONS[realm](body, payload, effort, disabled)
    return body, effort


def open_chat(realm, config, payload, *, allowed_accounts=None):
    url = CHAT_BASE[realm] + "/chat/completions"
    accounts = [account for account in active_accounts(config)
                if allowed_accounts is None or account["uid"] in allowed_accounts]
    if not config["enabled"] or not accounts:
        raise HTTPError(url, 503, "Upstream API channel is unavailable", None, None)
    body, effort = _chat_body(realm, payload)
    while accounts:
        with _lock:
            account = min(accounts, key=lambda row: _last_used.get(row["uid"], -1))
            _last_used[account["uid"]] = next(_order)
        accounts.remove(account)
        try:
            # Loomy can queue a generation for longer than the standard 120 s.
            response = _open(url, account, body, timeout=300 if realm == "loomy" else 120)
        except HTTPError as exc:
            status = exc.code
            if exc.fp is not None:
                exc.close()
            if accounts and status in (401, 402, 403, 429):
                continue
            if status in (401, 403) or status >= 500 or 300 <= status < 400:
                status = 502
            raise HTTPError(url, status, "Upstream API rejected the request", None, None) from None
        except TimeoutError:
            if realm == "loomy":
                error = HTTPError(url, 504, "Loomy timed out", None, None)
                error.wb_body = b"Loomy timed out waiting for a chat response"
                error.account_uid = account["uid"]
                raise error from None
            raise HTTPError(url, 502, "Upstream API could not be reached", None, None) from None
        except OSError:
            raise HTTPError(url, 502, "Upstream API could not be reached", None, None) from None
        if response.headers.get_content_type() != "text/event-stream":
            response.close()
            raise HTTPError(url, 502, "Upstream API did not return a chat stream", None, None)
        return response, _ApiAccount(account["uid"], realm), effort


def loomy_debits(account):
    url = CHAT_BASE["loomy"] + "/points/records?record_type=all&page_no=1&page_size=50"
    data = _official_json(url, account).get("data")
    if not isinstance(data, dict) or not isinstance(data.get("list"), list):
        raise ValueError("Invalid Loomy ledger")
    return [row for row in data["list"][:50] if isinstance(row, dict) and row.get("direction") == "debit"]


def balance(realm, account):
    data = _official_json(CHAT_BASE[realm] + BALANCE_PATHS[realm], account)
    if realm == "loomy":
        points = data.get("data")
        if not isinstance(points, dict) or points.get("availableBalance") is None:
            raise ValueError("Loomy did not return available points")
        return {"remaining": points["availableBalance"], "balance": points.get("balance"),
                "daily_balance": points.get("dailyBalance")}
    rows = data.get("balance_infos")
    if not isinstance(rows, list):
        raise ValueError("Upstream did not return balance information")
    return {"is_available": data.get("is_available") is True,
            "balances": [{"currency": row["currency"], "total_balance": str(row["total_balance"]),
                          **{field: str(row[field]) for field in ("granted_balance", "topped_up_balance")
                             if row.get(field) is not None}}
                         for row in rows if isinstance(row, dict)
                         and row.get("currency") in ("CNY", "USD")
                         and "total_balance" in row]}


def zhipu_quota(account):
    payload = _official_json(ZHIPU_QUOTA_URL, account, bearer=False)
    data = payload.get("data")
    if payload.get("success") is False or not isinstance(data, dict) or not isinstance(data.get("limits"), list):
        raise ValueError("Upstream did not return subscription quota")
    windows = []
    periods = {(3, 5): "five_hours", (6, 1): "week", (5, 1): "month"}
    for row in data["limits"]:
        if not isinstance(row, dict) or row.get("type") not in ("TIME_LIMIT", "TOKENS_LIMIT", "CREDIT_LIMIT"):
            continue
        used = row.get("percentage")
        percent = 100 - used if type(used) in (int, float) and 0 <= used <= 100 else None
        remaining, total = row.get("remaining"), row.get("usage")
        if type(remaining) is int and type(total) is int and 0 <= remaining <= total and total > 0:
            percent = round(100 * remaining / total, 1)
        reset = row.get("nextResetTime")
        unit, number = row.get("unit"), row.get("number")
        period = periods.get((unit, number)) if type(unit) is int and type(number) is int else None
        windows.append({"kind": row["type"], "period": period, "remaining_percent": percent,
                        "reset_at_ms": reset if type(reset) is int and 0 < reset <= 8640000000000000 else None})
    order = ("five_hours", "week", "month", None)
    windows.sort(key=lambda row: order.index(row["period"]))
    return {"windows": windows}
