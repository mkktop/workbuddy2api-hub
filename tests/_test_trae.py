"""Trae 渠道：账号存储、模型目录、remote 会话协议与 SSE 转换。

本套件不访问真实上游：起一个本地 HTTP 替身模拟 `chat_sessions` / `events`
/ `models` 与 `ExchangeToken`，覆盖三件容易坏掉的事：

  * JWT 过期时用 refresh token 续期，并把新凭证写回 settings.json；
  * remote 的累积快照要转成增量 content，不能把同一段话重复发出去；
  * `<opencode_tool_call>` 文本块要变成 tool_calls，不能漏进可见正文。

    python tests/_test_trae.py
"""
import base64
import http.client
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import sys
import tempfile
import threading
import time
import unittest
from urllib.parse import parse_qs, urlencode, urlsplit

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from _isolated_dirs import isolated_data_dirs

_TMP = isolated_data_dirs("wb-trae-gateway-")
ACCOUNTS = os.environ["ACCOUNTS_DIR"]

import wb_proxy as gateway
import wb_settings as S
import wb_trae as T

KEY = "trae-channel-test-key"
BOUND_KEY = "trae-bound-cn-key"


def make_jwt(uid, expires_in=3600):
    def part(value):
        raw = json.dumps(value, separators=(",", ":")).encode("utf-8")
        return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")
    payload = {"exp": int(time.time()) + expires_in, "data": {"id": uid}}
    return part({"alg": "none"}) + "." + part(payload) + ".sig"


class FakeTrae(object):
    """本地 Trae 替身：记录请求，按测试设定回包。"""

    def __init__(self):
        self.requests = []
        self.catalog = {"data": {"list": [{
            "function": "solo_agent_remote",
            "models": [{
                "name": "Kimi-K3", "config_name": "Kimi-K3",
                "display_name": "Kimi K3", "provider": "kimi",
                "context_window_tokens": 262144, "max_tokens": 64000,
                "multimodal": True,
                "reasoning_effort_config": {"support_thinking": True,
                                            "options": ["light", "high", "extra_high"]},
            }],
        }, {
            "function": "solo_work_remote",
            "models": [{"name": "Work-Only", "config_name": "Work-Only"}],
        }]}}
        self.events = [
            ("plan_item", json.dumps({"content": "hel"})),
            ("plan_item", json.dumps({"content": "hello"})),
            ("plan_item", json.dumps({"reasoning_content": "think",
                                      "thought": "hello"})),
            ("token_usage", json.dumps({"usage": {"prompt_tokens": 3,
                                                  "completion_tokens": 2}})),
            ("done", json.dumps({"finish_reason": "stop"})),
            ("[DONE]", ""),
        ]
        self.exchange_token = None
        self.pay_status = 200
        self.catalog_status = 200
        self.create_429_first = False
        self.create_409_left = 0
        self.create_calls = 0
        self.pay = {"code": 0, "is_credits_billing": True,
                    "user_pay_identity_str": "Pro",
                    "user_entitlement_pack_list": [
                        {"status": "active",
                         "entitlement_base_info": {"available_endpoint": 0,
                                                   "product_type": 2,
                                                   "quota": {"credits_limit": "1000",
                                                             "solo_agent_parallel_limit": "2"}},
                         "usage": {"credits_amount": "250.5"}},
                        {"status": "active",
                         "entitlement_base_info": {"available_endpoint": 0,
                                                   "product_type": 0, "quota": {}},
                         "usage": {}},
                    ]}
        self.create_status = 200
        self.events_hold = False
        self.stop_status = 200
        self.stop_body = {"error": "x"}
        self.stop_calls = []
        self.parallel_left = 0
        self.sessions = []
        self.handler = self._handler()

    def _handler(self):
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def _body(self):
                length = int(self.headers.get("Content-Length") or 0)
                return self.rfile.read(length) if length else b""

            def _send(self, status, payload, content_type="application/json"):
                body = payload if isinstance(payload, bytes) else json.dumps(
                    payload, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                body = self._body()
                outer.requests.append((self.command, self.path, dict(self.headers),
                                       body))
                if self.path.startswith("/cloudide/api/v3/trae/oauth/ExchangeToken"):
                    return self._send(200, outer.exchange_token or {})
                if self.path == "/api/remote/v1/chat_sessions":
                    outer.create_calls += 1
                    if outer.create_409_left > 0:
                        outer.create_409_left -= 1
                        return self._send(409, {
                            "code": 991210,
                            "error": {"reason": "operation_in_progress",
                                      "retry_after_seconds": 1},
                            "message": "operation_in_progress"})
                    if outer.create_429_first:
                        outer.create_429_first = False
                        return self._send(429, {"error": "busy"})
                    if outer.parallel_left > 0:
                        outer.parallel_left -= 1
                        return self._send(429, {
                            "code": 991502,
                            "error": {"reason": "solo_agent_parallel_limit",
                                      "limit": 2, "running": 2},
                            "message": "solo agent parallel limit reached"})
                    if outer.create_status != 200:
                        return self._send(outer.create_status, {"error": "nope"})
                    return self._send(200, {"code": 0, "data": {
                        "chat_session_id": "s1", "message_id": "m1"}})
                if self.path.endswith("/stop"):
                    stop_sid = self.path.rstrip("/").rsplit("/", 2)[-2]
                    try:
                        outer.stop_calls.append((stop_sid,
                                                 json.loads(body.decode("utf-8"))
                                                 if body else {}))
                    except (ValueError, UnicodeDecodeError):
                        outer.stop_calls.append((stop_sid, {}))
                    if outer.stop_status != 200:
                        return self._send(outer.stop_status, outer.stop_body)
                    return self._send(200, {"code": 0})
                if self.path == "/trae/api/v2/pay/ide_user_ent_usage":
                    if outer.pay_status != 200:
                        return self._send(outer.pay_status, {"error": "x"})
                    return self._send(200, outer.pay)
                return self._send(404, {"error": "not found"})

            def do_GET(self):
                outer.requests.append((self.command, self.path, dict(self.headers), b""))
                if self.path.startswith("/api/remote/v1/models"):
                    if outer.catalog_status != 200:
                        return self._send(outer.catalog_status, {"error": "x"})
                    return self._send(200, outer.catalog)
                if self.path.rstrip("/") == "/api/remote/v1/chat_sessions" \
                        or self.path.startswith("/api/remote/v1/chat_sessions?"):
                    return self._send(200, {"code": 0,
                                            "data": {"items": outer.sessions}})
                if "/chat_sessions/" in self.path and self.path.endswith(
                        self.path) and "/events" in self.path:
                    if outer.events_hold:
                        # 只发心跳、不出模型事件：模拟上游排队/挂起。
                        self.send_response(200)
                        self.send_header("Content-Type", "text/event-stream")
                        self.send_header("Transfer-Encoding", "chunked")
                        self.end_headers()
                        try:
                            for _ in range(60):
                                chunk = b"event: heartbeat\ndata: {}\n\n"
                                self.wfile.write(
                                    ("%x\r\n" % len(chunk)).encode() + chunk + b"\r\n")
                                self.wfile.flush()
                                time.sleep(0.2)
                        except Exception:
                            pass
                        return
                    lines = []
                    for name, data in outer.events:
                        if name == "[DONE]":
                            lines.append("data: [DONE]\n\n")
                            continue
                        lines.append("event: %s\ndata: %s\n\n" % (name, data))
                    return self._send(200, "".join(lines).encode("utf-8"),
                                      "text/event-stream")
                return self._send(404, {"error": "not found"})

        return Handler

    def start(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), self.handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        return "http://127.0.0.1:%d" % self.server.server_address[1]

    def stop(self):
        self.server.shutdown()
        self.server.server_close()

    def body(self, path_part):
        for method, path, headers, body in self.requests:
            if path_part in path:
                return json.loads(body.decode("utf-8")) if body else {}
        return {}

    def auth_headers(self, path_part):
        for method, path, headers, body in self.requests:
            if path_part in path:
                return {str(key).lower(): value for key, value in headers.items()}
        return {}

    def wait_stop(self, session_id, timeout=3.0):
        """on_end 的 stop 在后台线程里发，轮询等它落到请求记录。"""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            for sid, body in self.stop_calls:
                if sid == session_id:
                    return body
            time.sleep(0.05)
        return None


class TraeSettingsTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wb-trae-settings-")

    def test_save_derives_identity_and_expiry(self):
        jwt = make_jwt("user-1", 3600)
        config = S.set_trae_account(self.dir, {
            "name": "主号", "jwt": jwt, "refresh_token": "refresh-12345678"})
        account = config["accounts"][0]
        self.assertEqual(account["user_id"], "user-1")
        self.assertGreater(account["expires_at"], time.time() + 3000)
        self.assertEqual(config["edition"], "cn")
        public = T.public_accounts(config)[0]
        self.assertTrue(public["jwt_set"])
        self.assertTrue(public["refresh_set"])
        self.assertNotIn("jwt", public)

    def test_edit_keeps_tokens_when_fields_are_blank(self):
        jwt = make_jwt("user-1")
        S.set_trae_account(self.dir, {"jwt": jwt, "refresh_token": "refresh-12345678"})
        uid = S.trae_config(self.dir)["accounts"][0]["uid"]
        config = S.set_trae_account(self.dir, {"uid": uid, "name": "改名"})
        account = config["accounts"][0]
        self.assertEqual(account["name"], "改名")
        self.assertEqual(account["jwt"], jwt)
        self.assertEqual(account["refresh_token"], "refresh-12345678")

    def test_duplicate_jwt_is_rejected(self):
        jwt = make_jwt("user-1")
        S.set_trae_account(self.dir, {"jwt": jwt})
        with self.assertRaises(ValueError):
            S.set_trae_account(self.dir, {"jwt": jwt})

    def test_proxy_slot_and_weight_roundtrip(self):
        S.set_trae_account(self.dir, {"jwt": make_jwt("user-w"),
                                      "weight": 25, "proxy_slot": "slot-1"})
        account = S.trae_config(self.dir)["accounts"][0]
        self.assertEqual(account["weight"], 25)
        self.assertEqual(account["proxy_slot"], "slot-1")
        S.set_trae_account(self.dir, {"uid": account["uid"], "weight": 0})
        self.assertEqual(S.trae_config(self.dir)["accounts"][0]["weight"], 1)
        public = T.public_accounts(S.trae_config(self.dir))[0]
        self.assertEqual(public["weight"], 1)
        self.assertEqual(public["proxy_slot"], "slot-1")

    def test_delete_and_token_update(self):
        S.set_trae_account(self.dir, {"jwt": make_jwt("user-1")})
        uid = S.trae_config(self.dir)["accounts"][0]["uid"]
        S.update_trae_token(self.dir, uid, jwt=make_jwt("user-1", 7200),
                            refresh_token="refresh-updated", expires_at=123)
        account = S.trae_config(self.dir)["accounts"][0]
        self.assertEqual(account["refresh_token"], "refresh-updated")
        self.assertEqual(account["expires_at"], 123)
        config = S.set_trae_account(self.dir, {"uid": uid, "action": "delete"})
        self.assertEqual(config["accounts"], [])


class TraeProtocolTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wb-trae-protocol-")
        self.fake = FakeTrae()
        self.base = self.fake.start()
        T._catalog.clear()
        S.save(self.dir, {"trae": {"enabled": True,
                                   "host": self.base,
                                   "api_base": self.base + "/api/remote/v1"}})
        self.jwt = make_jwt("user-1", 3600)
        S.set_trae_account(self.dir, {"jwt": self.jwt,
                                      "refresh_token": "refresh-12345678"})

    def tearDown(self):
        self.fake.stop()

    def config(self):
        return S.trae_config(self.dir)

    def chat(self, payload):
        stream, account, effort = T.open_chat(self.config(), payload,
                                              accounts_dir=self.dir)
        try:
            data = b""
            while True:
                chunk = stream.read1(65536)
                if not chunk:
                    break
                data += chunk
        finally:
            stream.close()
        chunks = []
        for line in data.decode("utf-8").splitlines():
            if line.startswith("data: "):
                chunks.append(json.loads(line[6:]))
        return chunks, account, effort

    def test_catalog_lists_agent_models_plus_work_lane(self):
        entries = T.model_entries(self.config())
        self.assertEqual([entry["id"] for entry in entries], ["Kimi-K3", "work"])
        entry = entries[0]
        self.assertEqual(entry["context_length"], 262144)
        self.assertEqual(entry["max_output_tokens"], 64000)
        self.assertTrue(entry["supports_vision"])
        self.assertEqual(entry["reasoning_efforts"], ["low", "medium", "xhigh"])
        work = entries[1]
        self.assertEqual(work["name"], "Trae Work（自动选型）")
        self.assertTrue(work["supports_tool_calls"])
        headers = self.fake.auth_headers("/api/remote/v1/models")
        self.assertEqual(headers.get("authorization"), "Cloud-IDE-JWT " + self.jwt)
        self.assertEqual(headers.get("x-user-region"), "CN")

    def test_work_lane_end_to_end(self):
        # trae/work：Work 执行器（solo_work_remote）——create 带 SOLO_Lite
        # 参数层与 auto 选型；翻译器忽略 Work 会话噪声事件，正文照常增量。
        self.fake.events = [
            ("session_title_message", json.dumps({"session_title": "t"})),
            ("status_changed", json.dumps({"new_status": 3})),
            ("metadata", json.dumps({"message_type": "task"})),
            ("platform_timing", json.dumps({"sandbox_name": "s"})),
            ("timing_events", json.dumps({"model_name": "x"})),
            ("session_icon_message", json.dumps({"session_icon": "chat"})),
            ("plan_item", json.dumps({"reasoning_content": "", "thought": "",
                                      "content": "hel"})),
            ("plan_item", json.dumps({"reasoning_content": "", "thought": "",
                                      "content": "hello"})),
            ("model_config", json.dumps({"config_name": "Doubao-Seed-2.1-Turbo"})),
            ("token_usage", json.dumps({"usage": {"prompt_tokens": 7,
                                                  "completion_tokens": 5}})),
            ("done", json.dumps({"status": "completed"})),
            ("[DONE]", ""),
        ]
        chunks, _account, effort = self.chat(
            {"model": "work", "messages": [{"role": "user", "content": "hi"}]})
        self.assertIsNone(effort, "Work 泳道没有思考档位映射")
        self.assertEqual(self.fake.create_calls, 1)
        body = self.fake.body("/chat_sessions")
        self.assertEqual(body.get("mode"), "work")
        initial = body.get("initial_message", {})
        self.assertEqual(initial.get("agent_type"), "solo_work_remote")
        self.assertEqual(initial.get("agent_id"), "solo_work_remote")
        self.assertEqual(initial.get("model_selection_strategy"), "auto")
        common = json.loads(initial.get("common_params") or "{}")
        self.assertEqual(common.get("solo_chat_mode"), "work")
        self.assertEqual(common.get("product_code"), "SOLO_Lite")
        self.assertEqual(common.get("chat_mode"), 1)
        self.assertTrue(common.get("device_id"))
        self.assertTrue(initial.get("__hit_shared_artifact_and_workroom"))
        text = "".join(chunk["choices"][0]["delta"].get("content", "")
                       for chunk in chunks if chunk.get("choices"))
        self.assertEqual(text, "hello", "Work 噪声事件不应混进正文，快照要正确去重")
        usage = [chunk for chunk in chunks if chunk.get("usage")]
        self.assertTrue(usage and usage[-1]["usage"].get("prompt_tokens") == 7)
        self.assertIsNotNone(self.fake.wait_stop("s1"))

    def test_work_model_alias_forms(self):
        # 各种别名写法都进 Work 泳道；未知模型仍是 400 客户端错误。
        for name in ("work", "work-auto", "solo-work", "SOLO_work_remote"):
            self.fake.create_calls = 0
            chunks, _account, _effort = self.chat(
                {"model": name, "messages": [{"role": "user", "content": "hi"}]})
            self.assertEqual(self.fake.create_calls, 1, name)
            body = self.fake.body("/chat_sessions")
            self.assertEqual(body.get("mode"), "work", name)
        from urllib.error import HTTPError
        with self.assertRaises(HTTPError) as caught:
            self.chat({"model": "no-such-model",
                       "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual(caught.exception.code, 400)

    def test_text_stream_is_deduplicated(self):
        chunks, account, _effort = self.chat({
            "model": "Kimi-K3", "stream": True,
            "messages": [{"role": "user", "content": "hi"}]})
        text = "".join(chunk["choices"][0]["delta"].get("content", "")
                       for chunk in chunks if chunk.get("choices"))
        reasoning = "".join(chunk["choices"][0]["delta"].get("reasoning_content", "")
                            for chunk in chunks if chunk.get("choices"))
        self.assertEqual(text, "hello")
        self.assertEqual(reasoning, "think")
        finish = [chunk["choices"][0]["finish_reason"] for chunk in chunks
                  if chunk.get("choices") and chunk["choices"][0]["finish_reason"]]
        self.assertEqual(finish, ["stop"])
        usage = [chunk.get("usage") for chunk in chunks if chunk.get("usage")]
        self.assertEqual(usage[-1]["total_tokens"], 5)
        self.assertEqual(account.uid, S.trae_config(self.dir)["accounts"][0]["uid"])
        body = self.fake.body("/chat_sessions")
        initial = body["initial_message"]
        self.assertEqual(initial["model_name"], "Kimi-K3")
        self.assertEqual(initial["agent_type"], "solo_agent_remote")
        self.assertEqual(initial["custom_model"]["config_name"], "Kimi-K3")
        self.assertIn("[System]", json.loads(initial["query"])[0]["data"]["content"])

    def test_tool_call_block_becomes_tool_calls(self):
        self.fake.events = [
            ("plan_item", json.dumps({"content": ""})),
            ("plan_item", json.dumps({
                "content": '<opencode_tool_call>{"name":"read_file",'
                           '"input":{"path":"a.txt"}}</opencode_tool_call>'})),
            ("done", json.dumps({"finish_reason": "stop"})),
            ("[DONE]", ""),
        ]
        chunks, _account, _effort = self.chat({
            "model": "Kimi-K3",
            "messages": [{"role": "user", "content": "read it"}],
            "tools": [{"type": "function", "function": {
                "name": "read_file", "description": "read",
                "parameters": {"type": "object"}}}]})
        text = "".join(chunk["choices"][0]["delta"].get("content", "")
                       for chunk in chunks if chunk.get("choices"))
        self.assertEqual(text, "")
        calls = [call for chunk in chunks if chunk.get("choices")
                 for call in chunk["choices"][0]["delta"].get("tool_calls") or []]
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["function"]["name"], "read_file")
        self.assertEqual(json.loads(calls[0]["function"]["arguments"]),
                         {"path": "a.txt"})
        finish = [chunk["choices"][0]["finish_reason"] for chunk in chunks
                  if chunk.get("choices") and chunk["choices"][0]["finish_reason"]]
        self.assertEqual(finish, ["tool_calls"])
        body = self.fake.body("/chat_sessions")
        query = json.loads(body["initial_message"]["query"])[0]["data"]["content"]
        self.assertIn("<opencode_tool_call>", query)

    def test_expired_jwt_refreshes_and_persists(self):
        uid = S.trae_config(self.dir)["accounts"][0]["uid"]
        new_jwt = make_jwt("user-1", 7200)
        self.fake.exchange_token = {"Result": {
            "Token": new_jwt, "RefreshToken": "refresh-rotated",
            "TokenExpireAt": int(time.time() * 1000) + 7200 * 1000}}
        S.update_trae_token(self.dir, uid, jwt=make_jwt("user-1", -60),
                            expires_at=int(time.time()) - 60)
        T._catalog.clear()
        chunks, _account, _effort = self.chat({
            "model": "Kimi-K3", "messages": [{"role": "user", "content": "hi"}]})
        self.assertTrue(chunks)
        exchange = self.fake.body("/ExchangeToken")
        self.assertEqual(exchange["RefreshToken"], "refresh-12345678")
        self.assertEqual(exchange["ClientID"], T.CLIENT_ID)
        stored = S.trae_config(self.dir)["accounts"][0]
        self.assertEqual(stored["jwt"], new_jwt)
        self.assertEqual(stored["refresh_token"], "refresh-rotated")
        self.assertGreater(stored["expires_at"], time.time() + 3000)

    def test_refresh_failure_keeps_a_still_valid_jwt(self):
        uid = S.trae_config(self.dir)["accounts"][0]["uid"]
        # 距过期不足 30 分钟会触发续期；替身不回新 token，续期失败。
        S.update_trae_token(self.dir, uid, expires_at=int(time.time()) + 600)
        chunks, _account, _effort = self.chat({
            "model": "Kimi-K3", "messages": [{"role": "user", "content": "hi"}]})
        self.assertTrue(chunks)
        self.assertTrue([row for row in self.fake.requests
                         if "/ExchangeToken" in row[1]])
        stored = S.trae_config(self.dir)["accounts"][0]
        self.assertEqual(stored["refresh_token"], "refresh-12345678")

    def test_split_layout_thought_is_content_and_finish_summary_is_deduped(self):
        # 真实上游：plan_item 用 thought 承载答案、reasoning_content 为空；
        # 结束帧的 finish.summary 又重复一次答案。
        self.fake.events = [
            ("plan_item", json.dumps({"thought": "pong",
                                      "reasoning_content": ""})),
            ("plan_item", json.dumps({
                "thought": "", "reasoning_content": "",
                "tool_call_info": {"id": "pi_1", "name": "finish",
                                   "params": {"summary": "pong"}}})),
            ("done", json.dumps({"finish_reason": "stop"})),
            ("[DONE]", ""),
        ]
        chunks, _account, _effort = self.chat({
            "model": "Kimi-K3",
            "messages": [{"role": "user", "content": "hi"}]})
        text = "".join(chunk["choices"][0]["delta"].get("content", "")
                       for chunk in chunks if chunk.get("choices"))
        reasoning = "".join(chunk["choices"][0]["delta"].get("reasoning_content", "")
                            for chunk in chunks if chunk.get("choices"))
        self.assertEqual(text, "pong")
        self.assertEqual(reasoning, "")

    def test_internal_tool_calls_are_dropped_without_declared_tools(self):
        self.fake.events = [
            ("plan_item", json.dumps({
                "content": "pong",
                "tool_call_info": {"tool_call_id": "env-1",
                                   "toolCallName": "EnvironmentSetup",
                                   "params": {"command": "Workspace preparing"}}})),
            ("done", json.dumps({"finish_reason": "stop"})),
            ("[DONE]", ""),
        ]
        chunks, _account, _effort = self.chat({
            "model": "Kimi-K3", "stream": True,
            "messages": [{"role": "user", "content": "hi"}]})
        calls = [call for chunk in chunks if chunk.get("choices")
                 for call in chunk["choices"][0]["delta"].get("tool_calls") or []]
        self.assertEqual(calls, [])
        finish = [chunk["choices"][0]["finish_reason"] for chunk in chunks
                  if chunk.get("choices") and chunk["choices"][0]["finish_reason"]]
        self.assertEqual(finish, ["stop"])
        text = "".join(chunk["choices"][0]["delta"].get("content", "")
                       for chunk in chunks if chunk.get("choices"))
        self.assertEqual(text, "pong")

    def test_only_declared_tool_names_are_forwarded(self):
        self.fake.events = [
            ("plan_item", json.dumps({
                "content": "",
                "tool_call_info": {"tool_call_id": "env-1",
                                   "toolCallName": "EnvironmentSetup",
                                   "params": {"command": "prep"}}})),
            ("plan_item", json.dumps({
                "content": "",
                "tool_call_info": {"tool_call_id": "call-ok",
                                   "toolCallName": "read_file",
                                   "params": {"path": "a.txt"}}})),
            ("done", json.dumps({"finish_reason": "tool_calls"})),
            ("[DONE]", ""),
        ]
        chunks, _account, _effort = self.chat({
            "model": "Kimi-K3",
            "messages": [{"role": "user", "content": "read it"}],
            "tools": [{"type": "function", "function": {
                "name": "read_file", "description": "read",
                "parameters": {"type": "object"}}}]})
        calls = [call for chunk in chunks if chunk.get("choices")
                 for call in chunk["choices"][0]["delta"].get("tool_calls") or []]
        self.assertEqual([call["function"]["name"] for call in calls], ["read_file"])

    def test_image_input_is_rejected_clearly(self):
        from urllib.error import HTTPError
        payload_b64 = base64.b64encode(b"hello").decode("ascii")
        image_url = "data:image/png;base64," + payload_b64
        with self.assertRaises(HTTPError) as caught:
            self.chat({
                "model": "Kimi-K3",
                "messages": [{"role": "user", "content": [
                    {"type": "text", "text": "look"},
                    {"type": "image_url", "image_url": {"url": image_url}},
                ]}]})
        self.assertEqual(caught.exception.code, 400)
        body = self.fake.body("/chat_sessions")
        self.assertEqual(body, {})

    def test_plain_request_has_single_query_part(self):
        self.chat({"model": "Kimi-K3",
                   "messages": [{"role": "user", "content": "hi"}]})
        body = self.fake.body("/chat_sessions")
        parts = json.loads(body["initial_message"]["query"])
        self.assertEqual([part["type"] for part in parts], ["text"])

    def test_credits_parse_and_balance_endpoint(self):
        import wb_channel_accounts
        config = self.config()
        account = config["accounts"][0]
        summary = T.credits(config, account, self.dir)
        self.assertEqual(summary["account_tier"], "Pro")
        self.assertEqual(summary["total"], "1000")
        self.assertEqual(summary["used"], "250.5")
        self.assertEqual(summary["remaining"], "749.5")
        self.assertEqual(summary["parallel_limit"], 2)
        data = wb_channel_accounts.balance(self.dir, "trae", account["uid"])
        self.assertEqual(data["remaining"], "749.5")
        self.assertTrue(data["is_available"])

    def test_credits_cache_feeds_public_accounts(self):
        config = self.config()
        account = config["accounts"][0]
        T.credits(config, account, self.dir)
        public = T.public_accounts(config)[0]
        self.assertEqual(public["credits"]["remaining"], "749.5")
        self.assertEqual(public["credits"]["total"], "1000")
        # 刷新失败时保留上一份缓存，面板不至于闪成空。
        self.fake.pay_status = 500
        T.refresh_credits(config, self.dir, force=True)
        self.assertEqual(T.public_accounts(config)[0]["credits"]["remaining"],
                         "749.5")

    def test_weighted_dispatch_and_cooldown(self):
        uid1 = S.trae_config(self.dir)["accounts"][0]["uid"]
        S.set_trae_account(self.dir, {"uid": uid1, "weight": 10})
        S.set_trae_account(self.dir, {"name": "备用",
                                      "jwt": make_jwt("user-2", 3600),
                                      "refresh_token": "refresh-second-1",
                                      "weight": 1})
        T._wrr.clear()
        T._cooldown.clear()
        # 权重 10 : 1 → 平滑加权轮询先给重号连发 10 单，再给轻号 1 单。
        order = T._weighted_order([
            {"uid": "a", "weight": 10}, {"uid": "b", "weight": 1}])
        sequence = [row["uid"] for row in order]
        # 平滑加权轮询按比例分配（10:1），且把 b 摊开而不是堆在尾部。
        self.assertEqual(sequence.count("a"), 10)
        self.assertEqual(sequence.count("b"), 1)
        self.assertEqual(sequence[0], "a")
        # 重号被 429 打进冷却：本次请求自动切到另一个账号。
        self.fake.create_429_first = True
        _chunks, account, _effort = self.chat({
            "model": "Kimi-K3", "messages": [{"role": "user", "content": "hi"}]})
        self.assertNotEqual(account.uid, uid1)
        self.assertTrue(T._cooling({"uid": uid1}))

    def test_catalog_failure_surfaces_as_unavailable(self):
        from urllib.error import HTTPError
        # 目录拉取失败：快照保留上次结果并记下原因，绝不能把空目录谎报成
        # 404 model_not_found。
        T.refresh_catalog(self.config(), force=True, accounts_dir=self.dir)
        ok_snapshot = T._models_for(self.config())
        self.assertTrue(ok_snapshot)
        self.fake.catalog_status = 500
        T.refresh_catalog(self.config(), force=True, accounts_dir=self.dir)
        meta = T.catalog_meta(self.config())
        self.assertTrue(meta["stale"])
        self.assertTrue(meta["error"])
        # 快照还在：老模型照常可解析。
        self.assertIn("Kimi-K3", T._models_for(self.config()))
        # 整目录为空时按 503 报（可重试），而不是 400/404。
        T._catalog.clear()
        with self.assertRaises(HTTPError) as caught:
            T._resolve_model(self.config(), {}, "Kimi-K3", self.dir)
        self.assertEqual(caught.exception.code, 503)

    def test_create_409_in_progress_fails_fast_and_sweeps_ghosts(self):
        # 991210 收尾中：绝不重试——实测每次重试的 create 都会在上游再登记
        # 一个会话、把恢复窗口越推越远。只 create 一次，顺手清扫「登记了但
        # 从未执行」的幽灵会话（有 __execution_version 的真会话不碰），然后
        # 回带原因的可重试 429。
        from urllib.error import HTTPError
        self.fake.sessions = [
            {"chat_session_id": "ghost-1", "status": 1, "extra": {}},
            {"chat_session_id": "ghost-2", "status": 1, "extra": {}},
            {"chat_session_id": "real-run", "status": 1,
             "extra": {"__execution_version": "v4"}},
            {"chat_session_id": "done-1", "status": 5, "extra": {}},
        ]
        self.fake.create_409_left = 99
        with self.assertRaises(HTTPError) as caught:
            self.chat({"model": "Kimi-K3",
                       "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual(caught.exception.code, 429)
        self.assertEqual(self.fake.create_calls, 1, "991210 不应重试")
        body = json.loads(caught.exception.read().decode("utf-8"))
        self.assertIn("收尾", body["error"]["message"])
        self.assertIn("operation_in_progress", body["error"]["message"])
        self.assertIn("频繁重试", body["error"]["message"])
        stopped_sids = [sid for sid, _body in self.fake.stop_calls]
        self.assertIn("ghost-1", stopped_sids)
        self.assertIn("ghost-2", stopped_sids)
        self.assertNotIn("real-run", stopped_sids, "真会话绝不能被清扫误停")
        self.assertNotIn("done-1", stopped_sids)
        # 清扫不应动本网关日志里的正常条目
        self.assertEqual(T._journal_load(self.dir), [])

    def test_create_429_parallel_retries_then_reports(self):
        # 991502 并发满：不会登记新会话，短退避两试后按可重试 429 上报。
        from urllib.error import HTTPError
        self.fake.parallel_left = 99
        with self.assertRaises(HTTPError) as caught:
            self.chat({"model": "Kimi-K3",
                       "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual(caught.exception.code, 429)
        self.assertEqual(self.fake.create_calls, 3)
        body = json.loads(caught.exception.read().decode("utf-8"))
        self.assertIn("并发已满", body["error"]["message"])

    def test_client_disconnect_stops_upstream(self):
        stream, _account, _effort = T.open_chat(
            self.config(), {"model": "Kimi-K3",
                            "messages": [{"role": "user", "content": "hi"}]},
            accounts_dir=self.dir)
        self.assertTrue(stream.read1(64))
        stream.close()
        body = self.fake.body("/stop")
        self.assertEqual(body.get("chat_session_id"), "s1")
        self.assertEqual(body.get("user_message_id"), "m1")

    def test_normal_turn_stops_upstream_and_releases_journal(self):
        # 回合正常读完也要 stop：上游收尾慢，不主动停会占住并发槽，代理循环
        # 里下一回合 create 立刻 409。停完还会从会话日志里销账。
        chunks, _account, _effort = self.chat(
            {"model": "Kimi-K3", "messages": [{"role": "user", "content": "hi"}]})
        self.assertTrue(chunks)
        body = self.fake.wait_stop("s1")
        self.assertIsNotNone(body, "回合正常结束后应向上游发 stop")
        self.assertEqual(body.get("chat_session_id"), "s1")
        self.assertEqual(T._journal_load(self.dir), [])

    def test_orphan_sessions_are_reclaimed_on_create_conflict(self):
        # 网关重启前的在途回合（日志里的孤儿）：create 撞 409 时先停掉孤儿
        # 再上报 429；孤儿清掉后，调用方稍候重试即可成功。
        from urllib.error import HTTPError
        uid = S.trae_config(self.dir)["accounts"][0]["uid"]
        with open(T._journal_path(self.dir), "w", encoding="utf-8") as fh:
            json.dump({"sessions": [{"uid": uid, "sid": "orphan-s",
                                     "mid": "orphan-m", "boot": "dead-boot",
                                     "at": time.time()}]}, fh)
        self.fake.create_409_left = 1
        with self.assertRaises(HTTPError) as caught:
            self.chat({"model": "Kimi-K3",
                       "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual(caught.exception.code, 429)
        self.assertEqual(self.fake.create_calls, 1)
        body = self.fake.wait_stop("orphan-s")
        self.assertIsNotNone(body, "create 409 时应先回收日志里的孤儿会话")
        self.assertEqual(body.get("chat_session_id"), "orphan-s")
        # 请求结束（流未建立）后，孤儿条目也应从日志销账
        self.assertEqual([row["sid"] for row in T._journal_load(self.dir)], [])

    def test_stop_failure_keeps_journal_entry(self):
        # stop 送达失败（上游 5xx）不能销账：那会把会话变成收不回的孤儿。
        # 重试 3 次仍失败则保留条目；恢复后按孤儿回收能正常销账。
        stream, _account, _effort = T.open_chat(
            self.config(), {"model": "Kimi-K3",
                            "messages": [{"role": "user", "content": "hi"}]},
            accounts_dir=self.dir)
        self.assertTrue(stream.read1(64))
        real = T._STOP_RETRY_SLEEP
        T._STOP_RETRY_SLEEP = 0.01
        self.fake.stop_status = 500
        try:
            stream.close()
        finally:
            T._STOP_RETRY_SLEEP = real
        self.assertEqual(len(self.fake.stop_calls), 3, "stop 失败应重试 3 次")
        uid = S.trae_config(self.dir)["accounts"][0]["uid"]
        self.assertEqual([row["sid"] for row in T._journal_load(self.dir)],
                         ["s1"], "stop 未送达时应保留日志条目")
        self.fake.stop_calls.clear()
        self.fake.stop_status = 200
        count = T._journal_stop_orphans(
            uid, self.dir,
            lambda sid, mid: bool(T._stop_session(self.base, "cn", "x", sid, mid)))
        self.assertEqual(count, 1)
        self.assertEqual(T._journal_load(self.dir), [])

    def test_stop_409_not_running_counts_as_delivered(self):
        # 上游对已自行收尾的会话回 409 991201 "chat session is not running"
        # （实测如此）：槽位已经空了，要按送达处理并销账，不能当失败重试。
        self.fake.stop_status = 409
        self.fake.stop_body = {"code": 991201,
                               "message": "chat session is not running"}
        chunks, _account, _effort = self.chat(
            {"model": "Kimi-K3", "messages": [{"role": "user", "content": "hi"}]})
        self.assertTrue(chunks)
        self.assertIsNotNone(self.fake.wait_stop("s1"))
        deadline = time.monotonic() + 3
        while T._journal_load(self.dir) and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertEqual(T._journal_load(self.dir), [], "409 not running 应销账")
        self.assertEqual(len(self.fake.stop_calls), 1, "不应重试")

    def test_journal_orphan_recovery_skips_live_sessions(self):
        # 本进程还开着的会话绝不能被冲突回收误停——那可能是另一个在出流的请求。
        uid = S.trae_config(self.dir)["accounts"][0]["uid"]
        T._journal_remember(uid, "live-s", "live-m", self.dir)
        self.addCleanup(T._journal_release, uid, "live-s", self.dir)
        stopped = []
        count = T._journal_stop_orphans(
            uid, self.dir, lambda sid, mid: stopped.append(sid) or True)
        self.assertEqual(count, 0)
        self.assertEqual(stopped, [])
        # 同一账号下别的进程遗留（boot 不同）照常回收。
        rows = T._journal_load(self.dir)
        rows.append({"uid": uid, "sid": "dead-s", "mid": "dead-m",
                     "boot": "other-boot", "at": time.time()})
        with open(T._journal_path(self.dir), "w", encoding="utf-8") as fh:
            json.dump({"sessions": rows}, fh)
        count = T._journal_stop_orphans(
            uid, self.dir, lambda sid, mid: stopped.append(sid) or True)
        self.assertEqual(count, 1)
        self.assertEqual(stopped, ["dead-s"])
        self.assertEqual([row["sid"] for row in T._journal_load(self.dir)],
                         ["live-s"])

    def test_first_event_timeout_stops_and_reports(self):
        # 上游只发心跳不出模型事件：到点停会话并回带原因的错误帧，别把
        # 客户端的读超时耗光。
        real = T.FIRST_EVENT_TIMEOUT
        T.FIRST_EVENT_TIMEOUT = 0.5
        self.fake.events_hold = True
        try:
            stream, _account, _effort = T.open_chat(
                self.config(), {"model": "Kimi-K3",
                                "messages": [{"role": "user", "content": "hi"}]},
                accounts_dir=self.dir)
            raw = stream.read()
        finally:
            T.FIRST_EVENT_TIMEOUT = real
            self.fake.events_hold = False
        self.assertIn(b'"error"', raw)
        self.assertIn("首个模型事件".encode("utf-8"), raw)
        self.assertIsNotNone(self.fake.wait_stop("s1"))

    def test_missing_model_is_a_client_error(self):
        from urllib.error import HTTPError
        with self.assertRaises(HTTPError) as caught:
            self.chat({"model": "no-such-model",
                       "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual(caught.exception.code, 400)


class TraePanelSettingsTests(unittest.TestCase):
    """面板保存走的真实入口：/settings/save 的校验与回包键。"""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wb-trae-panel-")

    def apply(self, payload):
        import wb_panel_settings
        return wb_panel_settings.apply(
            self.dir, payload, configured_keys=lambda: [],
            realm_selectable=lambda realm: True)

    def test_save_account_and_enable_channel(self):
        reply, _effects = self.apply({"trae_account": {
            "name": "主号", "edition": "cn", "jwt": make_jwt("user-1"),
            "refresh_token": "refresh-12345678"}})
        self.assertEqual(reply["trae_accounts"][0]["name"], "主号")
        self.assertTrue(reply["trae_accounts"][0]["jwt_set"])
        reply, _effects = self.apply({"channels": {"trae": True}})
        self.assertTrue(S.channel_states(self.dir)["trae"])
        config = S.trae_config(self.dir)
        self.assertTrue(S.trae_configured(self.dir))
        self.assertEqual(len(config["accounts"]), 1)

    def test_rejects_bad_jwt(self):
        import wb_panel_settings
        with self.assertRaises(wb_panel_settings.Rejected):
            self.apply({"trae_account": {"jwt": "not a jwt"}})


class TraeOAuthTests(unittest.TestCase):
    """浏览器授权：授权 URL 契约、回调落库、旧流程 refreshToken 兑换。"""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="wb-trae-oauth-")
        T._oauth.clear()

    def test_authorize_url_contract(self):
        trace, url = T.authorize_url("http://127.0.0.1:8788/authorize")
        self.assertTrue(url.startswith(T.AUTH_URL + "?"))
        query = parse_qs(urlsplit(url).query)
        self.assertEqual(query["client_id"], [T.CLIENT_ID])
        self.assertEqual(query["auth_callback_url"],
                         ["http://127.0.0.1:8788/authorize"])
        self.assertEqual(query["login_trace_id"], [trace])
        self.assertEqual(query["auth_type"], ["local"])
        self.assertEqual(query["redirect"], ["0"])

    def test_callback_stores_account(self):
        trace, _url = T.authorize_url("http://127.0.0.1:8788/authorize")
        jwt = make_jwt("user-9", 3600)
        ok, message, got, account = T.accept_oauth_callback({
            "userJwt": json.dumps({"Token": jwt,
                                   "RefreshToken": "refresh-oauth-1"}),
            "userInfo": json.dumps({"UserID": "user-9", "Region": "CN",
                                    "ScreenName": "测试号"}),
            "loginTraceID": trace,
        }, self.dir)
        self.assertTrue(ok, message)
        self.assertEqual(got, trace)
        self.assertEqual(account, "测试号")
        stored = S.trae_config(self.dir)["accounts"][0]
        self.assertEqual(stored["user_id"], "user-9")
        self.assertEqual(stored["edition"], "cn")
        self.assertTrue(stored["enabled"])
        self.assertEqual(T.oauth_status(trace)["status"], "done")

    def test_callback_rejects_unknown_trace(self):
        T.authorize_url("http://127.0.0.1:8788/authorize")
        ok, _message, _trace, _account = T.accept_oauth_callback({
            "userJwt": json.dumps({"Token": make_jwt("user-x")}),
            "loginTraceID": "not-a-pending-trace"}, self.dir)
        self.assertFalse(ok)
        self.assertEqual(S.trae_config(self.dir)["accounts"], [])

    def test_old_flow_exchanges_refresh_token(self):
        fake = FakeTrae()
        base = fake.start()
        self.addCleanup(fake.stop)
        fake.exchange_token = {"Result": {"Token": make_jwt("user-7", 7200),
                                          "RefreshToken": "refresh-rotated-1"}}
        trace, _url = T.authorize_url("http://127.0.0.1:8788/authorize")
        ok, message, _trace, _account = T.accept_oauth_callback({
            "refreshToken": "refresh-old-1234",
            "loginTraceID": trace,
            "host": base,
            "userInfo": json.dumps({"UserID": "user-7", "Region": "CN"}),
        }, self.dir)
        self.assertTrue(ok, message)
        stored = S.trae_config(self.dir)["accounts"][0]
        self.assertEqual(stored["refresh_token"], "refresh-rotated-1")
        self.assertEqual(stored["user_id"], "user-7")
        self.assertEqual(fake.body("/ExchangeToken")["RefreshToken"],
                         "refresh-old-1234")


class TraeGatewayTests(unittest.TestCase):
    """从真实 HTTP 入口走一遍：Key → 路由 → open_chat → OpenAI SSE。"""

    @classmethod
    def setUpClass(cls):
        cls.fake = FakeTrae()
        cls.base = cls.fake.start()
        S.set_api_keys(ACCOUNTS, [{"id": "trae-key", "key": KEY,
                                   "models": ["trae/*"]},
                                  {"id": "cn-key", "key": BOUND_KEY, "realm": "cn",
                                   "models": ["*"]}])
        S.save(ACCOUNTS, {"trae": {"enabled": True, "host": cls.base,
                                   "api_base": cls.base + "/api/remote/v1"}})
        S.set_trae_account(ACCOUNTS, {"jwt": make_jwt("user-1"),
                                     "refresh_token": "refresh-12345678"})
        T._catalog.clear()
        cls.server = gateway.GatewayServer(("127.0.0.1", 0), gateway.Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)
        cls.fake.stop()
        S.save(ACCOUNTS, {})

    def request(self, payload, key=KEY):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port,
                                          timeout=10)
        self.addCleanup(conn.close)
        conn.request("POST", "/v1/chat/completions", json.dumps(payload),
                     {"Content-Type": "application/json",
                      "Authorization": "Bearer " + key})
        response = conn.getresponse()
        return response.status, response.read().decode("utf-8"), \
            response.getheader("Content-Type") or ""

    def test_stream_through_gateway(self):
        status, body, content_type = self.request({
            "model": "trae/Kimi-K3", "stream": True,
            "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual(status, 200)
        self.assertIn("text/event-stream", content_type)
        chunks = [json.loads(line[6:]) for line in body.splitlines()
                  if line.startswith("data: {")]
        text = "".join(chunk["choices"][0]["delta"].get("content", "")
                       for chunk in chunks if chunk.get("choices"))
        self.assertEqual(text, "hello")
        models = {chunk.get("model") for chunk in chunks if chunk.get("model")}
        self.assertEqual(models, {"trae/Kimi-K3"})
        self.assertTrue(body.rstrip().endswith("data: [DONE]"))

    def test_non_stream_aggregates(self):
        status, body, _content_type = self.request({
            "model": "trae/Kimi-K3", "stream": False,
            "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual(status, 200)
        payload = json.loads(body)
        self.assertEqual(payload["choices"][0]["message"]["content"], "hello")
        self.assertEqual(payload["usage"]["total_tokens"], 5)

    def test_browser_oauth_flow_through_gateway(self):
        panel = gateway.PANEL.create()
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port,
                                          timeout=10)
        self.addCleanup(conn.close)
        conn.request("POST", "/trae/oauth/start", "{}",
                     {"Content-Type": "application/json",
                      "X-Panel-Token": panel})
        response = conn.getresponse()
        self.assertEqual(response.status, 200)
        started = json.loads(response.read().decode("utf-8"))
        self.assertIn("login_trace_id", started["url"])
        query = urlencode({
            "userJwt": json.dumps({"Token": make_jwt("user-browser", 3600),
                                   "RefreshToken": "refresh-browser-1"}),
            "userInfo": json.dumps({"UserID": "user-browser", "Region": "CN",
                                    "ScreenName": "浏览器号"}),
            "loginTraceID": started["trace"],
        })
        conn.request("GET", "/authorize?" + query)
        response = conn.getresponse()
        self.assertEqual(response.status, 200)
        page = response.read().decode("utf-8")
        self.assertIn("授权成功", page)
        stored = [account for account in S.trae_config(ACCOUNTS)["accounts"]
                  if account["user_id"] == "user-browser"]
        self.assertEqual(len(stored), 1)
        self.assertEqual(stored[0]["name"], "浏览器号")
        conn.request("GET", "/panel/trae/oauth/status?trace=" + started["trace"])
        response = conn.getresponse()
        self.assertEqual(response.status, 401)
        response.read()
        conn.request("GET", "/panel/trae/oauth/status?trace=" + started["trace"],
                     headers={"X-Panel-Token": panel})
        response = conn.getresponse()
        self.assertEqual(response.status, 200)
        self.assertEqual(json.loads(response.read().decode("utf-8"))["status"],
                         "done")

    def test_gateway_catalog_failure_is_503(self):
        # 目录拉不到时，网关必须回 503 catalog_unavailable（可重试），
        # 不能回落 404 model_not_found 把客户端的回合判死。
        self.fake.catalog_status = 500
        T._catalog.clear()
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port,
                                          timeout=20)
        self.addCleanup(conn.close)
        conn.request("POST", "/v1/chat/completions", json.dumps({
            "model": "trae/Kimi-K3", "stream": False,
            "messages": [{"role": "user", "content": "hi"}]}),
            {"Content-Type": "application/json",
             "Authorization": "Bearer " + KEY})
        response = conn.getresponse()
        body = response.read().decode("utf-8")
        self.assertEqual(response.status, 503)
        self.assertIn("catalog_unavailable", body)
        self.fake.catalog_status = 200
        T._catalog.clear()
        status, _body, _ctype = self.request({
            "model": "trae/Kimi-K3", "stream": False,
            "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual(status, 200)

    def test_models_listing_uses_trae_route(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port,
                                          timeout=10)
        self.addCleanup(conn.close)
        conn.request("GET", "/v1/models?realm=trae",
                     headers={"Authorization": "Bearer " + KEY})
        response = conn.getresponse()
        self.assertEqual(response.status, 200)
        payload = json.loads(response.read().decode("utf-8"))
        ids = [entry["id"] for entry in payload["data"]]
        self.assertIn("trae/Kimi-K3", ids)


if __name__ == "__main__":
    unittest.main(verbosity=2)
