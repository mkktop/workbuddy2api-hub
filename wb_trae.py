"""Trae CN / 国际站渠道：网页版 remote 会话协议（Cloud-IDE-JWT）。

上游不是 OpenAI 兼容接口，而是两步式会话：先 `POST /chat_sessions` 建一次
回合，再 `GET /chat_sessions/{id}/events` 读事件流。本模块把这段协议包成
网关的 `open_chat(payload) -> (OpenAI SSE 流, 账号, 实际思考档位)`，下游的
日志、用量、计费与面板都按 OpenAI chunk 复用，不需要另开处理器。

凭证只有 Cloud-IDE-JWT（会过期），靠 refresh token 调 ExchangeToken 续期；
账号记录保存在 accounts/settings.json 的 `trae` 键下。
"""

import base64
import binascii
from hashlib import sha256
import json
import os
import re
import threading
import time
import uuid
import urllib.request
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener
from urllib.parse import urlencode
from http.client import HTTPException
import wb_settings


ROUTE = "trae"
EDITIONS = ("cn", "sg")
DEFAULT_EDITION = "cn"
# 模型网关（`/api/remote/v1/models`、会话与事件都在这里）。
API_HOSTS = {"cn": "https://trae-api-cn.mchost.guru",
             "sg": "https://core-normal.trae.ai"}
# OAuth/凭证主机：`ExchangeToken` 只在这里，模型网关不暴露该路由。
AUTH_HOSTS = {"cn": "https://api.trae.cn", "sg": "https://api.trae.ai"}
ORIGINS = {"cn": "https://solo.trae.cn", "sg": "https://solo.trae.ai"}
CLIENT_ID = "ono9krqynydwx5"
AUTH_URL = "https://www.trae.cn/authorization"
OAUTH_TTL = 600
CREDITS_TTL = 600
CREDITS_RETRY = 60
# 991502 并发满的短退避（秒）：这种占用不泄漏会话，短候两试即可；更长的
# 阻塞交给账号轮换与调用方重试。991210 收尾中则完全不重试（见 _create_session）。
_CREATE_429_PARALLEL_SLEEPS = (2, 5)
REMOTE_PATH = "/api/remote/v1"
# 上游建连后可能只发排队/心跳帧而不出模型事件：等这么久还不来就停会话并回
# 可重试错误，别把客户端的读超时耗光（参考实现同为 120 秒）。
FIRST_EVENT_TIMEOUT = 120.0
# 会话日志条目最长保留：超时的条目视为上游已自行过期，不再回收。
SESSION_MAX_AGE = 6 * 3600
SESSION_JOURNAL_NAME = "trae_sessions.json"
# stop 送达失败时的重试间隔；仍失败则保留会话日志条目，等下次冲突再回收。
_STOP_RETRY_SLEEP = 2.0
MODEL_FUNCTIONS = "solo_agent_remote,solo_work_remote,solo_design_remote"
DOCS_URL = "https://www.trae.cn/"
CLIENT_TYPE = "web"
LANGUAGE = {"cn": "zh-CN", "sg": "en"}
REGION = {"cn": "CN", "sg": "US"}
APP_VERSION = "1.0.0.1229"
USER_AGENT = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
              "(KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36")
REFRESH_AHEAD = 1800          # 距过期不足 30 分钟就先续期
CATALOG_TTL = 300
CATALOG_RETRY = 30
MAX_QUERY_CHARS = 400_000     # 上游对超长 query 会静默断流，本地先截断

_LEVELS = ("light", "high", "extra_high")
_EFFORT_ALIASES = {
    "minimal": "light", "min": "light", "low": "light", "light": "light",
    "medium": "high", "mid": "high", "normal": "high", "default": "high",
    "high": "high", "xhigh": "extra_high", "x-high": "extra_high",
    "extra_high": "extra_high", "extra-high": "extra_high",
    "very_high": "extra_high", "max": "extra_high", "maximum": "extra_high",
    "ultra": "extra_high",
}
_PUBLIC_EFFORTS = {"light": "low", "high": "medium", "extra_high": "xhigh"}
_MODEL_ID = re.compile(r"[^\s\x00-\x1f\x7f]{1,256}")
_TOOL_BLOCK = re.compile(r"<opencode_tool_call>\s*(\{.*?\})\s*</opencode_tool_call>",
                         re.DOTALL)
_TOOL_TAG = "<opencode_tool_call>"
_TOOL_CLOSE = "</opencode_tool_call>"
_STYLE_PROMPT = (
    "Response format: your visible reply must contain only the final answer. "
    "Start with the result itself. Never begin with a restatement of the request "
    "or a description of your plan. Do not write sentences about the user, the "
    "question, or yourself, such as \"The user wants\", \"The user is asking\", "
    "\"Let me\", \"I need to\", \"This doesn't require\", or \"No tools needed\". "
    "Keep the reasoning steps that the answer genuinely needs (calculations, key "
    "facts, code) and drop everything else. Emit each code block exactly once."
)

_lock = threading.Lock()
_refresh_locks = {}
_catalog = {}
_oauth = {}
_oauth_lock = threading.Lock()
_credits = {}
_credits_thread = {"running": False}
_dispatch_lock = threading.Lock()
_wrr = {}          # uid -> 平滑加权轮询的当前权重
_cooldown = {}     # uid -> 冷却截止（monotonic）
COOLDOWN_SECONDS = 60
OPENER_LOCK = threading.Lock()
_OPENER_CACHE = {}


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _opener(proxy=""):
    """按代理 URL 取（并缓存）一个 opener；空串 = 直连。

    直连刻意用空 ProxyHandler，忽略进程环境里的 HTTP_PROXY：没绑定槽位的
    账号必须保持原来的直连行为，不能被环境变量悄悄改道（对齐 CodeArts）。
    """
    proxy = str(proxy or "").strip()
    with OPENER_LOCK:
        opener = _OPENER_CACHE.get(proxy)
        if opener is None:
            handlers = [_NoRedirect()]
            if proxy:
                handlers.append(urllib.request.ProxyHandler(
                    {"http": proxy, "https": proxy}))
            else:
                handlers.append(urllib.request.ProxyHandler({}))
            opener = build_opener(*handlers)
            _OPENER_CACHE[proxy] = opener
        return opener


class TraeAccount:
    """open_chat 返回给网关的账号句柄，只要求 uid。"""

    realm = ROUTE

    def __init__(self, uid):
        self.uid = uid


class _QuotaError(HTTPError):
    """上游额度/并发用尽：可以换下一个账号再试。"""


# --------------------------------------------------------------------- 配置

def configured(config):
    return config.get("enabled") is True and bool(active_accounts(config))


def active_accounts(config):
    return [account for account in config.get("accounts", [])
            if account.get("enabled") is not False]


def public_accounts(config):
    rows = []
    for account in config.get("accounts", []):
        rows.append({
            "uid": account["uid"],
            "name": account.get("name") or account["uid"],
            "enabled": account.get("enabled") is not False,
            "edition": account.get("edition") or DEFAULT_EDITION,
            "expires_at": account.get("expires_at") or None,
            "jwt_set": bool(account.get("jwt")),
            "refresh_set": bool(account.get("refresh_token")),
            "proxy_slot": account.get("proxy_slot") or "",
            "weight": account.get("weight") if isinstance(account.get("weight"), int)
            and account.get("weight") >= 1 else 1,
            "credits": credits_cached(account["uid"]),
        })
    return rows


def public_config(config):
    return {"enabled": config.get("enabled") is True,
            "accounts": public_accounts(config)}


# --------------------------------------------------------------------- JWT

def _b64_json(segment):
    padding = "=" * (-len(segment) % 4)
    return json.loads(base64.urlsafe_b64decode(segment + padding))


def jwt_claims(token):
    parts = str(token or "").strip().split(".")
    if len(parts) != 3 or not parts[1]:
        return {}
    try:
        payload = _b64_json(parts[1])
    except (binascii.Error, ValueError, TypeError):
        return {}
    return payload if isinstance(payload, dict) else {}


def jwt_expiry(token):
    value = jwt_claims(token).get("exp")
    return float(value) if type(value) in (int, float) and value > 0 else None


def jwt_identity(token):
    payload = jwt_claims(token)
    for container_name in ("data", "user", "account"):
        container = payload.get(container_name)
        if not isinstance(container, dict):
            continue
        for name in ("id", "user_id", "userId", "uid"):
            value = container.get(name)
            if isinstance(value, (str, int)) and not isinstance(value, bool) \
                    and str(value).strip():
                return str(value).strip()
    for name in ("user_id", "userId", "sub", "uid"):
        value = payload.get(name)
        if isinstance(value, (str, int)) and not isinstance(value, bool) \
                and str(value).strip():
            return str(value).strip()
    return ""


def _normalize_expire(value):
    """把 ISO 时间 / 毫秒时间戳统一成秒级 epoch。"""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value) / 1000 if value > 10 ** 11 else float(value)
    text = str(value or "").strip()
    if not text:
        return None
    if text.isdigit():
        number = float(text)
        return number / 1000 if number > 10 ** 11 else number
    try:
        from datetime import datetime, timezone
        cleaned = text.replace("Z", "+00:00")
        moment = datetime.fromisoformat(cleaned)
        if moment.tzinfo is None:
            moment = moment.replace(tzinfo=timezone.utc)
        return moment.timestamp()
    except ValueError:
        return None


# --------------------------------------------------------------------- 错误

def _error(url, status, message, *, retry_account=False):
    import io
    error = HTTPError(url, status, message, {},
                      io.BytesIO(json.dumps(
                          {"error": {"message": message}}).encode("utf-8")))
    error.retry_account = retry_account
    return error


def _close_quietly(response):
    if getattr(response, "fp", None) is not None:
        try:
            response.close()
        except Exception:
            pass


# --------------------------------------------------------------------- 传输

def _hosts(account, config):
    edition = account.get("edition") if account.get("edition") in EDITIONS \
        else config.get("edition") if config.get("edition") in EDITIONS \
        else DEFAULT_EDITION
    auth_host = str(account.get("host") or config.get("host")
                    or AUTH_HOSTS[edition]).rstrip("/")
    api_base = str(account.get("api_base") or config.get("api_base")
                   or API_HOSTS[edition]).rstrip("/")
    if not api_base.endswith("/api/remote/v1"):
        api_base += REMOTE_PATH
    return edition, auth_host, api_base


def _web_headers(edition, token, *, stream):
    origin = ORIGINS[edition]
    return {
        "Authorization": "Cloud-IDE-JWT " + token,
        "Content-Type": "application/json",
        "X-Trae-Client-Type": CLIENT_TYPE,
        "X-Preferenced-Language": LANGUAGE[edition],
        "x-user-region": REGION[edition],
        "Origin": origin,
        "Referer": origin + "/",
        "User-Agent": USER_AGENT,
        "Accept": "text/event-stream" if stream else "application/json",
    }


def _open(url, headers, payload=None, timeout=60, *, opener=None):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") \
        if payload is not None else None
    client = opener if opener is not None else _opener("")
    return client.open(Request(url, data=data, headers=headers), timeout=timeout)


def _read_json(response, url, limit=2 * 1024 * 1024):
    body = response.read(limit + 1)
    if len(body) > limit:
        raise _error(url, 502, "Trae 上游响应过大")
    try:
        payload = json.loads(body)
    except ValueError:
        raise _error(url, 502, "Trae 上游返回了无效响应") from None
    if not isinstance(payload, dict):
        raise _error(url, 502, "Trae 上游返回了无效响应")
    return payload


def _refresh_lock(uid):
    with _lock:
        gate = _refresh_locks.get(uid)
        if gate is None:
            gate = _refresh_locks[uid] = threading.Lock()
        return gate


def _account_opener(account, config, accounts_dir=None):
    """账号绑定了代理槽时返回该出口的 opener；未绑定返回 None（直连）。"""
    slot = str(account.get("proxy_slot") or "").strip()
    if not slot or not accounts_dir:
        return None
    try:
        slots = wb_settings.proxy_slots(accounts_dir)
    except Exception:
        return None
    for entry in slots:
        if entry.get("id") == slot:
            if entry.get("enabled") is False:
                return None
            return _opener(entry.get("url"))
    return None


def _exchange_token(auth_host, refresh_token, user_id="", client_id=CLIENT_ID,
                    opener=None):
    """把 refresh token 换成新的 Cloud-IDE-JWT（ExchangeToken）。"""
    url = auth_host.rstrip("/") + "/cloudide/api/v3/trae/oauth/ExchangeToken"
    body = {"ClientID": client_id or CLIENT_ID, "RefreshToken": refresh_token,
            "ClientSecret": "-", "UserID": user_id}
    try:
        with _open(url, {"Content-Type": "application/json",
                         "Accept": "application/json"}, body, timeout=30,
                   opener=opener) as response:
            payload = _read_json(response, url)
    except HTTPError as exc:
        _close_quietly(exc)
        raise _error(url, 502, "Trae 凭证续期被上游拒绝", retry_account=True) from None
    except (URLError, OSError):
        raise _error(url, 502, "无法连接 Trae 凭证服务", retry_account=True) from None
    result = payload.get("Result") or payload.get("result") or {}
    token = result.get("Token") or result.get("token") or ""
    if not token:
        raise _error(url, 502, "Trae 凭证续期失败", retry_account=True)
    return {"token": token,
            "refresh_token": result.get("RefreshToken") or result.get("refreshToken")
            or refresh_token,
            "expires_at": jwt_expiry(token) or _normalize_expire(
                result.get("TokenExpireAt") or result.get("tokenExpireAt")),
            "user_id": result.get("UserID") or result.get("userId") or user_id,
            "client_id": result.get("ClientID") or result.get("clientId") or client_id}


def _refresh_token(account, config, accounts_dir=None):
    """用 refresh token 换新的 Cloud-IDE-JWT，并尽量落盘。"""
    refresh_token = str(account.get("refresh_token") or "")
    if not refresh_token:
        raise _error(API_HOSTS[DEFAULT_EDITION], 401,
                     "Trae 凭证已过期，且没有 refresh token 可用")
    edition, auth_host, _base = _hosts(account, config)
    result = _exchange_token(auth_host, refresh_token,
                             str(account.get("user_id") or ""),
                             opener=_account_opener(account, config, accounts_dir))
    expires_at = result["expires_at"]
    updates = {"jwt": result["token"], "refresh_token": result["refresh_token"],
               "expires_at": int(expires_at) if expires_at else None}
    account.update(updates)
    if accounts_dir:
        try:
            wb_settings.update_trae_token(accounts_dir, account["uid"], **updates)
        except Exception:
            pass
    return result["token"]


def _token(account, config, accounts_dir=None, *, force=False):
    """返回可用 JWT；临近过期时先续期（同账号串行，避免并发换 token）。"""
    with _refresh_lock(account["uid"]):
        token = str(account.get("jwt") or "")
        expires_at = account.get("expires_at")
        if token and not force:
            if not expires_at:
                expires_at = jwt_expiry(token)
                account["expires_at"] = int(expires_at) if expires_at else None
            if not expires_at or time.time() < expires_at - REFRESH_AHEAD:
                return token
        if not account.get("refresh_token"):
            if token and (not expires_at or time.time() < expires_at - 60):
                return token
            raise _error(API_HOSTS[DEFAULT_EDITION], 401,
                         "Trae 账号凭证已过期，请重新填写 Cloud-IDE-JWT")
        try:
            return _refresh_token(account, config, accounts_dir)
        except HTTPError:
            # 续期网络抖动而旧 JWT 还没过期时，先用旧凭证，不要整条链路陪葬。
            if not force and token and (not expires_at or time.time() < expires_at - 60):
                return token
            raise


def _with_token(account, config, accounts_dir, call):
    """执行 call(token)；401 时强制续期重试一次。"""
    token = _token(account, config, accounts_dir)
    try:
        return call(token)
    except HTTPError as exc:
        if exc.code not in (401, 403) or not account.get("refresh_token"):
            raise
        _close_quietly(exc)
    token = _token(account, config, accounts_dir, force=True)
    return call(token)


# --------------------------------------------------------------- 浏览器授权

def _query_value(value):
    if isinstance(value, list):
        return str(value[0]) if value else ""
    return "" if value is None else str(value)


def _query_json(value):
    text = _query_value(value)
    if not text:
        return {}
    try:
        parsed = json.loads(text)
    except ValueError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _prune_oauth(now):
    for key, row in list(_oauth.items()):
        if now - row["at"] > OAUTH_TTL * 2:
            _oauth.pop(key, None)


def authorize_url(callback_url):
    """生成 Trae 网页授权地址；返回 (trace_id, url)。

    回调必须落在 `http://127.0.0.1:<port>/authorize`（Trae 客户端的固定
    约定），所以浏览器授权只适用于本机打开面板的场景；远程部署仍可用手工
    JWT 导入。
    """
    trace = str(uuid.uuid4())
    device_id = str(uuid.uuid4().int % 10 ** 19).zfill(19)
    machine_id = uuid.uuid4().hex
    params = {
        "login_version": "1", "auth_from": "solo", "login_channel": "native_ide",
        "plugin_version": "2.3.24254", "auth_type": "local",
        "client_id": CLIENT_ID, "redirect": "0", "login_trace_id": trace,
        "auth_callback_url": callback_url,
        "machine_id": machine_id, "device_id": device_id,
        "x_device_id": device_id, "x_machine_id": machine_id,
        "x_device_brand": "Mac14,7", "x_device_type": "mac",
        "x_os_version": "macOS 26.4.1", "x_env": "",
        "x_app_version": "0.1.7", "x_app_type": "stable",
        "hide_saas_login": "true",
    }
    with _oauth_lock:
        now = time.time()
        _prune_oauth(now)
        _oauth[trace] = {"at": now, "status": "pending", "message": "", "account": ""}
    return trace, AUTH_URL + "?" + urlencode(params)


def oauth_status(trace):
    with _oauth_lock:
        row = _oauth.get(trace)
        if row is None:
            return None
        return {"status": row["status"], "message": row["message"],
                "account": row["account"],
                "expired": time.time() - row["at"] > OAUTH_TTL}


def _claim_trace(trace):
    with _oauth_lock:
        now = time.time()
        if trace:
            return trace if trace in _oauth else ""
        # 个别回调不带 trace：只有在恰好一个待授权会话时才认领（并限时）。
        pending = [key for key, row in _oauth.items()
                   if row["status"] == "pending" and now - row["at"] <= OAUTH_TTL]
        return pending[0] if len(pending) == 1 else ""


def _finish_oauth(trace, status, message, account=""):
    if not trace:
        return
    with _oauth_lock:
        row = _oauth.get(trace)
        if row is not None:
            row.update({"status": status, "message": message, "account": account})


def _upsert_oauth_account(accounts_dir, patch):
    config = wb_settings.trae_config(accounts_dir)
    existing = None
    if patch.get("user_id"):
        existing = next((account for account in config["accounts"]
                         if account.get("user_id") == patch["user_id"]), None)
    if existing is None:
        existing = next((account for account in config["accounts"]
                         if account.get("jwt") == patch.get("jwt")), None)
    if existing is not None:
        patch = dict(patch, uid=existing["uid"])
    return wb_settings.set_trae_account(accounts_dir, patch)


def accept_oauth_callback(query, accounts_dir):
    """处理 Trae 授权回调；返回 (ok, message, trace, account_name)。"""
    values = {key: _query_value(value) for key, value in (query or {}).items()}
    trace = (values.get("loginTraceID") or values.get("login_trace_id")
             or values.get("loginTraceId") or "")
    claimed = _claim_trace(trace)
    trace = claimed or trace
    if not claimed:
        return False, "授权会话不存在或已过期，请回到面板重新发起授权", trace, ""
    user_jwt = _query_json(values.get("userJwt") or values.get("user_jwt"))
    user_info = _query_json(values.get("userInfo") or values.get("user_info"))
    token = str(user_jwt.get("Token") or user_jwt.get("token") or "")
    refresh = str(user_jwt.get("RefreshToken") or user_jwt.get("refreshToken")
                  or values.get("refreshToken") or values.get("refresh_token") or "")
    user_id = str(user_info.get("UserID") or user_info.get("userId")
                  or user_info.get("userID") or values.get("userId") or "").strip()
    region = str(user_info.get("Region") or values.get("region") or "CN").upper()
    client_id = str(user_jwt.get("ClientID") or user_jwt.get("clientId") or CLIENT_ID)
    if not token and refresh:
        auth_host = str(values.get("host") or (AUTH_HOSTS["sg"] if region not in
                                               ("CN", "") else AUTH_HOSTS["cn"]))
        try:
            exchanged = _exchange_token(auth_host, refresh, user_id, client_id)
        except HTTPError as exc:
            message = "Trae 授权码兑换失败：%s" % (exc.reason or exc)
            _finish_oauth(trace, "error", message)
            return False, message, trace, ""
        token = exchanged["token"]
        refresh = exchanged["refresh_token"] or refresh
        user_id = str(exchanged["user_id"] or user_id).strip()
    if not token:
        message = "未收到有效的 Trae 授权凭证，请确认已在浏览器里登录 trae.cn"
        _finish_oauth(trace, "error", message)
        return False, message, trace, ""
    edition = "cn" if region in ("CN", "") else "sg"
    name = str(user_info.get("ScreenName") or user_info.get("screenName")
               or user_info.get("UserName") or "").strip()[:80]
    if not name:
        name = ("Trae " + user_id)[:80] if user_id else "Trae 账号"
    try:
        config = _upsert_oauth_account(accounts_dir, {
            "name": name, "edition": edition, "jwt": token,
            "refresh_token": refresh, "user_id": user_id, "enabled": True})
    except ValueError as exc:
        message = "保存 Trae 账号失败：%s" % exc
        _finish_oauth(trace, "error", message)
        return False, message, trace, ""
    account = next((row for row in config["accounts"]
                    if row.get("user_id") == user_id), None)
    account_name = account["name"] if account else name
    _finish_oauth(trace, "done", "授权成功", account_name)
    return True, "授权成功", trace, account_name


# --------------------------------------------------------------------- 目录

def _descriptor(raw, function):
    cfg = dict(raw)
    for field in ("features", "reasoning_effort_config", "display_config"):
        value = cfg.get(field)
        if isinstance(value, str):
            try:
                parsed = json.loads(value)
            except ValueError:
                parsed = None
            cfg[field] = parsed if isinstance(parsed, dict) else {}
    name = str(cfg.get("name") or "").strip()
    config_name = str(cfg.get("config_name") or cfg.get("configName") or name
                      or cfg.get("model_name") or cfg.get("modelName") or "").strip()
    cfg["config_name"] = config_name
    cfg["model_name"] = cfg.get("model_name") or cfg.get("modelName") or config_name
    cfg["config_source"] = cfg.get("config_source") or 1
    cfg["provider"] = cfg.get("provider") or ""
    cfg["_function"] = function
    return cfg


def _group_models(payload):
    """从目录回包提取 (agent 组模型, work 组模型) 两本字典。"""
    data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    groups = data.get("list")
    if not isinstance(groups, list):
        return {}, {}
    models = {}
    work_models = {}
    for group in groups:
        if not isinstance(group, dict):
            continue
        function = str(group.get("function") or group.get("agent_type") or "").strip().lower()
        if function == "solo_work_remote":
            target = work_models
        elif not function or "agent" in function:
            target = models
        else:
            # design 等其它执行器暂不接。
            continue
        rows = group.get("models")
        if not isinstance(rows, list):
            continue
        for raw in rows:
            if not isinstance(raw, dict):
                continue
            descriptor = _descriptor(raw, function)
            name = descriptor["config_name"]
            if not name or not _MODEL_ID.fullmatch(name):
                continue
            target.setdefault(name, descriptor)
    return models, work_models


def _catalog_key(account, config):
    edition, _auth_host, base = _hosts(account, config)
    return edition, base, sha256(str(account.get("jwt") or "").encode()).hexdigest()


def _fetch_catalogue(account, config, accounts_dir):
    edition, _auth_host, base = _hosts(account, config)
    url = (base + "/models?functions=" + MODEL_FUNCTIONS.replace(",", "%2C")
           + "&show_custom_model=true")

    def call(token):
        # 目录在 /v1/models 热路径上读，超时保持短；拿不到就沿用上次快照。
        response = _open(url, _web_headers(edition, token, stream=False),
                         timeout=8,
                         opener=_account_opener(account, config, accounts_dir))
        try:
            with response:
                return _read_json(response, url)
        except HTTPError:
            raise

    payload = _with_token(account, config, accounts_dir, call)
    models, work_models = _group_models(payload)
    if not models:
        raise _error(url, 502, "Trae 未返回可用的模型目录")
    return models, work_models


def refresh_catalog(config, *, force=False, accounts_dir=None):
    """按账号刷新目录缓存；读目录失败时保留上一份快照。"""
    if not configured(config):
        return
    accounts = active_accounts(config)
    live = {_catalog_key(account, config) for account in accounts}
    with _lock:
        for key in list(_catalog):
            if key not in live:
                _catalog.pop(key, None)
    for account in accounts:
        key = _catalog_key(account, config)
        with _lock:
            previous = _catalog.get(key)
        if previous and not force:
            ttl = CATALOG_RETRY if previous["failed"] else CATALOG_TTL
            if time.monotonic() - previous["checked_at"] < ttl:
                continue
        try:
            models, work_models = _fetch_catalogue(account, config, accounts_dir)
            fetched_at, failed, error = time.time(), False, ""
        except (HTTPError, URLError, OSError, ValueError) as exc:
            models = previous["models"] if previous else {}
            work_models = previous.get("work_models") or {} if previous else {}
            fetched_at = previous["fetched_at"] if previous else None
            failed = True
            error = str(getattr(exc, "reason", "") or exc)[:200]
        # 取目录时可能刚轮换过 JWT（key 变了），落盘按最新凭证记账。
        with _lock:
            _catalog[_catalog_key(account, config)] = {
                "models": models, "work_models": work_models,
                "fetched_at": fetched_at,
                "checked_at": time.monotonic(), "failed": failed,
                "error": error}


def _models_for(config):
    """合并所有启用账号的目录（去重，先到先得）。"""
    models = {}
    for account in active_accounts(config):
        with _lock:
            snapshot = _catalog.get(_catalog_key(account, config))
        if snapshot:
            for name, descriptor in snapshot["models"].items():
                models.setdefault(name, descriptor)
    return models


def _descriptor_int(descriptor, *names):
    for name in names:
        value = descriptor.get(name)
        if isinstance(value, bool):
            continue
        try:
            number = int(value)
        except (TypeError, ValueError):
            continue
        if number > 0:
            return number
    return None


def _reasoning_levels(descriptor):
    config = descriptor.get("reasoning_effort_config")
    if not isinstance(config, dict):
        return []
    if config.get("support_thinking") is not True:
        return []
    options = config.get("options")
    if isinstance(options, str):
        try:
            options = json.loads(options)
        except ValueError:
            options = []
    levels = []
    for item in options if isinstance(options, list) else []:
        level = _EFFORT_ALIASES.get(str(item or "").strip().lower())
        if level and level not in levels:
            levels.append(level)
    return [level for level in _LEVELS if level in levels]


def _model_entry(name, descriptor):
    limits = {"context_length": _descriptor_int(
        descriptor, "context_window_tokens", "context_window_size"),
        "context_window": _descriptor_int(
            descriptor, "context_window_tokens", "context_window_size"),
        "max_output_tokens": _descriptor_int(descriptor, "max_tokens", "max_output_tokens"),
        "max_output": _descriptor_int(descriptor, "max_tokens", "max_output_tokens")}
    multimodal = descriptor.get("multimodal")
    if not isinstance(multimodal, bool):
        features = descriptor.get("features")
        nested = features.get("multimodal") if isinstance(features, dict) else None
        multimodal = nested.get("enable") if isinstance(nested, dict) else nested
    modality = ["text", "image"] if multimodal is True else ["text"]
    levels = _reasoning_levels(descriptor)
    entry = {"id": name, "object": "model", "owned_by": ROUTE,
             "name": descriptor.get("display_name")
                     or descriptor.get("display_model_name") or name,
             "input_modalities": modality,
             "supports_vision": multimodal is True,
             "supports_tool_calls": True,
             "supports_reasoning": bool(levels),
             "reasoning_can_disable": True if levels else None,
             "reasoning_efforts": [_PUBLIC_EFFORTS[level] for level in levels],
             "reasoning_default_effort": "medium" if levels else None}
    for key, value in limits.items():
        if value:
            entry[key] = value
    return entry


def model_entries(config):
    models = _models_for(config)
    if not models:
        refresh_catalog(config)
        models = _models_for(config)
    entries = [_model_entry(name, descriptor) for name, descriptor in models.items()]
    if models:
        # Work 执行器（SOLO Work 层，auto 选型）对等暴露：请求 trae/work 即走。
        entries.append({
            "id": "work", "object": "model", "owned_by": ROUTE,
            "name": "Trae Work（自动选型）",
            "description": "Trae SOLO Work 执行器：上游在 Work 层模型清单内自动选型，"
                           "回合会运行沙箱任务，消耗与 Agent 同一积分池（单回合更贵）",
            "input_modalities": ["text"], "supports_vision": False,
            "supports_tool_calls": True, "supports_reasoning": False,
            "context_length": 200000, "context_window": 200000})
    return entries


def catalog_last_error(config):
    """最近一次目录拉取失败的原因（多账号取第一个非空的）。"""
    for account in active_accounts(config):
        with _lock:
            snapshot = _catalog.get(_catalog_key(account, config))
        if snapshot and snapshot.get("failed") and snapshot.get("error"):
            return snapshot["error"]
    return ""


def catalog_meta(config):
    snapshots = []
    for account in active_accounts(config):
        with _lock:
            snapshot = _catalog.get(_catalog_key(account, config))
        if snapshot:
            snapshots.append(snapshot)
    return {"source": ROUTE,
            "docs_url": DOCS_URL,
            "fetched_at": max((row["fetched_at"] for row in snapshots
                               if row.get("fetched_at")), default=None),
            "stale": any(row.get("failed") for row in snapshots),
            "error": catalog_last_error(config),
            "official_models": list(_models_for(config))}


# --------------------------------------------------------------- 积分/额度

def _credit_number(value):
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(str(value).strip())
    except (TypeError, ValueError):
        return None
    if number != number or number in (float("inf"), float("-inf")):
        return None
    return number


def _credit_text(number):
    if number is None:
        return ""
    if number == int(number):
        return str(int(number))
    return ("%.2f" % number).rstrip("0").rstrip(".")


def _parse_credits(payload):
    """从 ide_user_ent_usage 的权益包列表里汇总积分。

    只有带 `credits_limit` 的包是积分包（product_type=2）；`credits_limit=-1`
    表示不限量。feature 开关包（product_type=0）没有这个字段，跳过。
    """
    packs = payload.get("user_entitlement_pack_list")
    packs = packs if isinstance(packs, list) else []
    total, used = 0.0, 0.0
    unlimited = False
    parallel_limits = []
    for pack in packs:
        if not isinstance(pack, dict):
            continue
        status = str(pack.get("status") or "").strip().lower()
        if status in ("expired", "terminated", "inactive", "4", "5"):
            continue
        base = pack.get("entitlement_base_info")
        base = base if isinstance(base, dict) else {}
        quota = base.get("quota")
        if not isinstance(quota, dict):
            extra = base.get("product_extra")
            subscription = extra.get("subscription_extra") if isinstance(extra, dict) else None
            quota = subscription.get("quota") if isinstance(subscription, dict) else {}
        quota = quota if isinstance(quota, dict) else {}
        parallel = _credit_number(quota.get("solo_agent_parallel_limit"))
        if parallel is not None and parallel >= 1:
            parallel_limits.append(int(parallel))
        limit = _credit_number(quota.get("credits_limit"))
        if limit is None:
            continue
        usage = pack.get("usage")
        usage = usage if isinstance(usage, dict) else {}
        amount = _credit_number(usage.get("credits_amount")) or 0.0
        if limit == -1:
            unlimited = True
        elif limit >= 0:
            total += limit
        if amount >= 0:
            used += amount
    remaining = None
    if not unlimited:
        remaining = max(total - used, 0.0)
    identity = payload.get("user_pay_identity_str")
    identity = identity if isinstance(identity, str) else ""
    if not identity:
        identity = payload.get("userPayIdentityText")
        identity = identity if isinstance(identity, str) else ""
    return {"account_tier": identity,
            "total": "∞" if unlimited else _credit_text(total),
            "used": _credit_text(used),
            "remaining": "∞" if unlimited else _credit_text(remaining),
            "unlimited": unlimited,
            "parallel_limit": max(parallel_limits) if parallel_limits else None}


def credits(config, account, accounts_dir=None):
    """查询账号的积分权益（面板「刷新余额」用）。"""
    edition, auth_host, _base = _hosts(account, config)
    url = auth_host + "/trae/api/v2/pay/ide_user_ent_usage"
    body = {"require_usage": True, "req_source": 0}

    def call(token):
        response = _open(url, _web_headers(edition, token, stream=False),
                         body, timeout=20,
                         opener=_account_opener(account, config, accounts_dir))
        with response:
            payload = _read_json(response, url)
        code = payload.get("code")
        if code not in (None, 0, "0"):
            raise _error(url, 502, "Trae 积分查询失败：%s" % (
                payload.get("message") or payload.get("msg") or code))
        return payload

    payload = _with_token(account, config, accounts_dir, call)
    result = _parse_credits(payload)
    result["is_available"] = True
    with _lock:
        _credits[account["uid"]] = {"data": result, "at": time.monotonic(),
                                    "failed": False}
    return result


def credits_cached(uid):
    """面板快照用的缓存值；没有成功拉过就返回 None，绝不阻塞网络。
    刷新失败时保留上一份数据，只是让 TTL 退到快速重试档。"""
    with _lock:
        row = _credits.get(uid)
    if row is None:
        return None
    return row.get("data") or None


def refresh_credits(config, accounts_dir=None, *, force=False):
    """刷新所有启用账号的积分缓存；失败保留上一份。"""
    now = time.monotonic()
    for account in active_accounts(config):
        with _lock:
            previous = _credits.get(account["uid"])
        if previous and not force:
            ttl = CREDITS_RETRY if previous.get("failed") else CREDITS_TTL
            if now - previous["at"] < ttl:
                continue
        try:
            credits(config, account, accounts_dir)
        except (HTTPError, URLError, OSError, ValueError):
            with _lock:
                row = _credits.get(account["uid"])
                if row is None:
                    _credits[account["uid"]] = {"data": None, "at": now,
                                                "failed": True}
                else:
                    row["at"] = now
                    row["failed"] = True


def refresh_credits_async(accounts_dir, *, force=False):
    """面板快照顺手触发一次后台刷新；有 TTL 节流，跑着就不重复开线程。"""
    with _lock:
        if _credits_thread["running"]:
            return
        _credits_thread["running"] = True

    def worker():
        try:
            config = wb_settings.trae_config(accounts_dir)
            if configured(config):
                refresh_credits(config, accounts_dir, force=force)
        except Exception:
            pass
        finally:
            with _lock:
                _credits_thread["running"] = False

    threading.Thread(target=worker, daemon=True,
                     name="trae-credits-refresh").start()


def _match_model(models, wanted):
    descriptor = models.get(wanted)
    if descriptor is not None:
        return descriptor
    lowered = wanted.casefold()
    for name, candidate in models.items():
        values = (name, candidate.get("model_name"), candidate.get("display_name"),
                  candidate.get("display_model_name"))
        if any(str(value or "").strip().casefold() == lowered for value in values):
            return candidate
    return None


def _resolve_model(config, account, model, accounts_dir):
    wanted = str(model or "").strip()
    models = _models_for(config)
    if not models:
        refresh_catalog(config, accounts_dir=accounts_dir)
        models = _models_for(config)
    descriptor = _match_model(models, wanted)
    if descriptor is None and not models:
        # 目录还没拿到（首次启动 / 刚加账号）时才强制再拉一次。
        refresh_catalog(config, force=True, accounts_dir=accounts_dir)
        models = _models_for(config)
        descriptor = _match_model(models, wanted)
    if descriptor is None and not models:
        # 目录整体不可用（拉取失败 / 从未成功）：这是 503 可重试，绝不能谎报
        # 成 404 model_not_found 让客户端把回合判死。
        detail = catalog_last_error(config) or "上游 /models 拉取失败"
        raise _error(API_HOSTS[DEFAULT_EDITION], 503,
                     "Trae 模型目录不可用：" + detail, retry_account=True)
    if descriptor is None:
        raise _error(API_HOSTS[DEFAULT_EDITION], 400,
                     "Trae 账号下没有该模型：" + wanted
                     + "（目录共 %d 个）" % len(models))
    return descriptor


# --------------------------------------------------------------------- 请求体

def _text_of(value):
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        parts = []
        for part in value:
            if isinstance(part, str):
                parts.append(part)
            elif isinstance(part, dict):
                if str(part.get("type") or "").lower() in ("reasoning", "thinking",
                                                           "reasoning_text"):
                    continue
                text = part.get("text")
                if not isinstance(text, str):
                    text = part.get("content")
                if isinstance(text, str):
                    parts.append(text)
        return "".join(parts)
    return ""


def _serialize_tool_calls(calls):
    rows = []
    for call in calls if isinstance(calls, list) else []:
        if not isinstance(call, dict):
            continue
        function = call.get("function") if isinstance(call.get("function"), dict) else {}
        arguments = function.get("arguments")
        try:
            arguments = json.loads(arguments) if isinstance(arguments, str) else arguments
        except ValueError:
            pass
        rows.append({"id": call.get("id") or "",
                     "name": function.get("name") or call.get("name") or "",
                     "input": arguments if isinstance(arguments, (dict, list)) else {}})
    if not rows:
        return ""
    return ("Client tool history (already handled; do not repeat):\n"
            + json.dumps(rows, ensure_ascii=False, separators=(",", ":")))


def _flatten_messages(messages):
    parts = []
    for message in messages if isinstance(messages, list) else []:
        if not isinstance(message, dict):
            continue
        role = str(message.get("role") or "user").lower()
        content = _text_of(message.get("content"))
        if role == "system":
            parts.append("[System]\n" + content)
        elif role == "assistant":
            segments = [content] if content else []
            history = _serialize_tool_calls(message.get("tool_calls"))
            if history:
                segments.append(history)
            if segments:
                parts.append("[Assistant]\n" + "\n\n".join(segments))
        elif role == "tool":
            status = "failed" if message.get("is_error") else "succeeded"
            parts.append("[Client Tool Result: %s %s status=%s]\n%s" % (
                message.get("tool_call_id") or "unknown",
                message.get("name") or "tool", status, content))
        else:
            parts.append(content)
    text = "\n\n".join(part for part in parts if part)
    return text


# --------------------------------------------------------------- 图片输入

def _has_images(messages):
    """remote 通道目前不认网页版的媒体块（实测被忽略 / 409），带图请求直接
    拒绝，宁可明确报错也不要静默丢图让模型胡猜。"""
    for message in messages if isinstance(messages, list) else []:
        if not isinstance(message, dict):
            continue
        content = message.get("content")
        if not isinstance(content, list):
            continue
        for part in content:
            if not isinstance(part, dict):
                continue
            if str(part.get("type") or "").strip().lower() in (
                    "image_url", "input_image", "image"):
                return True
    return False
_TOOL_SCHEMA_BUDGET = 48_000


def _compact_signatures(definitions):
    """超大工具集只保留名字与顶层参数类型/必填项，避免把工具说明挤没。"""
    signatures = []
    for definition in definitions:
        parameters = definition.get("parameters")
        properties = parameters.get("properties") if isinstance(parameters, dict) else {}
        signature = {"name": definition["name"]}
        fields = {}
        if isinstance(properties, dict):
            for name, spec in properties.items():
                kind = spec.get("type") if isinstance(spec, dict) else None
                fields[str(name)] = str(kind or "any")
        if fields:
            signature["fields"] = fields
        required = parameters.get("required") if isinstance(parameters, dict) else None
        if isinstance(required, list) and required:
            signature["required"] = [str(item) for item in required]
        signatures.append(signature)
    return {"available_tools": [item["name"] for item in definitions],
            "signatures": signatures,
            "note": "Full schemas exceeded the prompt budget; use these field "
                    "signatures and ask the user when an argument is unclear."}


def _tool_payload(definitions):
    full = json.dumps(definitions, ensure_ascii=False, separators=(",", ":"),
                      sort_keys=True)
    if len(full) <= _TOOL_SCHEMA_BUDGET:
        return full
    return json.dumps(_compact_signatures(definitions), ensure_ascii=False,
                      separators=(",", ":"), sort_keys=True)


def _declared_tool_names(tools):
    names = set()
    for tool in tools if isinstance(tools, list) else []:
        if not isinstance(tool, dict):
            continue
        function = tool.get("function") if isinstance(tool.get("function"), dict) else tool
        name = function.get("name")
        if isinstance(name, str) and name.strip():
            names.add(name.strip())
    return names


def _tool_prompt(tools, tool_choice, parallel_tool_calls):
    definitions = []
    for tool in tools:
        if not isinstance(tool, dict):
            continue
        function = tool.get("function") if isinstance(tool.get("function"), dict) else tool
        name = function.get("name")
        if not isinstance(name, str) or not name:
            continue
        definitions.append({"name": name,
                            "description": function.get("description") or "",
                            "parameters": function.get("parameters") or {}})
    lines = [
        "You are Trae connected to the user's local application.",
        "The caller client owns tools that run on the user's machine.",
        "Client tools are NOT native/server functions: never invoke them through "
        "function calling or any built-in tool, and never fall back to server "
        "tools to reach the caller's files. The only way to call a client tool "
        "is the text block below.",
        "To use tools, emit only one or more JSON blocks and include no prose or "
        "final answer in that turn:",
        '<opencode_tool_call>{"name":"tool_name","input":{}}</opencode_tool_call>',
        "Do not invent an id field; the client assigns call ids. Keep file paths "
        "exactly as the user or the tool result gave them.",
        "A tool request, plan, or assistant narration is not execution proof. If "
        "the matching client result reports failure, state the failure or request "
        "a corrective client tool; never report the operation as completed.",
        "Available client tool definitions and input schemas (JSON):",
        _tool_payload(definitions),
    ]
    if tool_choice == "none":
        lines.append("Tool choice is none: do not request a tool.")
    elif tool_choice == "required":
        lines.append("Tool choice is required: request an available client tool "
                     "before answering.")
    elif isinstance(tool_choice, dict):
        selected = tool_choice.get("function", tool_choice)
        name = selected.get("name") if isinstance(selected, dict) else None
        if name:
            lines.append("Tool choice requires the client tool named %s." % name)
    if parallel_tool_calls is False:
        lines.append("Request at most one tool per turn.")
    lines.append(_STYLE_PROMPT)
    return "\n".join(lines)


def _requested_level(payload):
    """把客户端的思考强度映射到 Trae 的 light/high/extra_high。"""
    thinking = payload.get("thinking")
    if isinstance(thinking, dict) and thinking.get("type") == "disabled":
        return ""
    candidates = [payload.get("reasoning_effort"), payload.get("reasoningEffort")]
    reasoning = payload.get("reasoning")
    if isinstance(reasoning, dict):
        candidates.append(reasoning.get("effort"))
    if isinstance(thinking, dict):
        candidates.append(thinking.get("effort") or thinking.get("level"))
    for value in candidates:
        level = _EFFORT_ALIASES.get(str(value or "").strip().lower().replace(" ", "_"))
        if level:
            return level
    return ""


def _apply_effort(descriptor, payload):
    levels = _reasoning_levels(descriptor)
    requested = _requested_level(payload)
    updated = dict(descriptor)
    if not requested or not levels:
        updated.pop("reasoning_effort", None)
        updated.pop("reasoning_effort_level", None)
        return updated, ""
    level = requested if requested in levels else levels[0]
    if "reasoning_effort_level" in updated:
        updated["reasoning_effort_level"] = level
        updated.pop("reasoning_effort", None)
    else:
        updated["reasoning_effort"] = level
        updated.pop("reasoning_effort_level", None)
    return updated, level


def _session_id(account, descriptor):
    material = "\x1f".join((str(account["uid"]),
                            str(descriptor.get("config_name") or ""), "trae-remote-v1"))
    digest = sha256(material.encode("utf-8")).hexdigest()
    return str(uuid.UUID(digest[:32]))


def _common_params(account, edition, session_id):
    intl = edition == "sg"
    return json.dumps({
        "language": "en-us" if intl else "zh-cn",
        "app_language": LANGUAGE[edition],
        "quality": "stable",
        "app_version": APP_VERSION,
        "web_id": "",
        "user_identity": "Free",
        "is_freshman": "0",
        "biz_user_id": str(account.get("user_id") or ""),
        "user_unique_id": "",
        "scope": "marscode-us" if intl else "marscode-cn",
        "tenant": "marscode",
        "region": "US-East" if intl else "cn",
        "aiRegion": "US-East" if intl else "cn",
        "is_privacy_mode": 0,
        "privacy_mode": "off",
        "solo_chat_mode": "code",
        "biz_session_id": session_id,
    }, ensure_ascii=False)


def _is_work_model(model):
    return str(model or "").strip().lower() in (
        "work", "work-auto", "work/auto", "solo-work", "solo_work_remote")


def _work_common_params(account, edition, session_id):
    """SOLO Work 层的 common_params：上游按这套桌面字段识别 Work 客户端。"""
    intl = edition == "sg"
    uid = str(account.get("user_id") or "")
    digest = sha256(("trae" + uid).encode("utf-8")).hexdigest()
    device_id = str(int(digest[:32], 16) % 10 ** 16).zfill(16)
    machine_id = sha256("\x1f".join(
        (uid, device_id, "traework-linux-probe")).encode("utf-8")).hexdigest()
    local_device_id = "aha-" + sha256(
        ("local-" + uid + "-" + device_id).encode("utf-8")).hexdigest()[:32]
    return json.dumps({
        "language": "en-us" if intl else "zh-cn",
        "app_language": LANGUAGE[edition], "quality": "stable",
        "app_version": "3.3.96", "web_id": "", "user_identity": "Free",
        "is_freshman": "0", "biz_user_id": uid, "user_unique_id": "",
        "scope": "marscode-us" if intl else "marscode",
        "tenant": "marscode",
        "region": "US" if intl else "CN", "aiRegion": "US" if intl else "CN",
        "is_privacy_mode": 0, "privacy_mode": "off", "solo_chat_mode": "work",
        "icube_uid": uid, "user_id": uid, "device_id": device_id,
        "local_device_id": local_device_id, "machine_id": machine_id,
        "arch": "x64", "system": "linux", "build_version": "2.3.79946",
        "vscode_version": "1.107.1", "os_name": "linux",
        "os_version": "Linux x64", "os_release": "6.1", "platform": "electron",
        "device_model": "TraeCode Linux", "device_manufacturer": "TraeCode",
        "cpu": "x86_64", "cpu_brand": "x86_64", "cpu_speed": 0, "memory": 0,
        "chat_mode": 1, "identity": "", "identity_str": "",
        "product_code": "SOLO_Lite", "message_source": "manual",
        "biz_session_id": session_id,
    }, ensure_ascii=False)


def _build_work_body(payload, account, edition):
    """Work 执行器（solo_work_remote）的 create 请求体：auto 选型。"""
    query = _query_text(payload)
    session_id = _session_id(account, {"config_name": "work"})
    initial = {
        "chat_session_id": "", "content": [], "query": query,
        "model_name": "", "agent_type": "solo_work_remote",
        "agent_id": "solo_work_remote", "model_selection_strategy": "auto",
        "common_params": _work_common_params(account, edition, session_id),
        "__hit_shared_artifact_and_workroom": True, "__hit_my_space": True,
    }
    return {"mode": "work", "environment_id": "default",
            "initial_message": initial, "env": "remote",
            "auto_create_project": False, "origin": "web"}


def _query_text(payload):
    """OpenAI 消息 → 上游 query 文本（系统提示/工具协议在前，超长从头截断）。"""
    messages = payload.get("messages") if isinstance(payload.get("messages"), list) else []
    tools = payload.get("tools") if isinstance(payload.get("tools"), list) else []
    if _has_images(messages):
        raise _error(API_HOSTS[DEFAULT_EDITION], 400,
                     "Trae 渠道暂不支持图片输入：请去掉图片附件，或改用其它多模态渠道")
    history = _flatten_messages(messages)
    if tools:
        prompt = _tool_prompt(tools, payload.get("tool_choice"),
                              payload.get("parallel_tool_calls"))
    else:
        prompt = _STYLE_PROMPT
    # 超长历史从**头部**截断：系统提示与工具协议在最前面，绝不能先被砍掉。
    budget = max(4000, MAX_QUERY_CHARS - len(prompt))
    if len(history) > budget:
        history = history[-budget:]
    query_text = "[System]\n" + prompt + ("\n\n" + history if history else "")
    return json.dumps([{"type": "text", "data": {"content": query_text}}],
                      ensure_ascii=False)


def _build_body(payload, account, descriptor, edition):
    query = _query_text(payload)
    custom_model, _level = _apply_effort(descriptor, payload)
    session_id = _session_id(account, descriptor)
    initial = {
        "chat_session_id": "",
        "content": [],
        "query": query,
        "model_name": custom_model.get("config_name") or descriptor["config_name"],
        "agent_type": "solo_agent_remote",
        "agent_id": "solo_agent_remote",
        "model_selection_strategy": "manual",
        "model_config_source": int(custom_model.get("config_source") or 1),
        "model_is_preset": bool(custom_model.get("is_preset", True)),
        "model_provider": str(custom_model.get("provider") or ""),
        "custom_model": custom_model,
        "common_params": _common_params(account, edition, session_id),
    }
    return {"mode": "code", "environment_id": "default",
            "initial_message": initial, "env": "remote",
            "auto_create_project": False, "origin": "web"}


def _http_detail(exc, limit=400):
    """读取错误响应体的一小段，供错误信息与日志定位；不含请求凭证。"""
    try:
        raw = exc.read(limit)
    except Exception:
        return ""
    if isinstance(raw, bytes):
        return raw.decode("utf-8", "replace").strip()
    return str(raw).strip()


def _create_session(base, edition, token, body, timeout=60, opener=None,
                    on_conflict=None):
    url = base + "/chat_sessions"
    # 上游两种占用，语义完全不同（2026-12-09 实测定论）：
    #   * 409 991210 operation_in_progress：上一回合（或上一次被 409 的尝试
    #     在上游登记的会话）正在收尾，窗口 ~1-2 分钟。**每次重试的 create
    #     都会在上游再登记一个会话、把窗口往后推**——所以绝不重试：回收
    #     一次（孤儿 + 幽灵会话）后立刻回 429 交还调用方。
    #   * 429 991502 solo_agent_parallel_limit：并发真满（running 计数只算
    #     真会话），不会登记新会话，短退避两试后按可重试 429 上报。
    in_progress = False
    parallel = False
    detail = ""
    status = 0
    for attempt in range(len(_CREATE_429_PARALLEL_SLEEPS) + 1):
        if attempt:
            time.sleep(_CREATE_429_PARALLEL_SLEEPS[attempt - 1])
        try:
            response = _open(url, _web_headers(edition, token, stream=False),
                             body, timeout=timeout, opener=opener)
        except HTTPError as exc:
            status = exc.code
            detail = _http_detail(exc)
            _close_quietly(exc)
            in_progress = status == 409 and ("operation_in_progress" in detail
                                             or "991210" in detail)
            parallel = status == 429 and ("parallel" in detail
                                          or "991502" in detail)
            if in_progress:
                if on_conflict is not None:
                    try:
                        on_conflict()
                    except Exception:
                        pass
                raise _error(url, 429,
                             "Trae 账号上一回合收尾中（operation_in_progress）："
                             "约 1-2 分钟自动恢复。频繁重试会在上游多登记会话、"
                             "把恢复窗口越推越远，请稍候再试或改用其它渠道/账号",
                             retry_account=True) from None
            if parallel and attempt < len(_CREATE_429_PARALLEL_SLEEPS):
                continue
            if status in (401, 403):
                raise _error(url, 401, "Trae 拒绝了当前凭证") from None
            if status == 429 or status == 409:
                reason = "并发已满（每账号 2 个并行回合）" if parallel or status == 429 \
                    else "会话被上游拒绝"
                raise _error(url, 429,
                             "Trae 账号占用中：%s。请稍后再试或改用其它渠道/账号"
                             % reason,
                             retry_account=True) from None
            if status == 400:
                raise _error(url, 400, "Trae 拒绝了模型或请求参数" +
                             (": " + detail if detail else "")) from None
            raise _error(url, 502, "Trae 会话创建失败 (%s)%s" % (
                status, ": " + detail if detail else ""), retry_account=True) from None
        except (URLError, OSError):
            raise _error(url, 502, "无法连接 Trae 上游", retry_account=True) from None
        with response:
            payload = _read_json(response, url)
        data = payload.get("data") if isinstance(payload.get("data"), dict) else payload
        session_id = str(data.get("chat_session_id") or "")
        message_id = str(data.get("message_id") or "")
        if session_id and message_id:
            return session_id, message_id
        code = payload.get("code")
        message = payload.get("message") or payload.get("msg") or ""
        text = "Trae 会话创建失败"
        if code not in (None, 0, "0") or message:
            text += "：%s %s" % (code if code is not None else "", message)
        elif payload:
            # 上游回了 200 但没有回合 id（配额/队列/风控的软拒绝都长这样），
            # 把原始回包前一段带上，否则只剩一句无法定位的失败。
            text += "：" + json.dumps(payload, ensure_ascii=False)[:300]
        raise _error(url, 502, text.strip())


# --------------------------------------------------------------------- 事件流

def _event_name(value):
    text = str(value or "").strip()
    if not text:
        return ""
    text = re.sub(r"(?<!^)([A-Z])", r"_\1", text).lower()
    aliases = {"responsedone": "done", "streamdone": "done",
               "tokenusage": "token_usage", "modelconfig": "model_config",
               "planitem": "plan_item", "chatdone": "done"}
    return aliases.get(text.replace("_", ""), text)


def _iter_events(response):
    """逐行解析上游 SSE，产出 (事件名, JSON 载荷)。"""
    event = ""
    for raw in response:
        line = raw.decode("utf-8", "replace").rstrip("\r\n") \
            if isinstance(raw, bytes) else str(raw).rstrip("\r\n")
        if not line or line.startswith(":"):
            if not line:
                event = ""
            continue
        if line.startswith("event:"):
            event = line[6:].strip()
            continue
        if not line.startswith("data:"):
            continue
        text = line[5:].strip()
        if text == "[DONE]":
            yield "done", {}
            return
        try:
            data = json.loads(text)
        except ValueError:
            continue
        if not isinstance(data, dict):
            data = {"value": data}
        yield _event_name(event or data.get("event") or "message"), data


def _visible_text(raw):
    """去掉已完成的工具块，并把未完成的块尾巴藏起来。"""
    if not raw:
        return ""
    lowered = raw.lower()
    cut = len(lowered)
    cursor = 0
    while True:
        start = lowered.find(_TOOL_TAG, cursor)
        if start < 0:
            break
        end = lowered.find(_TOOL_CLOSE, start + len(_TOOL_TAG))
        if end < 0:
            cut = min(cut, start)
            break
        cursor = end + len(_TOOL_CLOSE)
    text = raw[:cut]
    lowered = text.lower()
    cursor = 0
    while True:
        start = lowered.find(_TOOL_TAG, cursor)
        if start < 0:
            break
        end = lowered.find(_TOOL_CLOSE, start + len(_TOOL_TAG))
        if end < 0:
            break
        text = text[:start] + text[end + len(_TOOL_CLOSE):]
        lowered = text.lower()
        cursor = start
    tail = text.rfind("<")
    if tail >= 0 and _TOOL_TAG.startswith(text[tail:].lower()):
        text = text[:tail]
    return text


def _extract_tool_calls(raw):
    calls = []
    for match in _TOOL_BLOCK.finditer(raw or ""):
        try:
            payload = json.loads(match.group(1))
        except ValueError:
            continue
        if not isinstance(payload, dict):
            continue
        name = payload.get("name")
        if not isinstance(name, str) or not name:
            continue
        arguments = payload.get("input")
        if not isinstance(arguments, (dict, list)):
            arguments = payload.get("arguments") if isinstance(
                payload.get("arguments"), (dict, list)) else {}
        calls.append({"name": name, "arguments": arguments,
                      "key": json.dumps([name, arguments], sort_keys=True,
                                        ensure_ascii=False)})
    return calls


def _reasoning_of(data):
    # 新版 plan_item 带 reasoning_content（可能为空字符串），此时 thought 是
    # 可见答案而不是思考；把空字符串当成"没有"再回退到 thought 会让同一段
    # 文本既进 reasoning_content 又进 content。
    for key in ("reasoning_content", "reasoningContent"):
        if key in data:
            value = data.get(key)
            return value if isinstance(value, str) else ""
    for key in ("thought", "thinking"):
        value = data.get(key)
        if isinstance(value, dict):
            value = value.get("content") or value.get("text") or value.get("summary")
        if isinstance(value, str) and value.strip():
            return value
    return ""


def _message_text(data):
    for key in ("message", "agent_message", "assistant_message"):
        nested = data.get(key)
        if isinstance(nested, dict):
            text = _text_of(nested.get("content"))
            if not text:
                for name in ("text", "response", "answer", "output"):
                    value = nested.get(name)
                    if isinstance(value, str) and value:
                        text = value
                        break
            if text:
                return text
    text = _text_of(data.get("content"))
    if text:
        return text
    for name in ("text", "response", "answer", "output"):
        value = data.get(name)
        if isinstance(value, str) and value:
            return value
    return ""


def _tool_call_events(data):
    info = data.get("tool_call_info") or data.get("toolCallInfo")
    if not isinstance(info, dict):
        return []
    name = (info.get("toolCallName") or info.get("tool_call_name")
            or info.get("name") or "")
    if not isinstance(name, str) or not name:
        return []
    call_id = (info.get("tool_call_id") or info.get("toolCallId")
               or info.get("id") or "")
    arguments = info.get("params")
    if not isinstance(arguments, (dict, list)):
        arguments = {}
    if name == "finish":
        summary = arguments.get("summary") if isinstance(arguments, dict) else ""
        return [{"name": "", "arguments": {}, "summary": summary}] if summary else []
    return [{"name": name, "arguments": arguments, "id": str(call_id or ""),
             "key": json.dumps([str(call_id or ""), name, arguments],
                               sort_keys=True, ensure_ascii=False)}]


_USAGE_KEYS = {
    "prompt_tokens": ("prompt_tokens", "input_tokens", "inputTokens", "inputToken"),
    "completion_tokens": ("completion_tokens", "output_tokens", "outputTokens",
                          "outputToken"),
    "total_tokens": ("total_tokens", "totalTokens", "totalToken"),
}
_CACHED_TOKENS = ("cached_tokens", "cache_read_tokens", "cacheReadTokens",
                  "cachedTokens")
_REASONING_TOKENS = ("reasoning_tokens", "reasoningTokens")


def _usage_has_tokens(source):
    return any(name in source for names in _USAGE_KEYS.values() for name in names)


def _map_usage(source):
    # 上游把用量放在 usage / token_usage / metrics / data 下的一层或几层里。
    depth = 0
    while isinstance(source, dict) and depth < 4 and not _usage_has_tokens(source):
        nested = None
        for key in ("usage", "token_usage", "tokenUsage", "metrics", "data"):
            if isinstance(source.get(key), dict):
                nested = source[key]
                break
        if nested is None:
            break
        source = nested
        depth += 1
    if not isinstance(source, dict):
        return None
    result = {}
    for target, names in _USAGE_KEYS.items():
        for name in names:
            value = source.get(name)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                result[target] = int(value)
                break
    if not result:
        return None
    if not result.get("total_tokens"):
        result["total_tokens"] = (result.get("prompt_tokens") or 0) + \
            (result.get("completion_tokens") or 0)
    for name in _CACHED_TOKENS:
        value = source.get(name)
        if type(value) is int and value >= 0:
            result["prompt_tokens_details"] = {"cached_tokens": value}
            break
    for name in _REASONING_TOKENS:
        value = source.get(name)
        if type(value) is int and value >= 0:
            result["completion_tokens_details"] = {"reasoning_tokens": value}
            break
    return result


class _Translator:
    """Trae 事件 → OpenAI Chat Completions chunk。

    Remote 上游发的是累积快照而不是增量，所以这里对每个快照做前缀 diff；
    文本里的 `<opencode_tool_call>` 块在成为可见输出前就被摘出来变成
    tool_calls，未闭合的尾巴先藏住。
    """

    def __init__(self, model, allowed_tools=None):
        self.model = model
        # Trae 的 agent 会把自家工具（EnvironmentSetup / read_file / finish…）
        # 也作为 tool_call_info 发出来。只放行调用方声明过的工具名，否则客户端
        # 会收到一个它没声明、也执行不了的工具调用，整轮直接判失败。
        self.allowed_tools = set(allowed_tools or ())
        self.chunk_id = "chatcmpl-trae-" + uuid.uuid4().hex[:20]
        self.raw = ""
        self.visible = ""
        self.reasoning_sent = ""
        self.started = False
        self.tool_calls = []
        self.tool_keys = set()
        self.tool_signatures = set()
        self.usage = None
        self.finish_reason = ""
        self.error = None
        self.seen_model = ""

    # -- chunk helpers
    def _chunk(self, delta, finish=None, *, with_usage=False):
        chunk = {"id": self.chunk_id, "object": "chat.completion.chunk",
                 "created": int(time.time()), "model": self.model,
                 "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
        if with_usage and self.usage:
            chunk["usage"] = dict(self.usage)
        return "data: " + json.dumps(chunk, ensure_ascii=False) + "\n\n"

    def _start(self):
        if self.started:
            return ""
        self.started = True
        return self._chunk({"role": "assistant"})

    def _new_call_id(self, call):
        explicit = str(call.get("id") or "")
        if explicit:
            return explicit
        base = "call_" + sha256(call["key"].encode("utf-8")).hexdigest()[:24]
        used = {row["id"] for row in self.tool_calls}
        if base in used:
            index = 2
            while "%s_%d" % (base, index) in used:
                index += 1
            base = "%s_%d" % (base, index)
        return base

    def _emit_calls(self, calls):
        if not calls:
            return []
        frames = [self._start()]
        for call in calls:
            if call.get("name") not in self.allowed_tools:
                continue
            key = call.get("key") or json.dumps([call.get("name"), call.get("arguments")],
                                                sort_keys=True, ensure_ascii=False)
            # 同一个调用可能同时出现在文本块和 tool_call_info 里；按名字+参数
            # 再去一次重，避免客户端收到两次同样的工具调用。
            signature = json.dumps([call.get("name"), call.get("arguments")],
                                   sort_keys=True, ensure_ascii=False)
            if key in self.tool_keys or signature in self.tool_signatures:
                continue
            self.tool_keys.add(key)
            self.tool_signatures.add(signature)
            call_id = self._new_call_id(call)
            row = {"id": call_id, "name": call["name"], "arguments": call["arguments"]}
            self.tool_calls.append(row)
            frames.append(self._chunk({"tool_calls": [{
                "index": len(self.tool_calls) - 1, "id": call_id, "type": "function",
                "function": {"name": call["name"],
                             "arguments": json.dumps(call["arguments"], ensure_ascii=False)},
            }]}))
        return frames

    def _snapshot(self, value):
        """合并一次累积快照：前缀更长就替换，否则拼成新段落，避免丢字。"""
        text = value if isinstance(value, str) else ""
        if not text:
            return
        if not self.raw or text.startswith(self.raw):
            self.raw = text
            return
        if self.raw.startswith(text) or text in self.raw:
            return
        self.raw = self.raw.rstrip() + "\n\n" + text.lstrip()

    def _text_delta(self):
        visible = _visible_text(self.raw)
        if visible == self.visible:
            return ""
        if visible.startswith(self.visible):
            delta = visible[len(self.visible):]
        elif self.visible.startswith(visible):
            delta = ""
        else:
            delta = visible
        self.visible = visible
        return delta

    def feed(self, name, data):
        frames = []
        if name in ("status_changed", "platform_timing", "metadata",
                    "session_title_message", "session_icon_message",
                    "timing_events"):
            # Work 泳道的会话级噪声事件（标题/图标/计时/状态迁移），与回答无关。
            return frames
        if name == "error":
            nested = data.get("error") if isinstance(data.get("error"), dict) else {}
            code = data.get("code") or data.get("error_code") or data.get("errorCode") \
                or nested.get("code")
            message = (data.get("message") or data.get("detail") or data.get("reason")
                       or nested.get("message")
                       or (data.get("error") if isinstance(data.get("error"), str) else "")
                       or "Trae 上游返回错误")
            self.error = {"message": "trae %s: %s" % (code if code else "", str(message).strip()),
                          "type": "api_error"}
            return frames
        if name in ("heartbeat", "keepalive", "ping", "request_wait_in_queue"):
            return frames
        if name == "model_config":
            nested = data.get("data") if isinstance(data.get("data"), dict) else data
            provider_model = nested.get("model") or nested.get("model_name")
            if isinstance(provider_model, str):
                self.seen_model = provider_model
            return frames
        if name == "token_usage":
            self.usage = _map_usage(data.get("usage") or data) or self.usage
            return frames
        if name == "done":
            reason = data.get("finish_reason") or data.get("stop_reason") \
                or data.get("finishReason") or data.get("stopReason") or ""
            if isinstance(reason, str) and reason:
                self.finish_reason = reason
            usage = _map_usage(data.get("usage") or data)
            if usage:
                self.usage = usage
            return frames

        reasoning = _reasoning_of(data)
        if name == "plan_item":
            if "reasoning_content" in data or "reasoningContent" in data:
                # 新版布局：content 是回复，thought 是正文快照，reasoning 才是思考。
                self._snapshot(_message_text(data) or data.get("thought"))
            elif "content" in data:
                self._snapshot(_text_of(data.get("content")))
            else:
                # 旧版布局：只有 thought 时它是正文（同一条也当思考），别丢。
                thought = data.get("thought")
                if isinstance(thought, str) and thought:
                    self._snapshot(thought)
                reasoning = ""
        elif name in ("message", "assistant_message", "response", "text", "output"):
            text = _message_text(data)
            if text:
                self._snapshot(text)
        if reasoning:
            if reasoning.startswith(self.reasoning_sent):
                delta = reasoning[len(self.reasoning_sent):]
            elif self.reasoning_sent.startswith(reasoning):
                delta = ""
            else:
                delta = reasoning
            self.reasoning_sent = reasoning
            if delta:
                frames.append(self._start() + self._chunk({"reasoning_content": delta}))
        for call in _tool_call_events(data):
            if call.get("summary") and not call.get("name"):
                # finish 的 summary 通常就是刚流出去的答案：已经出现过就不要再
                # 拼一遍（否则每条回复都以 "pong\n\npong" 结尾）。
                summary = call["summary"].strip()
                if summary and summary not in self.raw:
                    self.raw = (self.raw + ("\n\n" if self.raw else "") + summary)
                continue
            frames.extend(self._emit_calls([call]))
        for call in _extract_tool_calls(self.raw):
            frames.extend(self._emit_calls([call]))
        delta = self._text_delta()
        if delta.strip() or (delta and self.visible.strip()):
            frames.append(self._start() + self._chunk({"content": delta}))
        return frames

    def finish(self):
        frames = [self._start()]
        if self.error:
            frames.append("data: " + json.dumps(
                {"error": self.error}, ensure_ascii=False) + "\n\n")
            return frames
        if not self.started:
            frames.append("data: " + json.dumps({"error": {
                "message": "Trae 上游没有返回内容", "type": "api_error"}},
                ensure_ascii=False) + "\n\n")
            return frames
        reason = "tool_calls" if self.tool_calls else self.finish_reason or "stop"
        frames.append(self._chunk({}, reason, with_usage=True))
        return frames


class _TraeChatStream:
    """把 Trae 事件流包装成可被流式响应读取的文件对象。

    `on_end` 在回合读完（EOF / 读错误 / 首事件超时）时后台触发：主动 stop
    上游会话并释放并发槽。`on_close` 是调用方提前放弃流（客户端断开）时的
    兜底，同样 stop——上游是按回合占用并发槽的会话，任何路径都不该留着它。
    """

    def __init__(self, response, translator, on_close=None, on_end=None,
                 first_event_timeout=None):
        self._response = response
        self._translator = translator
        self._events = _iter_events(response)
        self._pending = b""
        self._closed = False
        self._finished = False
        self._on_close = on_close
        self._on_end = on_end
        self._opened = time.time()
        self._produced = False
        self._first_timeout = (FIRST_EVENT_TIMEOUT if first_event_timeout
                               is None else float(first_event_timeout))

    def _drain(self):
        first = not self._finished
        self._pending += "".join(self._translator.finish()).encode("utf-8")
        self._closed = True
        self._finished = True
        _close_quietly(self._response)
        # 回合读完了也要停上游会话：上游收尾慢，不 stop 会一直占着并发槽，
        # 代理循环里下一回合 create 立刻 409。放后台线程，不拖慢读路径。
        if first and self._on_end is not None:
            threading.Thread(target=self._on_end, daemon=True).start()

    def read1(self, size=-1):
        while not self._pending:
            if self._closed:
                return b""
            if (not self._produced and self._first_timeout > 0
                    and time.time() - self._opened > self._first_timeout):
                # 首个模型事件迟迟不来（上游排队或挂起）：停会话、回可重试
                # 错误，别让心跳帧把客户端的读超时耗光。上游已报错则保留原话。
                if not self._translator.error:
                    self._translator.error = {
                        "message": "Trae 上游 %.0f 秒没有返回首个模型事件"
                                   "（排队中或上游挂起），请稍后重试"
                                   % self._first_timeout,
                        "type": "timeout"}
                self._drain()
                if not self._pending:
                    return b""
                break
            try:
                name, data = next(self._events)
            except StopIteration:
                self._drain()
                if not self._pending:
                    return b""
                break
            except (OSError, ValueError, HTTPException):
                self._drain()
                if not self._pending:
                    return b""
                break
            frames = self._translator.feed(name, data)
            if frames:
                self._produced = True
                self._pending += "".join(frames).encode("utf-8")
        if size is None or size <= 0:
            data, self._pending = self._pending, b""
            return data
        data, self._pending = self._pending[:size], self._pending[size:]
        return data

    def read(self, size=-1):
        return self.read1(size)

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        self.close()

    def close(self):
        self._closed = True
        _close_quietly(self._response)
        if self._finished or self._on_close is None:
            return
        # 只尝试一次：重复 close（with 退出 + 调用方再 close）不再发 stop。
        callback, self._on_close = self._on_close, None
        try:
            callback()
        except Exception:
            pass


def _open_events(base, edition, token, session_id, message_id, opener=None):
    url = "%s/chat_sessions/%s/events?reply_to_message_id=%s" % (
        base, session_id, message_id)
    try:
        response = _open(url, _web_headers(edition, token, stream=True),
                         timeout=300, opener=opener)
    except HTTPError as exc:
        status = exc.code
        _close_quietly(exc)
        if status == 429:
            raise _error(url, 429, "Trae 账号并发或额度已满", retry_account=True) from None
        raise _error(url, 502, "Trae 事件流打开失败", retry_account=True) from None
    except (URLError, OSError):
        raise _error(url, 502, "无法连接 Trae 上游", retry_account=True) from None
    ctype = response.headers.get_content_type()
    if ctype == "application/json":
        # 上游用 JSON 回错误（额度、并发、风控）时不按事件流读，直接抛。
        with response:
            _read_json(response, url)
        raise _error(url, 502, "Trae 未返回对话事件流")
    return response


def _stop_session(base, edition, token, session_id, message_id, opener=None):
    """回合结束（读完/断开/超时）时通知上游停止本轮。

    返回是否"槽位已无事可做"：2xx 是显式停止成功；上游回 409 991201
    （chat session is not running，回合已自行收尾）或 404 991200（会话
    不存在）同样说明槽位空了，按成功处理——实测上游对刚结束的会话一直
    回 409，不能当失败重试并保留日志条目。其余错误返回 False，由调用方
    重试并保留会话日志。
    """
    url = base + "/chat_sessions/%s/stop" % session_id
    body = {"chat_session_id": session_id, "user_message_id": message_id}
    try:
        with _open(url, _web_headers(edition, token, stream=False), body,
                   timeout=5, opener=opener) as response:
            response.read(512)
            return True
    except HTTPError as exc:
        detail = _http_detail(exc, 200)
        _close_quietly(exc)
        if exc.code == 404 and ("991200" in detail or "not found" in detail):
            return True
        if exc.code == 409 and ("991201" in detail or "not running" in detail):
            return True
        return False
    except Exception:
        return False


# ------------------------------------------------------- 会话日志 / 孤儿回收
# 上游每账号只允许 2 个并行回合；回合结束后上游要一小段时间才释放槽位，而
# 网关重启会把"正在出流"的会话变成收不回的孤儿（id 只在内存里）。把每个还
# 没收尾的会话记到 accounts_dir 下的日志文件，create 撞上 409/429 时先停掉
# 非本进程持有的会话再退避，槽位就能自动解封。
_JOURNAL_LOCK = threading.Lock()
_JOURNAL_LIVE = set()          # 本进程仍打开的 (uid, session_id)
_JOURNAL_BOOT = uuid.uuid4().hex


def _journal_path(accounts_dir):
    return os.path.join(accounts_dir or ".", SESSION_JOURNAL_NAME)


def _journal_load(accounts_dir):
    try:
        with open(_journal_path(accounts_dir), "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return []
    rows = data.get("sessions") if isinstance(data, dict) else None
    now = time.time()
    return [row for row in (rows or []) if isinstance(row, dict)
            and now - float(row.get("at") or 0) < SESSION_MAX_AGE]


def _journal_save(accounts_dir, rows):
    tmp = _journal_path(accounts_dir) + ".tmp"
    try:
        os.makedirs(accounts_dir or ".", exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump({"sessions": rows}, fh, ensure_ascii=False)
        os.replace(tmp, _journal_path(accounts_dir))
    except OSError:
        pass


def _journal_remember(uid, session_id, message_id, accounts_dir):
    with _JOURNAL_LOCK:
        _JOURNAL_LIVE.add((uid, session_id))
        rows = [row for row in _journal_load(accounts_dir)
                if not (row.get("uid") == uid and row.get("sid") == session_id)]
        rows.append({"uid": uid, "sid": session_id, "mid": message_id,
                     "boot": _JOURNAL_BOOT, "at": time.time()})
        _journal_save(accounts_dir, rows)


def _journal_release(uid, session_id, accounts_dir):
    with _JOURNAL_LOCK:
        _JOURNAL_LIVE.discard((uid, session_id))
        rows = [row for row in _journal_load(accounts_dir)
                if not (row.get("uid") == uid and row.get("sid") == session_id)]
        _journal_save(accounts_dir, rows)


def _journal_forget_live(uid, session_id):
    """流已结束：只把会话移出本进程存活集，文件条目由调用方决定去留。

    stop 失败时文件条目要保留（下次冲突按孤儿回收），但存活集必须清掉，
    否则回收逻辑会把它当作本进程在途会话而永远不敢碰。
    """
    with _JOURNAL_LOCK:
        _JOURNAL_LIVE.discard((uid, session_id))


def _journal_stop_orphans(uid, accounts_dir, stop_one):
    """停掉日志里非本进程持有的会话，返回停掉的条数。

    本进程自己还开着的会话绝不能碰——那可能是另一个正在出流的请求；
    网关重启前的在途回合（boot 不同、也不在内存集合里）才需要回收。
    """
    stopped = []
    with _JOURNAL_LOCK:
        for row in _journal_load(accounts_dir):
            if row.get("uid") != uid:
                continue
            sid = str(row.get("sid") or "")
            if not sid or (uid, sid) in _JOURNAL_LIVE:
                continue
            try:
                ok = stop_one(sid, str(row.get("mid") or ""))
            except Exception:
                ok = False
            if ok:
                stopped.append(sid)
        if stopped:
            _journal_save(accounts_dir,
                          [row for row in _journal_load(accounts_dir)
                           if row.get("uid") != uid
                           or (row.get("uid") == uid
                               and (row.get("sid")) not in set(stopped))])
    return len(stopped)


def _list_sessions(base, edition, token, opener=None):
    """GET /chat_sessions：上游账号的会话列表（含 status 与 extra 元数据）。"""
    url = base + "/chat_sessions"
    try:
        with _open(url, _web_headers(edition, token, stream=False),
                   timeout=15, opener=opener) as response:
            payload = _read_json(response, url)
    except Exception:
        return []
    data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    items = data.get("items")
    return [row for row in items if isinstance(row, dict)] \
        if isinstance(items, list) else []


# status=1（登记了但从未执行）的会话没有这个字段；真正跑过回合的会话都有。
_GHOST_MARKER = "__execution_version"


def _sweep_ghost_sessions(base, edition, token, opener=None, cap=30):
    """清扫「登记了但从未执行过」的幽灵会话（best-effort，返回清理数）。

    create 撞 409 991210 时，上游会把这次尝试也登记成一个 status=1 的会话
    （从不执行它；用户在 Trae 网页端会看到一堆死会话）。这些幽灵不占并发
    槽（991502 的 running 计数只算真会话），清理是为了卫生与定位。真跑过
    回合的会话（有 __execution_version）绝不触碰，不会误杀网页端在跑的任务。
    """
    stopped = 0
    for item in _list_sessions(base, edition, token, opener=opener):
        if stopped >= cap:
            break
        if item.get("status") != 1 or _GHOST_MARKER in (item.get("extra") or {}):
            continue
        sid = str(item.get("chat_session_id") or "")
        if not sid:
            continue
        if _stop_session(base, edition, token, sid, "", opener=opener):
            stopped += 1
    return stopped


def _open_chat_once(config, account, payload, accounts_dir):
    edition, _auth_host, base = _hosts(account, config)
    opener = _account_opener(account, config, accounts_dir)
    token = _token(account, config, accounts_dir)
    uid = account["uid"]
    work = _is_work_model(payload.get("model"))
    if work:
        body = _build_work_body(payload, account, edition)
    else:
        try:
            descriptor = _resolve_model(config, account, payload.get("model"), accounts_dir)
        except HTTPError:
            raise
        body = _build_body(payload, account, descriptor, edition)

    def _recover_orphans():
        # 双保险：本网关重启前在途的会话按日志停掉；上游登记但从未执行的
        # 幽灵会话（历次 409 泄漏）按签名清扫。
        _journal_stop_orphans(
            uid, accounts_dir,
            lambda sid, mid: _stop_session(base, edition, token, sid, mid,
                                           opener=opener))
        return _sweep_ghost_sessions(base, edition, token, opener=opener)

    session_id = message_id = None
    try:
        session_id, message_id = _create_session(base, edition, token, body,
                                                 opener=opener,
                                                 on_conflict=_recover_orphans)
    except HTTPError as exc:
        if exc.code != 401 or not account.get("refresh_token"):
            raise
        _close_quietly(exc)
        token = _token(account, config, accounts_dir, force=True)
        session_id, message_id = _create_session(base, edition, token, body,
                                                 opener=opener,
                                                 on_conflict=_recover_orphans)
    _journal_remember(uid, session_id, message_id, accounts_dir)

    def _finish_turn():
        # 正常读完与提前断开共用：stop 上游会话 + 从日志里销账，别占着
        # 并发槽（solo agent 每账号只允许 2 个并行回合）。stop 失败时重试
        # 几次仍不成，就保留日志条目——下次 create 冲突时按孤儿回收；此刻
        # 就销账会把会话变成收不回的孤儿。
        _journal_forget_live(uid, session_id)
        for _attempt in range(3):
            if _stop_session(base, edition, token, session_id, message_id,
                             opener=opener):
                _journal_release(uid, session_id, accounts_dir)
                return
            time.sleep(_STOP_RETRY_SLEEP)
        # 兜底：日志条目保留（6 小时后自然过期），下次冲突时还会尝试回收。

    try:
        response = _open_events(base, edition, token, session_id, message_id,
                                opener=opener)
    except HTTPError:
        # 回合已经建出来了却读不到事件流：主动停掉，别让它占着上游的并发槽。
        _finish_turn()
        raise
    if work:
        level = None
    else:
        _custom, level = _apply_effort(descriptor, payload)
    return _TraeChatStream(response, _Translator(
        "work" if work else
        descriptor.get("config_name") or payload.get("model"),
        allowed_tools=_declared_tool_names(payload.get("tools"))),
        on_close=_finish_turn, on_end=_finish_turn), TraeAccount(account["uid"]), level


def _weighted_order(accounts):
    """平滑加权轮询（nginx 算法）：weight=10 的账号接 10 倍的活。

    每个"调度周期"内按权重比例排定接单序列；跨请求时从上次余量继续，
    长期比例精确等于权重比。
    """
    with _dispatch_lock:
        weights = {}
        current = {}
        by_uid = {}
        total = 0
        for account in accounts:
            weight = account.get("weight")
            weight = weight if isinstance(weight, int) \
                and not isinstance(weight, bool) and weight >= 1 else 1
            weights[account["uid"]] = weight
            total += weight
            current[account["uid"]] = _wrr.get(account["uid"], 0)
            by_uid[account["uid"]] = account
        order = []
        for _ in range(max(1, total)):
            best = None
            for account in accounts:
                current[account["uid"]] += weights[account["uid"]]
                if best is None or current[account["uid"]] > current[best]:
                    best = account["uid"]
            current[best] -= total
            order.append(by_uid[best])
        _wrr.update(current)
    return order


def _cooling(account):
    with _dispatch_lock:
        until = _cooldown.get(account["uid"])
    return until is not None and until > time.monotonic()


def _mark_cooling(account, seconds=COOLDOWN_SECONDS):
    with _dispatch_lock:
        _cooldown[account["uid"]] = time.monotonic() + seconds


def open_chat(config, payload, *, allowed_accounts=None, accounts_dir=None,
              session_key=None):
    accounts = [account for account in active_accounts(config)
                if allowed_accounts is None or account["uid"] in allowed_accounts]
    base = API_HOSTS[DEFAULT_EDITION] + REMOTE_PATH
    if not config.get("enabled") or not accounts:
        raise _error(base, 503, "Trae 渠道未启用或没有可用账号")
    # 权重调度 + 冷却：刚失败过的账号先凉一会儿（429/风控之类），除非整个
    # 渠道都在冷却期，否则不让它接着接单。
    eligible = [account for account in accounts if not _cooling(account)]
    accounts = eligible or accounts
    accounts = _weighted_order(accounts)
    last = None
    while accounts:
        account = accounts.pop(0)
        try:
            return _open_chat_once(config, account, payload, accounts_dir)
        except HTTPError as exc:
            last = exc
            if not accounts or not getattr(exc, "retry_account", False) \
                    and exc.code not in (401, 403):
                raise
            _mark_cooling(account)
            _close_quietly(exc)
            # 序列里排着的同账号重试直接跳过：冷却期内不再撞上游。
            accounts = [row for row in accounts if not _cooling(row)]
        except (URLError, OSError):
            _mark_cooling(account)
            last = _error(base, 502, "无法连接 Trae 上游", retry_account=True)
            accounts = [row for row in accounts if not _cooling(row)]
            if not accounts:
                raise last
    raise last if last is not None else _error(base, 503, "Trae 渠道没有可用账号")
