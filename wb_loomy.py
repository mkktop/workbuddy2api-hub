"""Panel-only Loomy login and renewal. Model requests need no login package."""

import json
import os
import re
import secrets
import threading
import time

import wb_atrest
import wb_settings

LIFETIME = 14 * 86400
RENEW_BEFORE = 3 * 86400
_sms_lock = threading.Lock()
_sms = {}
_renewing = set()
_renew_lock = threading.Lock()


class LoginError(Exception):
    """Only fixed, non-sensitive messages may cross the panel boundary."""


def _client():
    try:
        from loomy2api.account import AccountClient
        from loomy2api.config import Config, DEFAULTS
    except ImportError:
        raise LoginError("请安装 loomy2api 登录模块，或使用会话凭证。") from None
    # Never load a config.json supplied by the working directory or accept an
    # account server from the panel.
    return AccountClient(Config(DEFAULTS.copy()))


def _phone(value):
    if not isinstance(value, str) or not re.fullmatch(r"1[0-9]{10}", value.strip()):
        raise LoginError("请输入 11 位手机号。")
    return value.strip()


def _key(directory, create=False):
    # Keep the renewal key separate from settings snapshots. Never replace a
    # lost key during a renewal.
    path = os.path.join(directory, ".loomy.key")
    if create:
        os.makedirs(directory, exist_ok=True)
        try:
            with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as f:
                f.write(secrets.token_bytes(32))
        except FileExistsError:
            pass
    with open(path, "rb") as f:
        key = f.read(33)
    if len(key) != 32:
        raise LoginError("Invalid Loomy renewal key.")
    return key


def send_sms(payload):
    phone = _phone(payload.get("phone"))
    client = _client()
    now = time.monotonic()
    with _sms_lock:
        for number, record in list(_sms.items()):
            if now - record["sent"] >= 300:
                _sms.pop(number)
        if (phone in _sms and now - _sms[phone]["sent"] < 60) or len(_sms) >= 32:
            raise LoginError("请稍候再发送验证码。")
        record = {"sent": now, "identity": {"devid": "web-" + secrets.token_hex(8)}}
        _sms[phone] = record
    try:
        result = client.send_sms_code(phone, identity=record["identity"])
        msgid = (result.get("data") or result).get("msgid")
    except Exception:
        msgid = None
    if not msgid:
        raise LoginError("验证码发送失败，请稍后再试。")
    with _sms_lock:
        record.update(msgid=str(msgid), challenge=secrets.token_urlsafe(24))
    return {"challenge": record["challenge"]}


def _verify_sms(phone, payload):
    code = payload.get("code")
    if not isinstance(code, str) or not re.fullmatch(r"[0-9]{6}", code):
        raise LoginError("请输入 6 位验证码。")
    with _sms_lock:
        record = _sms.get(phone)
        if (not record or record.get("pending") or not record.get("challenge")
                or record["challenge"] != payload.get("challenge")
                or time.monotonic() - record["sent"] >= 300):
            raise LoginError("请重新获取验证码。")
        record["attempts"] = record.get("attempts", 0) + 1
        record["pending"] = True
        if record["attempts"] >= 5:
            record.pop("challenge", None)
    try:
        result = _client().login_by_sms(phone, code, record["msgid"], identity=record["identity"])
    except Exception:
        with _sms_lock:
            record.pop("pending", None)
        raise LoginError("验证失败，请检查验证码和网络。") from None
    with _sms_lock:
        record.pop("challenge", None)
        record.pop("pending", None)
    return result


def _password_login(phone, password, identity):
    if not isinstance(password, str) or not 1 <= len(password) <= 256:
        raise LoginError("请输入讯飞账号密码。")
    client = _client()
    try:
        return client.login_by_password(phone, password, identity=identity)
    except Exception:
        raise LoginError("登录失败，请检查密码或尝试短信登录。") from None


def _rows(directory):
    return wb_settings.api_text_config(directory, "loomy")["accounts"]


def _find(rows, uid):
    account = next((item for item in rows if item["uid"] == uid), None)
    if not account:
        raise LoginError("Loomy account not found.")
    return account


def _session(result):
    value = result.get("session") if isinstance(result, dict) else None
    if not isinstance(value, str) or not re.fullmatch(r"[\x21-\x7e]{4,512}", value):
        raise LoginError("Invalid Loomy session.")
    return value


def login(directory, payload):
    """Perform all network calls outside the settings transaction."""
    mode = payload.get("mode")
    uid = payload.get("uid") or ""
    name = payload.get("name", "")
    if not isinstance(name, str) or len(name.strip()) > 80:
        raise LoginError("Invalid account name.")
    rows = _rows(directory)
    previous = _find(rows, uid) if uid else None
    renewal = None
    now = int(time.time())
    if mode == "desktop":
        # The browser sends only the fields selected from the user's file.
        result = payload
        updated = payload.get("updatedAt")
        if isinstance(updated, str) and re.fullmatch(r"[0-9]{13}", updated):
            updated = int(updated)
        if type(updated) is not int or not 0 < updated <= (now + 300) * 1000:
            raise LoginError("桌面会话时间无效。")
        expires = updated // 1000 + LIFETIME
        if expires <= now:
            raise LoginError("桌面会话已过期，请在 Loomy 重新登录。")
    elif mode in ("password", "sms"):
        phone = _phone(payload.get("phone"))
        if mode == "sms":
            result = _verify_sms(phone, payload)
        else:
            identity = {"devid": "web-" + secrets.token_hex(8)}
            password = payload.get("password")
            result = _password_login(phone, password, identity)
            if payload.get("auto_renew") is True:
                renewal = json.dumps([phone, password, identity], ensure_ascii=False)
        expires = int(time.time()) + LIFETIME
        if not name.strip() and not uid:
            name = "Loomy · " + phone[-4:]
    else:
        raise LoginError("Unknown login method.")
    session = _session(result)
    userid = str(result.get("userid") or "")[:128]
    with wb_settings.SettingsTransaction(directory):
        rows = _rows(directory)
        if previous and _find(rows, uid) != previous:
            raise LoginError("Account changed. Refresh and try again.")
        match = next((r for r in rows if r["api_key"] == session or
                      (userid and r.get("loomy_user") == userid)), None)
        if match and uid and uid != match["uid"]:
            raise LoginError("这个 Loomy 账号已添加。")
        if match and not uid:
            uid, name = match["uid"], match["name"]
        if uid:
            old_user = _find(rows, uid).get("loomy_user")
            if userid and old_user and userid != old_user:
                raise LoginError("请登录原来的 Loomy 账号。")
        cfg = wb_settings.set_api_text_account(directory, "loomy", {
            "uid": uid, "name": name.strip() or "Loomy", "api_key": session})
        row = _find(cfg["accounts"], uid) if uid else cfg["accounts"][-1]
        row.update(loomy_mode=mode, loomy_user=userid, expires_at=expires)
        row.pop("loomy_renewal", None)
        row.pop("renew_failed", None)
        if renewal:
            row["loomy_renewal"] = wb_atrest.seal(_key(directory, True), renewal, "field")
        data = wb_settings.load(directory)
        data["loomy"] = cfg
        wb_settings.save(directory, data)
        return row["uid"]


def renew(directory, uid):
    if not isinstance(uid, str) or not uid:
        raise LoginError("Select an account.")
    with _renew_lock:
        if uid in _renewing:
            raise LoginError("Renewal already in progress.")
        _renewing.add(uid)
    try:
        old = _find(_rows(directory), uid)
        if not old.get("loomy_renewal") or not old.get("enabled", True):
            raise LoginError("Automatic renewal is off.")
        try:
            phone, password, identity = json.loads(wb_atrest.open_envelope(
                _key(directory), old["loomy_renewal"], "field"))
            result = _password_login(phone, password, identity)
            session = _session(result)
            if old.get("loomy_user") and old["loomy_user"] != str(result.get("userid") or ""):
                raise LoginError("Account mismatch.")
        except Exception:
            session = None
        with wb_settings.SettingsTransaction(directory):
            cfg = wb_settings.api_text_config(directory, "loomy")
            row = _find(cfg["accounts"], uid)
            if (not cfg["enabled"] or not row.get("enabled", True) or row["api_key"] != old["api_key"]
                    or row.get("loomy_renewal") != old["loomy_renewal"]):
                raise LoginError("Account changed during renewal.")
            if session:
                row.update(api_key=session, expires_at=int(time.time()) + LIFETIME)
                row.pop("renew_failed", None)
            else:
                row["renew_failed"] = int(time.time())
            data = wb_settings.load(directory)
            data["loomy"] = cfg
            wb_settings.save(directory, data)
        if not session:
            raise LoginError("续期失败，请重新登录或稍后重试。")
    finally:
        with _renew_lock:
            _renewing.discard(uid)


def refresh_due(directory):
    cfg = wb_settings.api_text_config(directory, "loomy")
    if not cfg["enabled"]:
        return
    now = time.time()
    for row in cfg["accounts"]:
        if (row.get("loomy_renewal") and row.get("enabled", True)
                and row.get("expires_at", 0) <= now + RENEW_BEFORE
                and now - row.get("renew_failed", 0) >= 6 * 3600):
            try:
                renew(directory, row["uid"])
            except LoginError:
                pass


def start(directory):
    def loop():
        while True:
            try:
                refresh_due(directory)
            except (OSError, ValueError, TypeError):
                pass
            time.sleep(1800)
    threading.Thread(target=loop, name="loomy-renew", daemon=True).start()
