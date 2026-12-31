import json
import os
import tempfile
import types
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

import app as inference
from app import create_app
from test_exam_import import fixture


TOKEN = "x" * 32
HEADERS = {"Authorization": f"Bearer {TOKEN}"}
PAYLOAD = {
    "provider": "google",
    "dialect": "google_generate_content",
    "model": "gemini-2.5-flash",
    "credentialRef": "ASSESSMENT_GOOGLE_API_KEY",
    "reasoningPolicy": "disabled",
    "maxOutputTokens": 4096,
    "instruction": "Read marks",
    "inputJson": '{"pageNumber":1}',
    "images": [{"mime": "image/jpeg", "data": "eA=="}],
}
LOCAL_PAYLOAD = {
    "instruction": "Read locally",
    "inputJson": "{}",
    "images": PAYLOAD["images"],
    "maxOutputTokens": 512,
}
DEFAULT_RESULT = {
    "choices": [{"finish_reason": "stop", "message": {"content": '{"ok": true}'}}],
    "usage": {"prompt_tokens": 3, "completion_tokens": 2},
}
MODELS = {"assessment-vision", "gemini-2.5-flash", "assessment-text", "assessment-chat"}
CHAT_PAYLOAD = {
    "instruction": "Bạn là trợ lý chấm bài.",
    "inputJson": '{"question":"Vì sao câu 1 được 0,25 điểm?"}',
    "maxOutputTokens": 512,
}
CHAT_ANSWER = "Câu 1 được 0,25 điểm vì học sinh chọn đúng đáp án A."


class FakeResponse:
    def __init__(self, payload):
        self.payload = payload

    def model_dump_json(self):
        return json.dumps(self.payload)


class FakeRouter:
    def __init__(self, result=DEFAULT_RESULT):
        self.result = result
        self.calls = []

    async def acompletion(self, **kwargs):
        self.calls.append(kwargs)
        if isinstance(self.result, BaseException):
            raise self.result
        return FakeResponse(self.result)


class FakeError(Exception):
    def __init__(self, status_code):
        super().__init__("upstream detail that must never leak")
        self.status_code = status_code


class AssessmentInferenceTest(unittest.TestCase):
    def setUp(self):
        self.router = FakeRouter()
        self.enterContext(patch.dict(os.environ, {
            "ASSESSMENT_INFERENCE_TOKEN": TOKEN,
            "ASSESSMENT_INFERENCE_MODE": "synthetic",
            "ASSESSMENT_LITELLM_MODEL": "assessment-vision",
        }))
        self.enterContext(patch.object(
            inference, "litellm_router", lambda: (self.router, MODELS)
        ))
        self.enterContext(patch.object(
            inference, "litellm_module", lambda: types.SimpleNamespace(Timeout=TimeoutError)
        ))
        self.client = self.enterContext(TestClient(create_app()))

    def test_requires_internal_token(self):
        response = self.client.post("/v1/generate", json=PAYLOAD)
        self.assertEqual(response.status_code, 401)
        self.assertEqual(self.router.calls, [])

    def test_private_mode_blocks_public_route_and_local_route_uses_litellm(self):
        with patch.dict(os.environ, {"ASSESSMENT_INFERENCE_MODE": "local"}):
            self.assertEqual(
                self.client.post("/v1/generate", headers=HEADERS, json=PAYLOAD).status_code,
                403,
            )
            self.assertEqual(self.router.calls, [])
            response = self.client.post("/v1/generate-local", headers=HEADERS, json=LOCAL_PAYLOAD)
            self.assertEqual(response.status_code, 200)
            call = self.router.calls[0]
            self.assertEqual(call["model"], "assessment-vision")
            self.assertEqual(call["max_tokens"], 512)
            self.assertEqual(call["response_format"], {"type": "json_object"})
            self.assertEqual(
                call["messages"][0], {"role": "system", "content": "Read locally"}
            )
            self.assertEqual(
                call["messages"][1]["content"][1]["image_url"]["url"],
                "data:image/jpeg;base64,eA==",
            )
            self.assertEqual(
                response.json()["choices"][0]["message"]["content"], '{"ok": true}'
            )

    def test_generate_forwards_routing_model_to_litellm(self):
        response = self.client.post("/v1/generate", headers=HEADERS, json=PAYLOAD)
        self.assertEqual(response.status_code, 200)
        call = self.router.calls[0]
        self.assertEqual(call["model"], "gemini-2.5-flash")
        self.assertEqual(call["messages"][1]["content"], [
            {"type": "text", "text": '{"pageNumber":1}'},
            {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,eA=="}},
        ])
        self.assertEqual(response.json()["choices"][0]["message"]["content"], '{"ok": true}')

    def test_old_provider_switch_env_is_ignored(self):
        with patch.dict(os.environ, {
            "ASSESSMENT_MODEL_PROVIDER": "google",
            "ASSESSMENT_GOOGLE_MODEL": "gemini-2.5-flash",
            "ASSESSMENT_GOOGLE_API_KEY": "google-secret",
        }):
            response = self.client.post("/v1/generate-local", headers=HEADERS, json=LOCAL_PAYLOAD)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.router.calls[0]["model"], "assessment-vision")
        self.assertNotIn("google-secret", json.dumps(self.router.calls[0]))

    def test_imports_word_without_provider_calls(self):
        payload = {"data": fixture(), "examCode": "102", "maxScoreUnits": 2250}
        self.assertEqual(self.client.post("/v1/import-exam", json=payload).status_code, 401)
        result = self.client.post("/v1/import-exam", headers=HEADERS, json=payload)
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json()["document"]["questions"][0]["answerKey"], "A")
        self.assertEqual(self.router.calls, [])

    def test_readiness_uses_configured_model_alias(self):
        payload = {"credentials": [
            {"provider": "google", "credentialRef": "ASSESSMENT_GOOGLE_API_KEY"},
        ]}
        self.assertEqual(
            self.client.post("/v1/readiness", headers=HEADERS, json=payload).status_code, 204
        )
        with patch.dict(os.environ, {"ASSESSMENT_LITELLM_MODEL": "bad model"}):
            response = self.client.post("/v1/readiness", headers=HEADERS, json=payload)
            self.assertEqual(response.status_code, 503)
            self.assertEqual(response.json()["detail"], "model_provider_configuration_required")
        with patch.dict(os.environ, {"ASSESSMENT_LITELLM_MODEL": "assessment-missing"}):
            self.assertEqual(self.client.get("/v1/local-readiness", headers=HEADERS).status_code, 503)
        self.assertEqual(self.router.calls, [])

    def test_unknown_model_is_rejected_before_any_call(self):
        response = self.client.post(
            "/v1/generate", headers=HEADERS, json={**PAYLOAD, "model": "unknown-model"}
        )
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["detail"], "model_provider_configuration_required")
        self.assertEqual(self.router.calls, [])

    def test_generate_local_text_only_sends_plain_content(self):
        response = self.client.post("/v1/generate-local", headers=HEADERS, json={
            "instruction": "Read", "inputJson": "{}", "images": [], "maxOutputTokens": 512,
        })
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.router.calls[0]["messages"][1]["content"], "{}")

    def test_code_fence_is_stripped_from_gateway_content(self):
        self.router.result = {
            "choices": [{
                "finish_reason": "stop",
                "message": {"content": '```json\n{"ok": true}\n```'},
            }],
        }
        response = self.client.post("/v1/generate-local", headers=HEADERS, json={
            "instruction": "Read", "inputJson": "{}", "images": [], "maxOutputTokens": 512,
        })
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json()["choices"][0]["message"]["content"], '{"ok": true}'
        )

    def test_rejects_caller_urls_and_mismatched_provider(self):
        for payload in (
            {**PAYLOAD, "url": "https://external.example"},
            {**PAYLOAD, "provider": "deepseek"},
            {**PAYLOAD, "dialect": "openai_chat_completions"},
        ):
            response = self.client.post("/v1/generate", headers=HEADERS, json=payload)
            self.assertEqual(response.status_code, 422)
            if "url" not in payload:
                self.assertEqual(response.json()["detail"], "provider_dialect_invalid")
        self.assertEqual(self.router.calls, [])

    def test_returns_only_sanitized_errors(self):
        self.router.result = FakeError(429)
        result = self.client.post("/v1/generate", headers=HEADERS, json=PAYLOAD)
        self.assertEqual(result.status_code, 429)
        self.assertEqual(result.json(), {"detail": "provider_http_429"})
        self.router.result = FakeError(500)
        result = self.client.post("/v1/generate", headers=HEADERS, json=PAYLOAD)
        self.assertEqual(result.status_code, 500)
        self.assertEqual(result.json(), {"detail": "provider_http_500"})
        self.router.result = TimeoutError()
        result = self.client.post("/v1/generate", headers=HEADERS, json=PAYLOAD)
        self.assertEqual(result.status_code, 504)
        self.assertEqual(result.json(), {"detail": "provider_timeout"})
        self.router.result = RuntimeError("private upstream error")
        result = self.client.post("/v1/generate", headers=HEADERS, json=PAYLOAD)
        self.assertEqual(result.status_code, 502)
        self.assertEqual(result.json(), {"detail": "provider_unavailable"})
        self.assertNotIn("private upstream error", result.text)
        self.router.result = {
            "choices": [{"finish_reason": "stop", "message": {"content": "x" * (2 * 1024 * 1024 + 1)}}],
        }
        result = self.client.post("/v1/generate", headers=HEADERS, json=PAYLOAD)
        self.assertEqual(result.json(), {"detail": "provider_response_limit"})

    def test_rejects_large_requests_before_contacting_provider(self):
        response = self.client.post(
            "/v1/generate", headers=HEADERS, content=b"x" * (24 * 1024 * 1024 + 1)
        )
        self.assertEqual(response.status_code, 413)
        self.assertEqual(self.router.calls, [])

    def test_chat_requires_token_and_returns_plain_answer(self):
        self.assertEqual(self.client.post("/v1/chat", json=CHAT_PAYLOAD).status_code, 401)
        self.assertEqual(self.router.calls, [])
        self.router.result = {
            "choices": [{"finish_reason": "stop", "message": {"content": CHAT_ANSWER}}],
        }
        response = self.client.post("/v1/chat", headers=HEADERS, json=CHAT_PAYLOAD)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"answer": CHAT_ANSWER})
        call = self.router.calls[0]
        self.assertEqual(call["model"], "assessment-chat")
        self.assertNotIn("response_format", call)
        self.assertEqual(call["max_tokens"], 512)
        self.assertEqual(
            call["messages"],
            [
                {"role": "system", "content": CHAT_PAYLOAD["instruction"]},
                {"role": "user", "content": CHAT_PAYLOAD["inputJson"]},
            ],
        )

    def test_chat_model_alias_comes_from_env_and_must_exist(self):
        self.router.result = {
            "choices": [{"finish_reason": "stop", "message": {"content": "Được."}}],
        }
        with patch.dict(os.environ, {"ASSESSMENT_LITELLM_CHAT_MODEL": "assessment-text"}):
            response = self.client.post("/v1/chat", headers=HEADERS, json=CHAT_PAYLOAD)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.router.calls[-1]["model"], "assessment-text")
        with patch.dict(os.environ, {"ASSESSMENT_LITELLM_CHAT_MODEL": "missing-alias"}):
            response = self.client.post("/v1/chat", headers=HEADERS, json=CHAT_PAYLOAD)
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["detail"], "model_provider_configuration_required")
        with patch.dict(os.environ, {"ASSESSMENT_LITELLM_CHAT_MODEL": "bad model!"}):
            response = self.client.post("/v1/chat", headers=HEADERS, json=CHAT_PAYLOAD)
        self.assertEqual(response.status_code, 503)
        self.assertEqual(len(self.router.calls), 1)

    def test_chat_strips_code_fence_and_rejects_bad_outputs(self):
        self.router.result = {
            "choices": [{"finish_reason": "stop", "message": {"content": "```\nĐã trả lời.\n```"}}],
        }
        response = self.client.post("/v1/chat", headers=HEADERS, json=CHAT_PAYLOAD)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"answer": "Đã trả lời."})
        for result, detail in (
            ({"choices": [{"finish_reason": "length", "message": {"content": "x"}}]}, "provider_output_incomplete"),
            ({"choices": [{"finish_reason": "stop", "message": {"content": "  "}}]}, "provider_output_invalid"),
            ({"choices": [{"finish_reason": "stop", "message": {"refusal": "no"}}]}, "provider_output_incomplete"),
            ({"choices": [{"finish_reason": "stop", "message": {"content": "x" * 8001}}]}, "provider_output_invalid"),
        ):
            self.router.result = result
            response = self.client.post("/v1/chat", headers=HEADERS, json=CHAT_PAYLOAD)
            self.assertEqual(response.status_code, 502)
            self.assertEqual(response.json()["detail"], detail)

    def test_chat_maps_upstream_errors_without_leaking_details(self):
        for result, status, detail in (
            (FakeError(429), 429, "provider_http_429"),
            (TimeoutError(), 504, "provider_timeout"),
            (RuntimeError("secret upstream body"), 502, "provider_unavailable"),
        ):
            self.router.result = result
            response = self.client.post("/v1/chat", headers=HEADERS, json=CHAT_PAYLOAD)
            self.assertEqual(response.status_code, status)
            self.assertEqual(response.json()["detail"], detail)
            self.assertNotIn("secret upstream", response.text)

    def test_chat_timeout_is_shorter_than_grading_calls(self):
        # A hung chat upstream must fail before the backend's 60 s client
        # timeout and release its inference slot; grading keeps 90 s.
        seen = []
        real_timeout = inference.asyncio.timeout

        def record(seconds):
            seen.append(seconds)
            return real_timeout(seconds)

        self.assertLess(inference.CHAT_TIMEOUT_SECONDS, 60)
        with patch.object(inference.asyncio, "timeout", record):
            self.router.result = {
                "choices": [{"finish_reason": "stop", "message": {"content": "Được."}}],
            }
            response = self.client.post("/v1/chat", headers=HEADERS, json=CHAT_PAYLOAD)
            self.assertEqual(response.status_code, 200)
            self.router.result = {
                "choices": [{"finish_reason": "stop", "message": {"content": '{"ok": true}'}}],
            }
            response = self.client.post(
                "/v1/generate-local", headers=HEADERS, json=LOCAL_PAYLOAD
            )
            self.assertEqual(response.status_code, 200)
        bounds = (
            inference.CHAT_TIMEOUT_SECONDS,
            inference.ROUTER_TIMEOUT_SECONDS,
        )
        self.assertEqual([s for s in seen if s in bounds], list(bounds))

    def test_chat_validates_payload_bounds(self):
        for payload in (
            {**CHAT_PAYLOAD, "question": "extra-field"},
            {**CHAT_PAYLOAD, "instruction": ""},
            {**CHAT_PAYLOAD, "instruction": "x" * 16385},
            {**CHAT_PAYLOAD, "inputJson": "x" * 65537},
            {**CHAT_PAYLOAD, "maxOutputTokens": 2049},
            {**CHAT_PAYLOAD, "maxOutputTokens": 63},
        ):
            response = self.client.post("/v1/chat", headers=HEADERS, json=payload)
            self.assertEqual(response.status_code, 422)
        self.assertEqual(self.router.calls, [])


CONFIG = """\
model_list:
  - model_name: assessment-vision
    litellm_params:
      model: anthropic/deepseek-v4.1-flash
      api_base: os.environ/TEST_UPSTREAM_URL
      api_key: os.environ/TEST_UPSTREAM_KEY
  - model_name: assessment-text
    litellm_params:
      model: anthropic/deepseek-v4.1-flash
      api_base: os.environ/TEST_UPSTREAM_URL
      api_key: os.environ/TEST_UPSTREAM_KEY
litellm_settings:
  drop_params: true
  num_retries: 1
  request_timeout: 85
"""


class LitellmConfigTest(unittest.TestCase):
    """Real config parsing + Router construction; never calls the network."""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = os.path.join(self.directory.name, "litellm.yaml")
        self.enterContext(patch.dict(os.environ, {
            "ASSESSMENT_INFERENCE_TOKEN": TOKEN,
            "ASSESSMENT_INFERENCE_MODE": "synthetic",
            "ASSESSMENT_LITELLM_CONFIG_PATH": self.path,
            "ASSESSMENT_LITELLM_MODEL": "assessment-vision",
            "LITELLM_LOCAL_MODEL_COST_MAP": "True",
            "TEST_UPSTREAM_KEY": "upstream-key",
            "TEST_UPSTREAM_URL": "http://upstream.invalid",
        }))
        self.client = self.enterContext(TestClient(create_app()))

    def write(self, text):
        with open(self.path, "w", encoding="utf-8") as handle:
            handle.write(text)

    def test_missing_config_fails_closed(self):
        self.assertEqual(self.client.get("/v1/local-readiness", headers=HEADERS).status_code, 503)
        response = self.client.post("/v1/generate-local", headers=HEADERS, json=LOCAL_PAYLOAD)
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["detail"], "model_provider_configuration_required")

    def test_config_resolves_env_refs_and_builds_router(self):
        self.write(CONFIG)
        self.assertEqual(self.client.get("/v1/local-readiness", headers=HEADERS).status_code, 204)
        router, names = inference.litellm_router()
        self.assertEqual(names, {"assessment-vision", "assessment-text"})
        self.assertIsNotNone(router)
        payload = {"credentials": [
            {"provider": "google", "credentialRef": "ASSESSMENT_GOOGLE_API_KEY"},
        ]}
        self.assertEqual(
            self.client.post("/v1/readiness", headers=HEADERS, json=payload).status_code, 204
        )

    def test_missing_upstream_env_fails_closed(self):
        self.write(CONFIG)
        with patch.dict(os.environ, {"TEST_UPSTREAM_KEY": ""}):
            self.assertEqual(self.client.get("/v1/local-readiness", headers=HEADERS).status_code, 503)
        with patch.dict(os.environ, {"TEST_UPSTREAM_URL": ""}):
            self.assertEqual(self.client.get("/v1/local-readiness", headers=HEADERS).status_code, 503)

    def test_invalid_yaml_or_model_list_fails_closed(self):
        self.write("model_list: [")
        self.assertEqual(self.client.get("/v1/local-readiness", headers=HEADERS).status_code, 503)
        self.write("model_list: []\n")
        self.assertEqual(self.client.get("/v1/local-readiness", headers=HEADERS).status_code, 503)
        self.write("model_list:\n  - model_name: bad model\n    litellm_params:\n      model: x\n")
        self.assertEqual(self.client.get("/v1/local-readiness", headers=HEADERS).status_code, 503)

    def test_settings_propagate_turn_off_message_logging(self):
        self.write(CONFIG + "  turn_off_message_logging: true\n")
        self.assertEqual(self.client.get("/v1/local-readiness", headers=HEADERS).status_code, 204)
        self.assertTrue(inference.litellm_module().turn_off_message_logging)
        self.write(CONFIG)
        self.assertEqual(self.client.get("/v1/local-readiness", headers=HEADERS).status_code, 204)
        self.assertFalse(inference.litellm_module().turn_off_message_logging)


EXAMPLE_CONFIG = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "assessment-config",
    "litellm.example.yaml",
)


@unittest.skipUnless(os.path.exists(EXAMPLE_CONFIG), "example config not in build context")
class ExampleConfigTest(unittest.TestCase):
    """The example config must disable reasoning for DeepSeek-backed aliases.

    deepseek-v4.1-flash spends the whole max_tokens budget on thinking blocks
    by default (finish_reason=length, empty content), which breaks page reading
    and JSON grading. LiteLLM honours litellm_params.extra_body for the
    Anthropic-compatible upstream (verified against opencode-api), so the
    config is the single place that carries ``thinking: disabled``.
    """

    def test_example_config_disables_deepseek_thinking(self):
        import yaml

        config = yaml.safe_load(open(EXAMPLE_CONFIG, encoding="utf-8"))
        models = {entry["model_name"]: entry for entry in config["model_list"]}
        for alias in ("assessment-vision", "assessment-text", "assessment-chat"):
            self.assertIn(alias, models)
            self.assertEqual(
                models[alias]["litellm_params"].get("extra_body"),
                {"thinking": {"type": "disabled"}},
                alias,
            )
