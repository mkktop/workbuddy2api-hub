"""Exercise the prefixed model API through the real HTTP handler."""

from email.message import Message
import http.client
import io
import json
import os
import sys
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from _isolated_dirs import isolated_data_dirs

_DATA = isolated_data_dirs("wb-model-gateway-")
ACCOUNTS = os.environ["ACCOUNTS_DIR"]

import wb_minimax
import wb_api_channels
import wb_loomy
import wb_channels
import wb_model_gateway as routing
import wb_proxy as gateway
import wb_settings as settings


KEY = "multi-route-test-key"
BOUND_KEY = "domestic-test-key"
ACCOUNT_KEY = "account-scoped-test-key"
MINIMAX_KEY = "minimax-bound-test-key"
MODEL = "example/shared-model"
CN_MODEL = "wb-cn/" + MODEL
INTL_MODEL = "wb-intl/" + MODEL
MESSAGES = [{"role": "user", "content": "ping"}]
OPEN_WITH_FALLBACK = gateway.open_upstream_with_fallback


def sse_events(body):
    return [json.loads(line[6:]) for line in body.splitlines()
            if line.startswith("data: {")]


class ModelGatewayTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        settings.set_enable_anthropic_messages(ACCOUNTS, True)
        settings.set_api_keys(ACCOUNTS, [
            {"id": "multi-key", "key": KEY,
             "models": ["wb-cn/*", INTL_MODEL, "fixture/*", "codearts/*", "offline/*",
                        "minimax/*", "zhipu/*", "deepseek/*", "loomy/*"]},
            {"id": "cn-key", "key": BOUND_KEY, "realm": "cn", "models": ["*"]},
            {"id": "account-key", "key": ACCOUNT_KEY, "accounts": ["mock-account"]},
            {"id": "minimax-key", "key": MINIMAX_KEY, "realm": "minimax"},
        ])
        cls.server = gateway.GatewayServer(("127.0.0.1", 0), gateway.Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)

    def setUp(self):
        self.calls = []

        def fixture_invoke(handler, payload):
            selected = routing.current_route()
            self.calls.append((selected.provider.id, payload["model"], False))
            gateway.record_usage(payload["model"], {"total_tokens": 3}, key=handler._key_id())
            return handler._json(200, {"model": selected.public_model})

        extra = routing.Provider(
            "fixture", lambda: [{"id": "model", "object": "model"}],
            {"chat": fixture_invoke}, lambda: True)
        regions = tuple(gateway.MODEL_GATEWAY.providers.values())
        self.use(gateway, "MODEL_GATEWAY", routing.Registry(regions + (extra,)))
        self.use(gateway, "fetch_models", lambda realm=None: [
            (MODEL, {}), ("domestic-catalogue-model" if realm == "cn" else "intl-other", {})])
        self.use(gateway, "open_upstream_with_fallback", self.open_upstream)
        self.use(gateway, "API_KEY", None)
        self.use(gateway, "POOL", None)
        self.use(gateway, "USAGE_LOG", os.path.join(os.environ["WB_PROXY_USAGE_DIR"], "usage.jsonl"))
        if os.path.exists(gateway.USAGE_LOG):
            os.unlink(gateway.USAGE_LOG)
        self.conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=8)
        self.addCleanup(self.conn.close)

    def use(self, obj, name, value):
        patcher = patch.object(obj, name, value)
        patcher.start()
        self.addCleanup(patcher.stop)

    def open_upstream(self, payload, *, target_realm, allow_realm_fallback, **kwargs):
        self.calls.append((target_realm, payload["model"], allow_realm_fallback))
        chunk = {"id": "chatcmpl-stub", "object": "chat.completion.chunk",
                 "model": payload["model"], "choices": [
                     {"index": 0, "delta": {"role": "assistant", "content": "pong"}, "finish_reason": None}]}
        final = dict(chunk, choices=[{"index": 0, "delta": {}, "finish_reason": "stop"}],
                     usage={"prompt_tokens": 2, "completion_tokens": 1, "total_tokens": 3})
        stream = io.BytesIO(("data: " + json.dumps(chunk) + "\n\ndata: " +
                             json.dumps(final) + "\n\ndata: [DONE]\n\n").encode())
        stream._wb_billed_model = "upstream-resolved-model"
        stream._wb_account_uid = "mock-account"
        return stream, SimpleNamespace(uid="mock-account", realm=target_realm), None

    def request(self, path, payload=None, key=KEY, extra_headers=None):
        headers = {"Content-Type": "application/json"}
        if key:
            headers["Authorization"] = "Bearer " + key
        headers.update(extra_headers or {})
        self.conn.request("GET" if payload is None else "POST", path,
                          json.dumps(payload) if payload is not None else None, headers)
        response = self.conn.getresponse()
        data = response.read().decode()
        return response.status, data if "text/event-stream" in (response.getheader("Content-Type") or "") else json.loads(data)

    def chat(self, model, **extra):
        return {"model": model, "messages": MESSAGES, **extra}

    def test_catalogue_and_key_policy_match(self):
        status, doc = self.request("/v1/models?realm=codearts")
        self.assertEqual(status, 200, doc)
        rows = {row["id"]: row for row in doc["data"]}
        self.assertEqual(set(rows), {CN_MODEL, INTL_MODEL, "wb-cn/domestic-catalogue-model", "fixture/model"})
        self.assertEqual(rows[CN_MODEL]["route_id"], "wb-cn")
        self.assertEqual(rows[CN_MODEL]["upstream_model"], MODEL)
        self.assertIn("responses", rows[INTL_MODEL]["gateway_operations"])
        _, bound = self.request("/v1/models", key=BOUND_KEY)
        self.assertEqual({row["route_id"] for row in bound["data"]}, {"wb-cn"})
        self.assertEqual(self.request("/v1/models", key=None)[0], 401)

    def test_panel_channel_catalog_uses_registry_and_keeps_credentials_private(self):
        panel = {"X-Panel-Token": gateway.PANEL.create()}
        status, view = self.request("/settings", extra_headers=panel)
        self.assertEqual(status, 200)
        self.assertEqual(view["channel_catalog"], wb_channels.panel_catalog())
        self.assertEqual(set(view["channels"]), set(wb_channels.REALMS))
        actual = {route for route in gateway.MODEL_GATEWAY.providers if route != "fixture"}
        self.assertEqual(actual, set(wb_channels.BY_ROUTE))

    def test_settings_validation_rolls_back_entire_submission_and_defers_effects(self):
        path = Path(settings.settings_path(ACCOUNTS))
        before = path.read_bytes()
        panel = {"X-Panel-Token": gateway.PANEL.create()}
        body = {"stats_tz_beijing": True, "codearts": {"timeout_seconds": 17},
                "schedule": {"daily_chat": ["13:21"], "buddy_checkin": {"min_seconds": 5}},
                "api_key": "x"}
        with patch.object(gateway, "configure_timezone") as configure:
            with patch.object(gateway.wb_codearts, "pool_for") as pool_for:
                self.assertEqual(self.request("/settings/save", body, extra_headers=panel)[0], 400)
                self.assertEqual(path.read_bytes(), before)
                configure.assert_not_called()
                pool_for.assert_not_called()
            self.addCleanup(settings.save, ACCOUNTS, json.loads(before))
            body.pop("api_key")
            with patch.object(settings.os, "replace", wraps=settings.os.replace) as replace:
                status, view = self.request("/settings/save", body, extra_headers=panel)
            writes = [c for c in replace.call_args_list if c.args[1] == str(path)]
            self.assertEqual(len(writes), 1)
            self.assertEqual(status, 200, view)
            self.assertEqual(view["schedule"]["daily_chat"], ["13:21"])
            self.assertEqual(view["schedule"]["buddy_checkin"]["min_seconds"], 5)
            self.assertEqual(view["codearts"]["timeout_seconds"], 17)
            configure.assert_called_once_with(True)

    def test_route_failures_stop_before_inference(self):
        cases = [("bare-model", 400, "invalid_model_id"),
                 ("missing/model", 404, "route_not_found"),
                 ("wb-cn/not-found", 404, "model_not_found"),
                 ("wb-intl/intl-other", 403, "model_not_allowed"),
                 ("codearts/model", 503, "route_unavailable")]
        for model, expected, code in cases:
            status, body = self.request("/v1/chat/completions", self.chat(model))
            self.assertEqual((status, body["error"]["code"]), (expected, code))
        self.assertEqual(self.request("/v1/chat/completions", self.chat(INTL_MODEL), key=BOUND_KEY)[0], 403)
        self.assertEqual(self.request("/v1/responses", {"model": "fixture/model", "input": "ping"})[0], 400)
        self.assertEqual(self.request("/gateway/settings/save", {})[0], 404)
        self.assertEqual(self.calls, [])

    def test_one_click_setup_writes_public_model_ids(self):
        base_url = "http://127.0.0.1:8788/v1"
        agents = gateway.agents_module()
        self.use(gateway.Handler, "_agents_client_allowed", lambda self: True)
        with patch.object(agents, "integrate", return_value={}) as integrate:
            status, result = self.request("/agents/apply", {
                "client": "codex", "base_url": base_url, "realm": "cn",
                "model": MODEL, "models": [{"id": MODEL}, {"id": INTL_MODEL}],
            }, extra_headers={"X-Panel-Token": gateway.PANEL.create()})
        self.assertEqual(status, 200, result)
        self.assertEqual(integrate.call_args.args[2], base_url)
        self.assertEqual(integrate.call_args.kwargs["model"], CN_MODEL)
        self.assertEqual([item["id"] for item in integrate.call_args.kwargs["models"]],
                         [CN_MODEL, INTL_MODEL])

    def test_protocols_use_same_route_and_echo_public_id(self):
        status, result = self.request("/v1/chat/completions?realm=intl", self.chat(CN_MODEL),
                                      extra_headers={"X-Realm": "codearts"})
        self.assertEqual(status, 200, result)
        self.assertEqual(result["model"], CN_MODEL)
        self.assertEqual(result["choices"][0]["message"]["content"], "pong")
        status, raw = self.request("/v1/chat/completions", self.chat(INTL_MODEL, stream=True))
        self.assertEqual(status, 200, raw)
        self.assertEqual({e["model"] for e in sse_events(raw)}, {INTL_MODEL})
        status, result = self.request("/v1/responses", {"model": INTL_MODEL, "input": "ping"})
        self.assertEqual((status, result.get("model")), (200, INTL_MODEL), result)
        status, raw = self.request("/v1/responses", {"model": CN_MODEL, "input": "ping", "stream": True})
        self.assertEqual(status, 200, raw)
        self.assertEqual({e["response"]["model"] for e in sse_events(raw) if "response" in e}, {CN_MODEL})
        status, result = self.request("/v1/messages", self.chat(INTL_MODEL, max_tokens=32))
        self.assertEqual((status, result.get("model")), (200, INTL_MODEL), result)
        status, raw = self.request("/v1/messages", self.chat(CN_MODEL, max_tokens=32, stream=True))
        self.assertEqual(status, 200, raw)
        self.assertEqual([e["message"]["model"] for e in sse_events(raw) if e["type"] == "message_start"], [CN_MODEL])
        status, result = self.request("/v1/messages/count_tokens", self.chat(CN_MODEL, max_tokens=32))
        self.assertEqual(status, 200, result)
        self.assertGreater(result["input_tokens"], 0)
        self.assertEqual(self.calls, [(region, MODEL, False) for region in
                                     ("cn", "intl", "intl", "cn", "intl", "cn")])
        with open(gateway.USAGE_LOG, encoding="utf-8") as rows:
            logged = [json.loads(row) for row in rows]
        self.assertEqual([r["route_id"] for r in logged], ["wb-" + c[0] for c in self.calls])
        self.assertEqual(logged[0]["requested_model"], CN_MODEL)
        self.assertEqual(logged[0]["upstream_model"], "upstream-resolved-model")
        self.assertEqual(logged[0]["account"], "mock-account")

    def test_gemini_bridge_preserves_route_key_and_status(self):
        prompt = {"contents": [{"role": "user", "parts": [{"text": "ping"}]}]}
        dom = "/v1beta/models/wb-cn%2Fexample%2Fshared-model:generateContent"
        status, result = self.request(dom + "?key=" + KEY, prompt, key=None)
        self.assertEqual((status, result.get("modelVersion")), (200, CN_MODEL), result)
        self.assertEqual(self.calls, [("cn", MODEL, False)])
        intl = dom.replace("wb-cn", "wb-intl").replace("generateContent", "streamGenerateContent")
        status, result = self.request(intl, prompt, key=None, extra_headers={"x-goog-api-key": BOUND_KEY})
        self.assertEqual((status, result["error"]["status"]), (403, "PERMISSION_DENIED"))
        self.assertEqual(len(self.calls), 1)

    def test_new_adapter_registers_without_an_http_route(self):
        status, result = self.request("/v1/chat/completions", self.chat("fixture/model"))
        self.assertEqual((status, result.get("model")), (200, "fixture/model"), result)
        self.assertEqual(self.calls, [("fixture", "model", False)])
        def broken_catalog():
            raise OSError("private token")

        unavailable = routing.Provider("offline", broken_catalog,
                                       {"chat": lambda *args: None}, lambda: True)
        registry = routing.Registry(tuple(gateway.MODEL_GATEWAY.providers.values()) + (unavailable,))
        self.use(gateway, "MODEL_GATEWAY", registry)
        status, result = self.request("/v1/models")
        self.assertEqual(status, 200, result)
        self.assertIn("offline", result["unavailable_routes"])
        status, result = self.request("/v1/chat/completions", self.chat("offline/model"))
        self.assertEqual((status, result["error"]["code"]), (503, "catalog_unavailable"))
        self.assertNotIn("private token", json.dumps(result))

    def test_chat_adapter_reuses_codecs_and_receives_account_scope(self):
        def cross_platform_lookup(uid):
            self.fail("external usage touched the WorkBuddy account pool: " + uid)

        def open_chat(payload, *, session_key, allowed_accounts):
            self.assertEqual(allowed_accounts, {"mock-account"})
            selected = routing.current_route()
            return self.open_upstream(payload, target_realm=selected.usage_realm,
                                      allow_realm_fallback=False)

        adapter = routing.Provider(
            "new-platform", lambda: [{"id": MODEL}], gateway.TEXT_MODEL_OPERATIONS,
            lambda: True, open_chat=open_chat, account_ids=lambda: ["mock-account"])
        registry = routing.Registry(tuple(gateway.MODEL_GATEWAY.providers.values()) + (adapter,))
        self.use(gateway, "MODEL_GATEWAY", registry)
        self.use(gateway, "open_upstream_with_fallback", OPEN_WITH_FALLBACK)
        self.use(gateway, "POOL", SimpleNamespace(accounts=[], get=cross_platform_lookup))
        status, catalogue = self.request("/v1/models", key=ACCOUNT_KEY)
        public_model = "new-platform/" + MODEL
        self.assertEqual(status, 200)
        self.assertEqual([row["id"] for row in catalogue["data"]], [public_model])
        self.assertEqual(self.request("/v1/chat/completions",
                                      self.chat("fixture/model"), key=ACCOUNT_KEY)[0], 403)
        status, response = self.request("/v1/responses",
                                        {"model": public_model, "input": "ping"}, key=ACCOUNT_KEY)
        self.assertEqual((status, response.get("model")), (200, public_model), response)
        status, response = self.request("/v1/messages",
                                        self.chat(public_model, max_tokens=32), key=ACCOUNT_KEY)
        self.assertEqual((status, response.get("model")), (200, public_model), response)
        self.assertEqual(self.calls, [("new-platform", MODEL, False)] * 2)

    def test_minimax_subscription_settings_catalogue_and_chat(self):
        model = "MiniMax-M3.1-Flash"
        public_model = "minimax/" + model
        subscription_key = "sk-cp-fixture-key"
        panel = {"X-Panel-Token": gateway.PANEL.create()}
        config_patch = {"enabled": True, "region": "global", "api_key": subscription_key, "models": [model]}
        self.addCleanup(settings.set_minimax_config, ACCOUNTS, {"api_key": None})
        self.use(gateway, "CURRENT_REALM", "intl")
        self.use(wb_minimax, "_catalog_cache", {})
        self.assertEqual(self.request("/v1/chat/completions", self.chat(public_model))[0], 503)
        self.assertEqual(self.request("/realm", {"realm": "minimax"}, extra_headers=panel)[0], 400)
        self.assertEqual(self.request("/settings/save", {"minimax": config_patch})[0], 401)
        self.assertEqual(self.request("/settings/save", {"minimax": dict(config_patch, api_key="payg-key")}, extra_headers=panel)[0], 400)
        status, saved = self.request("/settings/save", {"minimax": config_patch}, extra_headers=panel)
        self.assertEqual(status, 200, saved)
        self.assertEqual(saved["minimax"], {"enabled": True, "region": "global", "key_set": True, "models": [model]})
        self.assertNotIn(subscription_key, json.dumps(self.request("/settings", extra_headers=panel)[1]))
        official = {"object": "list", "data": [
            {"id": model, "object": "model", "created": 100, "owned_by": "MiniMax"},
            {"id": "MiniMax-M3", "object": "model", "created": 90, "owned_by": "MiniMax"},
        ]}
        with patch.object(wb_minimax._http, "open",
                          return_value=io.BytesIO(json.dumps(official).encode())) as discovery:
            status, catalogue = self.request("/v1/models")
            req = discovery.call_args.args[0]
            self.assertEqual(req.full_url, "https://api.minimax.io/v1/models")
            self.assertEqual(req.get_method(), "GET")
            self.assertEqual(req.get_header("Authorization"), "Bearer " + subscription_key)
            self.assertEqual(discovery.call_count, 1)
        self.assertEqual(status, 200)
        entry = next(row for row in catalogue["data"] if row["id"] == public_model)
        self.assertEqual(entry["upstream_model"], model)
        self.assertEqual(entry["route_realm"], "minimax")
        self.assertEqual(entry["created"], 100)
        self.assertEqual(entry["context_length"], 1_000_000)
        self.assertEqual(entry["max_output_tokens"], 524_288)
        self.assertNotIn("minimax/MiniMax-M3", [row["id"] for row in catalogue["data"]])
        self.assertEqual(self.request("/realm")[1]["options"][:3], ["intl", "cn", "minimax"])
        status, panel_catalogue = self.request("/panel/model-catalog?realm=minimax", extra_headers=panel)
        self.assertEqual(status, 200, panel_catalogue)
        enabled, discovered = panel_catalogue["data"]
        self.assertEqual(enabled["client_model_id"], public_model)
        self.assertEqual(discovered["id"], "minimax/MiniMax-M3")
        self.assertTrue(discovered["catalog_only"])
        self.assertNotIn("client_model_id", discovered)
        self.assertEqual(discovered["context_length"], 1_000_000)
        self.assertEqual(panel_catalogue["catalog"]["official_models"], [model, "MiniMax-M3"])
        self.assertFalse(panel_catalogue["catalog"]["stale"])
        status, legacy = self.request("/models?realm=minimax", key=MINIMAX_KEY)
        self.assertEqual(status, 200, legacy)
        self.assertEqual([row["id"] for row in legacy["data"]], [public_model])
        config = settings.minimax_config(ACCOUNTS)
        wb_minimax._catalog_cache[wb_minimax._catalog_key(config)]["checked_at"] -= wb_minimax._CATALOG_RETRY
        with patch.object(wb_minimax._http, "open", side_effect=OSError("offline")):
            status, stale_catalogue = self.request(
                "/panel/model-catalog?realm=minimax&refresh=1", extra_headers=panel)
        self.assertEqual(status, 200)
        self.assertEqual(stale_catalogue["data"], panel_catalogue["data"])
        self.assertTrue(stale_catalogue["catalog"]["stale"])
        self.assertEqual(stale_catalogue["catalog"]["fetched_at"], panel_catalogue["catalog"]["fetched_at"])
        rotated = [dict(account, api_key="sk-cp-other-key") for account in config["accounts"]]
        self.assertFalse(wb_minimax.catalog_meta(dict(config, accounts=rotated))["official_models"])
        status, bound_catalogue = self.request("/v1/models", key=MINIMAX_KEY)
        self.assertEqual(status, 200, bound_catalogue)
        self.assertEqual([row["id"] for row in bound_catalogue["data"]], [public_model])
        self.assertEqual(self.request("/v1/chat/completions", self.chat(CN_MODEL), key=MINIMAX_KEY)[0], 403)
        self.assertEqual(self.request("/chat/completions?realm=cn", self.chat(CN_MODEL), key=MINIMAX_KEY)[0], 403)
        self.use(gateway.Handler, "_agents_client_allowed", lambda self: True)
        agents = gateway.agents_module()
        with patch.object(agents, "overview", return_value={}):
            for key_id, visible in (("multi-key", True), ("cn-key", False), ("account-key", False)):
                status, view = self.request("/agents?realm=cn&key_id=" + key_id, extra_headers=panel)
                self.assertEqual(status, 200, view)
                self.assertEqual(any(m["id"] == public_model for m in view["models"]), visible)
            status, view = self.request("/agents?realm=cn&key_id=minimax-key", extra_headers=panel)
            self.assertEqual((status, view["realm"]), (200, "minimax"))
            self.assertEqual([row["id"] for row in view["models"]], [public_model])
            self.assertEqual(view["models"][0]["context_window"], 1_000_000)
        apply_payload = {"client": "codex", "base_url": "http://127.0.0.1:8788/v1",
                         "model": public_model, "models": [public_model]}
        with patch.object(agents, "integrate", return_value={}) as integrate:
            status, applied = self.request("/agents/apply", dict(apply_payload, key_id="multi-key"),
                                           extra_headers=panel)
            self.assertEqual(status, 200, applied)
            self.assertEqual(integrate.call_args.kwargs["model"], public_model)
            self.assertEqual(self.request("/agents/apply", dict(apply_payload, key_id="cn-key"),
                                          extra_headers=panel)[0], 403)
            self.assertEqual(integrate.call_count, 1)
            status, result = self.request("/agents/apply", dict(apply_payload, key_id="minimax-key"),
                                          extra_headers=panel)
            self.assertEqual(status, 200, result)
        for key in (BOUND_KEY, ACCOUNT_KEY):
            self.assertEqual(self.request("/v1/chat/completions", self.chat(public_model), key=key)[0], 403)
        self.assertEqual(self.request("/panel/minimax/quota")[0], 401)
        self.use(gateway, "open_upstream_with_fallback", OPEN_WITH_FALLBACK)

        def response(payload, content_type):
            result = io.BytesIO(payload.encode())
            result.headers = Message()
            result.headers["Content-Type"] = content_type
            return result

        chunk = {"id": "chatcmpl-minimax", "object": "chat.completion.chunk",
                 "model": model, "choices": [
                     {"index": 0, "delta": {"role": "assistant", "content": "套餐回复"}, "finish_reason": None}]}
        thought = dict(chunk, choices=[{"index": 0, "delta": {"reasoning_content": "思考片段"},
                                        "finish_reason": None}])
        final = dict(chunk, choices=[{"index": 0, "delta": {}, "finish_reason": "stop"}],
                     usage={"prompt_tokens": 2, "completion_tokens": 2, "total_tokens": 4,
                            "completion_tokens_details": {"reasoning_tokens": 1}})
        transcript = "".join("data: " + json.dumps(frame) + "\n\n" for frame in (thought, chunk, final))
        transcript += "data: [DONE]\n\n"
        requests = []

        def simulated_upstream(req, timeout):
            requests.append((req.full_url, req.get_header("Authorization"), req.data))
            if req.full_url.endswith("/token_plan/remains"):
                return response(json.dumps({"model_remains": [{
                    "model_name": "general", "current_interval_remaining_percent": 67,
                    "current_weekly_total_count": 100, "current_weekly_usage_count": 83,
                }]}), "application/json")
            return response(transcript, "text/event-stream")

        with patch.object(wb_minimax._http, "open", side_effect=simulated_upstream):
            status, result = self.request("/v1/chat/completions", self.chat(
                public_model, reasoning_effort="high", reasoningEffort="low"), key=MINIMAX_KEY)
            self.assertEqual((status, result["model"]), (200, public_model))
            self.assertEqual(result["choices"][0]["message"]["content"], "套餐回复")
            self.assertEqual(result["choices"][0]["message"]["reasoning_content"], "思考片段")
            status, result = self.request("/v1/responses", {
                "model": public_model, "input": "ping", "stream": True, "reasoning": {"effort": "xhigh"}})
            self.assertEqual(status, 200, result)
            self.assertIn("response.reasoning_summary_text.delta", result)
            self.assertIn("response.completed", result)
            status, result = self.request("/v1/messages", self.chat(public_model, max_tokens=32))
            self.assertEqual((status, result.get("model")), (200, public_model), result)
            self.assertIn("thinking", {block.get("type") for block in result["content"]})
            status, result = self.request("/panel/minimax/quota", extra_headers=panel)
            self.assertEqual((status, result), (200, {"windows": [
                {"model": "general", "interval_percent": 67, "weekly_percent": 83.0}
            ]}))
            status, result = self.request("/realm", {"realm": "minimax"}, extra_headers=panel)
            self.assertEqual((status, result["current"]), (200, "minimax"))
            self.assertEqual(json.loads(Path(gateway.realm_state_file()).read_text())["realm"], "minimax")
            gateway.CURRENT_REALM = "intl"
            self.assertEqual(gateway.load_persisted_realm(), "minimax")
            status, result = self.request("/chat/completions", self.chat(model, reasoning={"effort": "medium"}))
            self.assertEqual((status, result["model"]), (200, public_model))
            status, result = self.request("/chat/completions", self.chat(
                model, stream=True, reasoningEffort="max"), key=MINIMAX_KEY)
            self.assertEqual(status, 200, result)
            events = sse_events(result)
            self.assertTrue(all(frame["model"] == public_model for frame in events))
            self.assertIn("思考片段", [choice["delta"].get("reasoning_content")
                                      for frame in events for choice in frame["choices"]])
            self.assertEqual(events[-1]["usage"]["completion_tokens_details"]["reasoning_tokens"], 1)
        for url, authorization, body in requests[:3]:
            self.assertEqual(url, "https://api.minimax.io/v1/chat/completions")
            self.assertEqual(authorization, "Bearer " + subscription_key)
            payload = json.loads(body)
            self.assertEqual(payload["model"], model)
            self.assertTrue(payload["stream"])
            self.assertTrue(payload["stream_options"]["include_usage"])
        self.assertEqual(requests[3], ("https://www.minimax.io/v1/token_plan/remains", "Bearer " + subscription_key, None))
        payloads = [json.loads(body) for _, _, body in requests if body]
        self.assertEqual([body.get("reasoning_effort") for body in payloads],
                         ["high", "xhigh", None, "medium", "max"])
        for body in payloads:
            self.assertEqual(body["thinking"], {"type": "adaptive"})
            self.assertTrue(body["reasoning_split"])
        self.assertNotIn(subscription_key, Path(gateway.USAGE_LOG).read_text(encoding="utf-8"))
        status, analytics = self.request("/usage/analytics?realm=all&range=all", extra_headers=panel)
        self.assertEqual(status, 200, analytics)
        mini_usage = next(entry for entry in analytics["models"] if entry["model"] == public_model)
        self.assertEqual(mini_usage["window"]["requests"], 5)
        self.assertEqual(mini_usage["window"]["total_tokens"], 20)
        status, scoped = self.request("/usage?realm=minimax", extra_headers=panel)
        self.assertEqual((status, scoped["requests"], scoped["total_tokens"]), (200, 5, 20))
        status, recent = self.request("/usage/recent?realm=all&watch=1&limit=12", extra_headers=panel)
        self.assertEqual(status, 200, recent)
        mini_rows = [row for row in recent["rows"] if row.get("route_id") == "minimax"]
        self.assertEqual(len(mini_rows), 5)
        self.assertTrue(all(row["requested_model"] == public_model for row in mini_rows))
        self.assertTrue(all(row["realm"] == "minimax" for row in mini_rows))
        self.assertTrue(all(row["reasoning_tokens"] == 1 for row in mini_rows))
        self.assertEqual({row.get("reasoning_effort") for row in mini_rows},
                         {"high", "xhigh", None, "medium", "max"})

        error = response(json.dumps({"base_resp": {"status_code": 1002, "status_msg": subscription_key}}),
                         "application/json")
        with patch.object(wb_minimax._http, "open", return_value=error):
            status, result = self.request("/v1/responses", {"model": public_model, "input": "ping"})
            self.assertEqual(status, 429, result)
            self.assertNotIn(subscription_key, json.dumps(result))
        status, saved = self.request("/settings/save", {"minimax": {"api_key": None}}, extra_headers=panel)
        self.assertEqual(status, 200, saved)
        self.assertFalse(saved["minimax"]["enabled"])
        self.assertFalse(saved["minimax"]["key_set"])
        self.assertEqual(self.request("/realm")[1]["current"], "intl")
        self.assertEqual(self.request("/v1/chat/completions", self.chat(public_model), key=MINIMAX_KEY)[0], 503)

    def test_minimax_account_pool_and_model_toggle(self):
        original = json.loads(json.dumps(settings.load(ACCOUNTS)))
        self.addCleanup(settings.save, ACCOUNTS, original)
        self.use(gateway, "open_upstream_with_fallback", OPEN_WITH_FALLBACK)
        self.use(wb_minimax, "_last_used", {})
        panel = {"X-Panel-Token": gateway.PANEL.create()}

        def save(patch):
            return self.request("/settings/save", {"minimax": patch}, extra_headers=panel)

        secrets = ["sk-cp-first-fixture", "sk-cp-second-fixture"]
        for region, secret in zip(("cn", "global"), secrets):
            status, result = save({"account": {"name": region, "region": region, "api_key": secret}})
            self.assertEqual(status, 200, result)
            self.assertNotIn(secret, json.dumps(result))
        self.assertFalse(result["channels"]["minimax"], "adding accounts must not enable the channel")
        self.assertFalse(result["minimax"]["enabled"])
        accounts = result["minimax_accounts"]
        self.assertEqual([a["region"] for a in accounts], ["cn", "global"])
        self.assertEqual(len({a["uid"] for a in accounts}), 2)
        self.assertEqual(save({"account": {"region": "cn", "api_key": secrets[0]}})[0], 400)
        status, result = self.request("/settings/save", {"channels": {"minimax": True}}, extra_headers=panel)
        self.assertEqual(status, 200, result)
        self.assertTrue(result["minimax"]["enabled"])
        self.assertEqual(save({"model_toggle": {"id": "MiniMax-M3", "enabled": True}})[0], 200)
        self.assertIn("MiniMax-M3", settings.minimax_config(ACCOUNTS)["models"])
        self.assertEqual(save({"model_toggle": {"id": "MiniMax-M3", "enabled": False}})[0], 200)
        self.assertNotIn("MiniMax-M3", settings.minimax_config(ACCOUNTS)["models"])

        model = "minimax/MiniMax-M3.1-Flash"
        attempts = []
        fail_first = False

        def upstream(req, timeout):
            auth = req.get_header("Authorization")
            attempts.append((req.host, auth))
            if fail_first and auth.endswith(secrets[0]):
                raise HTTPError(req.full_url, 429, "fixture", {}, None)
            chunks = [
                {"id": "pool", "choices": [{"index": 0, "delta": {"content": "ok"},
                                           "finish_reason": "stop"}],
                 "usage": {"prompt_tokens": 2, "completion_tokens": 1, "total_tokens": 3}},
            ]
            response = io.BytesIO(("".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks)
                                   + "data: [DONE]\n\n").encode())
            response.headers = Message()
            response.headers["Content-Type"] = "text/event-stream"
            return response

        with patch.object(wb_minimax._http, "open", side_effect=upstream):
            for _ in range(2):
                self.assertEqual(self.request("/v1/chat/completions", self.chat(model), key=MINIMAX_KEY)[0], 200)
            self.assertEqual([host for host, _ in attempts], ["api.minimax.cn", "api.minimax.io"])
            fail_first = True
            self.assertEqual(self.request("/v1/chat/completions", self.chat(model), key=MINIMAX_KEY)[0], 200)
            self.assertEqual([host for host, _ in attempts[-2:]], ["api.minimax.cn", "api.minimax.io"])
            self.assertEqual(save({"account": {"uid": accounts[0]["uid"], "enabled": False}})[0], 200)
            self.assertEqual(self.request("/v1/chat/completions", self.chat(model), key=MINIMAX_KEY)[0], 200)
            self.assertEqual(attempts[-1][0], "api.minimax.io")
        _, recent = self.request("/usage/recent?realm=minimax&limit=12", extra_headers=panel)
        self.assertEqual({row["account"] for row in recent["rows"]}, {a["uid"] for a in accounts})
        status, paused = self.request("/settings/save", {"channels": {"minimax": False}}, extra_headers=panel)
        self.assertEqual(status, 200, paused)
        self.assertEqual([a["uid"] for a in paused["minimax_accounts"]], [a["uid"] for a in accounts])
        self.assertEqual(self.request("/v1/chat/completions", self.chat(model), key=MINIMAX_KEY)[0], 503)

    def test_zhipu_plan_and_deepseek_api_share_gateway_operations(self):
        original = json.loads(json.dumps(settings.load(ACCOUNTS)))
        self.addCleanup(settings.save, ACCOUNTS, original)
        panel = {"X-Panel-Token": gateway.PANEL.create()}
        self.use(gateway, "open_upstream_with_fallback", OPEN_WITH_FALLBACK)
        self.use(gateway.Handler, "_agents_client_allowed", lambda self: True)
        self.use(wb_api_channels, "_deepseek_catalog", {})

        keys = {"zhipu": "test-zhipu.plan-key", "deepseek": "sk-test-deepseek"}
        ids = {}
        for channel, key in keys.items():
            patch_body = {"api_channel_account": {"channel": channel, "account": {"name": channel, "api_key": key}}}
            self.assertEqual(self.request("/settings/save", patch_body)[0], 401)
            status, saved = self.request("/settings/save", patch_body, extra_headers=panel)
            self.assertEqual(status, 200, saved)
            self.assertNotIn(key, json.dumps(saved))
            self.assertFalse(saved["channels"][channel])
            row, = saved["api_channel_accounts"][channel]
            ids[channel] = row["uid"]
        self.assertEqual(self.request("/settings/save", {"channels": dict.fromkeys(keys, True)},
                                      extra_headers=panel)[0], 200)
        self.assertNotIn(keys["deepseek"], json.dumps(self.request("/settings", extra_headers=panel)[1]))
        self.assertEqual(self.request("/panel/deepseek/balance?uid=" + ids["deepseek"])[0], 401)
        zhipu_quota_path = "/panel/channel-balance?channel=zhipu&uid=" + ids["zhipu"]
        self.assertEqual(self.request(zhipu_quota_path)[0], 401)

        calls = []

        def official(req, timeout):
            url = req.full_url
            channel = "deepseek" if "deepseek.com" in url else "zhipu"
            auth_prefix = "" if url == wb_api_channels.ZHIPU_QUOTA_URL else "Bearer "
            self.assertEqual(req.get_header("Authorization"), auth_prefix + keys[channel])
            payload = json.loads(req.data) if req.data else None
            calls.append((url, payload))
            if url.endswith("/models"):
                packet = {"data": [{"id": "deepseek-flash", "name": "DeepSeek Flash", "context_window": 1048576,
                                    "max_output_tokens": 393216, "input_modalities": ["text", "image"],
                                    "effort": {"supported_levels": ["low", "high", "max"], "default_level": "high"}}]}
            elif url.endswith("/user/balance"):
                packet = {"is_available": True, "balance_infos": [
                    {"currency": "CNY", "total_balance": "12.00", "granted_balance": "2.00",
                     "topped_up_balance": "10.00"}]}
            elif url == wb_api_channels.ZHIPU_QUOTA_URL:
                self.assertEqual(req.get_method(), "GET")
                packet = {"success": True, "data": {"limits": [
                    {"type": "TOKENS_LIMIT", "unit": 3, "number": 5, "percentage": 12, "nextResetTime": 1796038843179},
                    {"type": "CREDIT_LIMIT", "unit": 6, "number": 1, "percentage": 100},
                    {"type": "TIME_LIMIT", "unit": 5, "number": 1, "remaining": 811, "usage": 1000},
                ]}}
            else:
                transcript = [
                    {"id": "chatcmpl-test", "model": payload["model"], "choices": [
                        {"index": 0, "delta": {"reasoning_content": "thought"}, "finish_reason": None}]},
                    {"id": "chatcmpl-test", "model": payload["model"], "choices": [
                        {"index": 0, "delta": {"content": "pong"}, "finish_reason": "stop"}],
                     "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5,
                               "completion_tokens_details": {"reasoning_tokens": 1}}}]
                packet = None
            response = io.BytesIO((json.dumps(packet) if packet is not None else
                                   "".join("data: " + json.dumps(event) + "\n\n" for event in transcript)
                                   + "data: [DONE]\n\n").encode())
            response.headers = Message()
            response.headers["Content-Type"] = "application/json" if packet is not None else "text/event-stream"
            return response

        with patch.object(wb_api_channels._http, "open", side_effect=official):
            status, catalogue = self.request("/v1/models")
            self.assertEqual(status, 200, catalogue)
            models = {row["id"]: row for row in catalogue["data"]}
            glm = "zhipu/glm-5.4"
            deepseek = "deepseek/deepseek-flash"
            self.assertEqual(models[glm]["route_realm"], "zhipu")
            self.assertEqual(models[deepseek]["reasoning_efforts"], ["low", "high", "max"])
            for model, channel, effort in ((glm, "zhipu", "max"), (deepseek, "deepseek", "high")):
                status, result = self.request("/v1/chat/completions", self.chat(
                    model, reasoningEffort="xhigh", max_completion_tokens=20))
                self.assertEqual((status, result["model"]), (200, model))
                self.assertEqual(result["choices"][0]["message"]["reasoning_content"], "thought")
                url, payload = calls[-1]
                self.assertEqual(url, wb_api_channels.CHAT_BASE[channel] + "/chat/completions")
                self.assertEqual((payload["model"], payload["reasoning_effort"], payload["max_tokens"]),
                                 (model.split("/", 1)[1], effort, 20))
                status, result = self.request("/usage/recent?realm=" + channel, extra_headers=panel)
                row, = result["rows"]
                self.assertEqual((status, row["requested_model"], row["account"], row["reasoning_tokens"]),
                                 (200, model, ids[channel], 1))
                self.assertEqual(row["cost_policy"], channel + ":unpriced")
            status, result = self.request("/v1/responses", {
                "model": glm, "input": "ping", "reasoning": {"effort": "low"}, "stream": True})
            self.assertEqual(status, 200)
            self.assertIn("response.reasoning_summary_text.delta", result)
            balance = {"is_available": True, "balances": [
                {"currency": "CNY", "total_balance": "12.00", "granted_balance": "2.00",
                 "topped_up_balance": "10.00"}]}
            self.assertEqual(self.request("/panel/deepseek/balance?uid=" + ids["deepseek"], extra_headers=panel),
                             (200, balance))
            self.assertEqual(self.request("/panel/channel-balance?channel=deepseek&uid=" + ids["deepseek"],
                                          extra_headers=panel),
                             (200, balance))
            self.assertEqual(self.request(zhipu_quota_path, extra_headers=panel), (200, {"windows": [
                {"kind": "TOKENS_LIMIT", "period": "five_hours", "remaining_percent": 88, "reset_at_ms": 1796038843179},
                {"kind": "CREDIT_LIMIT", "period": "week", "remaining_percent": 0, "reset_at_ms": None},
                {"kind": "TIME_LIMIT", "period": "month", "remaining_percent": 81.1, "reset_at_ms": None},
            ]}))
            with patch.object(gateway.agents_module(), "integrate", return_value={}) as integrate:
                status, result = self.request("/agents/apply", {
                    "base_url": "http://127.0.0.1:8788/v1", "client": "dsh", "key_id": "multi-key",
                    "realm": "cn", "models": [glm, deepseek]}, extra_headers=panel)
                self.assertEqual(status, 200, result)
                self.assertTrue(all(row["reasoning_efforts"] == ["low", "high", "max"]
                                    for row in integrate.call_args.kwargs["models"]))
            self.assertEqual(self.request("/v1/chat/completions", self.chat(deepseek), key=BOUND_KEY)[0], 403)
            status, saved = self.request("/settings/save", {"channels": {"deepseek": False}}, extra_headers=panel)
            self.assertEqual(status, 200)
            self.assertFalse(saved["channels"]["deepseek"])
            self.assertEqual(self.request("/v1/chat/completions", self.chat(deepseek))[0], 503)

    def test_loomy_session_catalogue_points_and_failover(self):
        self.addCleanup(settings.save, ACCOUNTS, json.loads(json.dumps(settings.load(ACCOUNTS))))
        self.use(gateway, "open_upstream_with_fallback", OPEN_WITH_FALLBACK)
        self.use(wb_api_channels, "_loomy_catalog", {})
        panel = {"X-Panel-Token": gateway.PANEL.create()}
        sessions = ["expired-session", "active-session"]
        for session in sessions:
            patch_body = {"api_channel_account": {"channel": "loomy", "account": {"api_key": session}}}
            status, saved = self.request("/settings/save", patch_body, extra_headers=panel)
            self.assertEqual(status, 200, saved)
            self.assertNotIn(session, json.dumps(saved))
            self.assertFalse(saved["channels"]["loomy"])
        uid = saved["api_channel_accounts"]["loomy"][1]["uid"]
        model = "loomy/spark-x"
        self.assertEqual(self.request("/v1/chat/completions", self.chat(model))[0], 503)
        self.assertEqual(self.request("/settings/save", {"channels": {"loomy": True}}, extra_headers=panel)[0], 200)
        self.assertNotIn(sessions[1], json.dumps(self.request("/settings", extra_headers=panel)[1]))
        traces, chats = set(), []
        charges = iter(["0.125", 0.25, 0.375, 0, None, 0.001])

        def upstream(req, timeout):
            session = req.get_header("Token")
            self.assertIn(session, sessions)
            self.assertEqual(req.get_header("Authorization"), "Bearer " + session)
            self.assertTrue(req.get_header("Loomy-version"))
            trace = req.get_header("Traceparent")
            self.assertRegex(trace, r"^00-[0-9a-f]{32}-[0-9a-f]{16}-01$")
            self.assertNotIn(trace, traces)
            traces.add(trace)
            base = "https://loomyad.xunfei.cn/api/v1/"
            self.assertTrue(req.full_url.startswith(base))
            path = req.full_url[len(base):]
            if path == "chat/completions":
                self.assertEqual(timeout, 300)
                chats.append((session, json.loads(req.data)))
            if session == sessions[0]:
                raise HTTPError(req.full_url, 401, "expired", None, None)
            if path == "models":
                data = [{"id": "spark-x", "context_length": 128000, "max_output_tokens": 4096,
                         "capabilities": {"reasoning": True, "function_calling": True},
                         "modalities": ["text", "image"], "multiplier": 0.1,
                         "reasoning_efforts": ["low", "high"]},
                        {"id": "qwen-image-3.0-pro"}, {"id": "embed", "type": "embedding"}]
            elif path == "points/records?record_type=all&page_no=1&page_size=1":
                data = {"balance": 12, "dailyBalance": 0, "availableBalance": 12, "list": ["private"]}
            elif path == "points/records?record_type=all&page_no=1&page_size=50":
                data = {"list": [{"direction": "debit", "createdAt": 1797220874, "pointsActual": "1",
                                  "modelName": "spark-x2.6-low", "description": "private"},
                                 {"direction": "credit", "createdAt": 1797220800, "pointsActual": 50},
                                 {"direction": "debit", "createdAt": 1797220800, "pointsActual": "NaN"}]}
            else:
                self.assertEqual(path, "chat/completions")
                stream, _, _ = self.open_upstream(chats[-1][1], target_realm="loomy", allow_realm_fallback=False)
                self.assertTrue(chats[-1][1]["stream_options"]["include_usage"])
                points = next(charges)
                if points is not None:
                    # A trailing points-only frame must not wipe the token totals.
                    # Repeated snapshots describe one charge, not two.
                    frame = json.dumps({"choices": [], "usage": {"points_consumed": points}})
                    stream = io.BytesIO(stream.getvalue().replace(
                        b"data: [DONE]", ("data: " + frame + "\n\n").encode() * 2 + b"data: [DONE]"))
                stream.headers = Message()
                stream.headers["Content-Type"] = "text/event-stream"
                return stream
            return io.BytesIO(json.dumps({"data": data}).encode())

        with patch.object(wb_api_channels._http, "open", side_effect=upstream):
            status, doc = self.request("/v1/models")
            self.assertEqual(status, 200, doc)
            row, = [m for m in doc["data"] if m["route_realm"] == "loomy"]
            self.assertEqual((row["id"], row["context_window"], row["max_output"]), (model, 128000, 4096))
            self.assertEqual(row["credits"], 0.1)
            self.assertTrue(row["supports_vision"] and row["supports_tool_calls"] and row["supports_reasoning"])
            self.assertEqual(self.request("/v1/chat/completions", self.chat("loomy/unknown"))[0], 404)
            self.assertEqual(self.request("/v1/chat/completions", self.chat(model), key=BOUND_KEY)[0], 403)
            self.assertFalse(chats)
            status, result = self.request("/v1/chat/completions", self.chat(model, reasoning_effort="none"))
            self.assertEqual((status, result.get("model")), (200, model), result)
            self.assertEqual(result["choices"][0]["message"]["content"], "pong")
            self.assertEqual([s for s, _ in chats], sessions)
            body = chats[-1][1]
            self.assertEqual((body["model"], body["stream"], body["enable_thinking"]), ("spark-x", True, False))
            usage, = self.request("/usage/recent?realm=loomy", extra_headers=panel)[1]["rows"]
            self.assertEqual((usage["account"], usage["cost_policy"]), (uid, "loomy:unpriced"))
            self.assertEqual((usage["credit"], usage["total_tokens"]), (0.125, 3))
            self.assertIsNone(usage["cost_cny"])
            status, raw = self.request("/v1/messages", self.chat(model, max_tokens=32, stream=True))
            self.assertEqual(status, 200, raw)
            self.assertIn("pong", raw)
            status, result = self.request("/v1/responses", {"model": model, "input": "ping"})
            self.assertEqual((status, result.get("model")), (200, model), result)
            for path, body in (("/v1/chat/completions", self.chat(model, stream=True)),
                               ("/v1/messages", self.chat(model, max_tokens=32)),
                               ("/v1/responses", {"model": model, "input": "ping", "stream": True})):
                self.assertEqual(self.request(path, body)[0], 200)
            recent = self.request("/usage/recent?realm=loomy&limit=10", extra_headers=panel)[1]["rows"]
            self.assertEqual([r.get("credit") for r in reversed(recent)], [0.125, 0.25, 0.375, 0, None, 0.001])
            self.assertTrue(all(r["total_tokens"] == 3 for r in recent))
            status, analytics = self.request("/usage/analytics?realm=loomy&range=today", extra_headers=panel)
            self.assertEqual(status, 200, analytics)
            for item in (analytics["summary"], analytics["models"][0], analytics["accounts"][0]):
                for period in ("window", "all_time"):
                    self.assertAlmostEqual(item[period]["credit"], 0.751)
                    self.assertEqual(item[period]["loomy_points_reports"], 5)
            series = self.request("/usage/timeseries?realm=loomy&range=today", extra_headers=panel)[1]
            self.assertAlmostEqual(sum(r["credit"] for r in series["credits"]), 0.751)
            path = "/panel/channel-balance?channel=loomy&uid=" + uid
            self.assertEqual(self.request(path)[0], 401)
            self.assertEqual(self.request(path, extra_headers=panel),
                             (200, {"remaining": 12, "balance": 12, "daily_balance": 0}))
            path = "/panel/loomy/debits?uid=" + uid
            self.assertEqual(self.request(path)[0], 401)
            self.assertEqual(self.request(path, extra_headers=panel),
                             (200, {"rows": [{"at": 1797220874, "credit": 1, "model": "spark-x2.6-low"}]}))
            config = settings.api_text_config(ACCOUNTS, "loomy")
            with patch.object(wb_api_channels._http, "open", side_effect=TimeoutError()) as send:
                with self.assertRaises(HTTPError) as error:
                    wb_api_channels.open_chat("loomy", config, self.chat(model))
                self.assertEqual(error.exception.code, 504)
                self.assertTrue(error.exception.account_uid)
                send.assert_called_once()
            with patch.object(wb_api_channels._http, "open", side_effect=OSError("offline")):
                cached, meta = wb_api_channels.model_catalog("loomy", config, force=True)
                self.assertTrue(meta["stale"])
                self.assertEqual([m["id"] for m in cached], ["spark-x"])
                changed = {"enabled": True, "accounts": [{"api_key": "different-session"}]}
                self.assertEqual(wb_api_channels.model_catalog("loomy", changed)[0], [])

    def test_loomy_points_validation_and_isolation(self):
        for invalid in (None, -1, True, "NaN", "Infinity", "n/a", {}):
            usage = {"points_consumed": invalid, "total_tokens": 42}
            self.assertIsNone(gateway._extract_usage(usage, "loomy")["credit"])
        usage = {"credit": 7, "points_consumed": "0.003"}
        self.assertEqual(gateway._extract_usage(usage, "cn")["credit"], 7)
        self.assertEqual(gateway._extract_usage(usage, "loomy")["credit"], 0.003)
        self.assertEqual(gateway._stream_usage(usage, {"total_tokens": 20})["points_consumed"], 0.003)
        self.assertEqual(gateway.sum_usage(gateway.sum_usage(None, usage), usage)["points_consumed"], 0.006)

    def test_loomy_without_optional_phone_package(self):
        self.addCleanup(settings.save, ACCOUNTS, json.loads(json.dumps(settings.load(ACCOUNTS))))
        settings.set_channel_states(ACCOUNTS, {"loomy": True})
        panel = {"X-Panel-Token": gateway.PANEL.create()}
        with patch.dict(sys.modules, {"loomy2api": None, "loomy2api.account": None}):
            status, error = self.request("/panel/loomy/sms", {"phone": "13900000000"}, extra_headers=panel)
            self.assertEqual(status, 400)
            self.assertIn("loomy2api", error["error"]["message"])
            status, result = self.request("/panel/loomy/login", {
                "mode": "desktop", "session": "session-only", "updatedAt": int(time.time() * 1000)
            }, extra_headers=panel)
            self.assertEqual(status, 200, result)
            self.assertNotIn("session-only", json.dumps(result))

    def test_loomy_panel_login_and_renewal(self):
        self.addCleanup(settings.save, ACCOUNTS, json.loads(json.dumps(settings.load(ACCOUNTS))))
        panel = {"X-Panel-Token": gateway.PANEL.create()}
        self.use(wb_loomy, "_sms", {})
        settings.set_channel_states(ACCOUNTS, {"loomy": True})
        phone = "13900000000"
        login = "/panel/loomy/login"
        sms = "/panel/loomy/sms"
        renew = "/panel/loomy/renew"
        def rows():
            return settings.api_text_config(ACCOUNTS, "loomy")["accounts"]

        with patch.object(wb_loomy, "_client") as factory:
            client = factory.return_value
            for path in (sms, login, renew):
                self.assertEqual(self.request(path, {"phone": phone})[0], 401)
            factory.assert_not_called()
            client.send_sms_code.return_value = {"data": {"msgid": "upstream-id"}}
            client.login_by_sms.return_value = {"session": "sms-session", "userid": "user-1"}
            status, result = self.request(sms, {"phone": phone}, extra_headers=panel)
            self.assertEqual(status, 200, result)
            self.assertNotIn("upstream-id", json.dumps(result))
            self.assertEqual(self.request(sms, {"phone": phone}, extra_headers=panel)[0], 400)
            client.send_sms_code.assert_called_once()
            body = {"phone": phone, "mode": "sms", "challenge": result["challenge"], "code": "012345"}
            self.assertEqual(self.request(login, dict(body, phone="13800000000"), extra_headers=panel)[0], 400)
            status, result = self.request(login, body, extra_headers=panel)
            self.assertEqual(status, 200, result)
            uid = result["uid"]
            self.assertNotIn("sms-session", json.dumps(result))
            self.assertEqual(self.request(login, body, extra_headers=panel)[0], 400)
            self.assertEqual(rows()[0]["api_key"], "sms-session")
            self.assertNotIn("loomy_renewal", rows()[0])
            self.assertEqual(client.login_by_sms.call_args.kwargs, client.send_sms_code.call_args.kwargs)
            password = "private-login-password"
            body = {"mode": "password", "phone": phone, "password": password, "auto_renew": True}
            client.login_by_password.return_value = {"session": "password-session", "userid": "user-1"}
            status, result = self.request(login, body, extra_headers=panel)
            self.assertEqual((status, result.get("uid")), (200, uid), result)
            self.assertEqual(len(rows()), 1)
            self.assertNotIn(password, json.dumps(settings.load(ACCOUNTS)))
            view = json.dumps(self.request("/settings", extra_headers=panel)[1])
            for private in (password, phone, "password-session", "loomy_renewal"):
                self.assertNotIn(private, view)
            public, = result["api_channel_accounts"]["loomy"]
            self.assertTrue(public["auto_renew"])
            self.assertGreater(public["expires_at"], time.time() + 13 * 86400)
            wb_loomy.refresh_due(ACCOUNTS)
            client.login_by_password.assert_called_once()
            client.login_by_password.return_value = {"session": "renewed-session", "userid": "user-1"}
            with patch.object(wb_loomy, "RENEW_BEFORE", 15 * 86400):
                wb_loomy.refresh_due(ACCOUNTS)
            self.assertEqual(rows()[0]["api_key"], "renewed-session")
            self.assertEqual(client.login_by_password.call_args_list[0], client.login_by_password.call_args_list[1])
            client.login_by_password.side_effect = RuntimeError(password)
            status, result = self.request(renew, {"uid": uid}, extra_headers=panel)
            self.assertEqual(status, 400)
            self.assertNotIn(password, json.dumps(result))
            self.assertEqual(rows()[0]["api_key"], "renewed-session")
            settings.set_api_text_account(ACCOUNTS, "loomy", {"uid": uid, "auto_renew": False})
            self.assertNotIn("loomy_renewal", rows()[0])
            desktop = {"mode": "desktop", "session": "desktop-session", "updatedAt": 1000}
            self.assertEqual(self.request(login, desktop, extra_headers=panel)[0], 400)
            desktop.update(updatedAt=int(time.time() * 1000), userid="user-2")
            status, result = self.request(login, desktop, extra_headers=panel)
            self.assertEqual(status, 200, result)
            self.assertNotIn("desktop-session", json.dumps(result))
            self.assertEqual(len(rows()), 2)
            self.assertEqual(rows()[1]["loomy_mode"], "desktop")
            settings.set_api_text_account(ACCOUNTS, "loomy", {"uid": result["uid"], "api_key": "manual-session"})
            self.assertNotIn("expires_at", rows()[1])

    def test_channel_switches_are_independent_of_accounts_and_legacy_default(self):
        original = json.loads(json.dumps(settings.load(ACCOUNTS)))
        self.addCleanup(settings.save, ACCOUNTS, original)
        self.use(gateway, "CURRENT_REALM", "intl")
        panel = {"X-Panel-Token": gateway.PANEL.create()}
        switches = dict.fromkeys(settings.TEXT_CHANNELS, False)
        self.assertEqual(self.request("/settings/save", {"channels": switches})[0], 401)
        self.assertEqual(self.request("/settings/save", {"channels": {"cn": "false"}}, extra_headers=panel)[0], 400)
        status, view = self.request("/settings/save", {"channels": switches}, extra_headers=panel)
        self.assertEqual(status, 200, view)
        self.assertEqual(view["channels"], switches)
        self.assertEqual(self.request("/realm")[1], {"current": "", "options": []})
        self.assertEqual(self.request("/v1/chat/completions", self.chat(CN_MODEL))[0], 503)
        self.assertEqual(self.request("/chat/completions?realm=cn", self.chat(MODEL))[0], 503)
        self.assertFalse(any(row["route_id"] in ("wb-intl", "wb-cn")
                             for row in self.request("/v1/models")[1]["data"]))
        self.assertEqual(self.request("/codearts/accounts", extra_headers=panel)[0], 200)
        with patch.object(gateway.wb_codearts, "oauth_start", return_value={"session_id": "fixture"}):
            self.assertEqual(self.request("/codearts/accounts/oauth/start", {}, extra_headers=panel)[0], 200)
        status, view = self.request("/settings/save", {"channels": {"cn": True, "minimax": True}},
                                    extra_headers=panel)
        self.assertEqual(status, 200, view)
        self.assertTrue(view["channels"]["minimax"])
        self.assertFalse(view["minimax"]["enabled"], "an enabled channel can wait for an account")
        self.assertEqual(self.request("/realm")[1], {"current": "cn", "options": ["cn"]})
        self.assertEqual(self.request("/v1/chat/completions", self.chat(CN_MODEL))[0], 200)

    def test_selected_route_failure_does_not_use_legacy_fallback(self):
        def failed_upstream(payload, *, target_realm, **kwargs):
            self.calls.append(target_realm)
            raise RuntimeError("no usable account for " + target_realm)

        self.use(gateway, "open_upstream_with_fallback", OPEN_WITH_FALLBACK)
        self.use(gateway, "open_upstream", failed_upstream)
        self.use(gateway, "realm_fallback_enabled", lambda: True)
        self.use(gateway, "realm_fallback_target", lambda *args: "cn")
        status, result = self.request("/v1/chat/completions", self.chat(INTL_MODEL))
        self.assertEqual(status, 503, result)
        self.assertEqual(self.calls, ["intl"])
        with open(gateway.USAGE_LOG, encoding="utf-8") as rows:
            row = json.loads(rows.readline())
        self.assertEqual((row["route_id"], row["realm"]), ("wb-intl", "intl"))

    def test_enable_codearts_and_bind_key_in_one_save(self):
        original = settings.load(ACCOUNTS)
        self.addCleanup(settings.save, ACCOUNTS, original)
        settings.set_channel_states(ACCOUNTS, {"codearts": False})
        path = Path(settings.settings_path(ACCOUNTS))
        before = path.read_bytes()
        panel = {"X-Panel-Token": gateway.PANEL.create()}
        draft = {"api_keys": [{"key": "codearts-fixture", "realm": "codearts"}],
                 "deleted_api_key_ids": []}
        status, _ = self.request("/settings/save", {**draft, "channels": {"cn": False}},
                                 extra_headers=panel)
        self.assertEqual(status, 400)
        self.assertEqual(path.read_bytes(), before)
        status, view = self.request("/settings/save", {**draft, "channels": {"codearts": True}},
                                    extra_headers=panel)
        self.assertEqual(status, 200, view)
        self.assertTrue(view["channels"]["codearts"])
        bound = next(key for key in settings.api_keys(ACCOUNTS) if key["key"] == "codearts-fixture")
        status, view = self.request("/settings/save", {
            "channels": {"codearts": False}, "api_keys": [{"id": bound["id"], "name": "Paused"}],
            "deleted_api_key_ids": [],
        }, extra_headers=panel)
        self.assertEqual(status, 200, view)
        self.assertFalse(view["channels"]["codearts"])
        self.assertTrue(any(key["realm"] == "codearts" and key["name"] == "Paused"
                            for key in settings.api_keys(ACCOUNTS)))


if __name__ == "__main__":
    unittest.main(verbosity=2)
