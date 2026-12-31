import hashlib
import hmac
import json
import os
import time
import types
import unittest
import uuid
from unittest.mock import patch

from fastapi import HTTPException
from fastapi.testclient import TestClient

import external_grading
from external_grading import INSTRUCTION, create_app

TOKEN = "t" * 32
KEY = "k" * 48
POLICY = "pilot-v1"
BODY = {
    "answer": "Thép có độ bền cao và dễ gia công.",
    "criteria": [{
        "id": "c1", "description": "Nêu được tính chất của thép.", "allowedUnits": [0, 250],
    }],
}
OUTPUT = {"criteria": [{"id": "c1", "earnedUnits": 250, "reason": "Đã nêu tính chất."}]}
MODELS = {"assessment-text"}


class FakeResponse:
    def __init__(self, payload):
        self.payload = payload

    def model_dump_json(self):
        return json.dumps(self.payload)


class FakeRouter:
    def __init__(self, output):
        self.output = output
        self.result = None
        self.calls = []

    def respond(self, content):
        self.result = {
            "choices": [{"finish_reason": "stop", "message": {"content": content}}],
        }

    async def acompletion(self, **kwargs):
        self.calls.append(kwargs)
        if isinstance(self.result, BaseException):
            raise self.result
        return FakeResponse(self.result)


class FakeError(Exception):
    def __init__(self, status_code):
        super().__init__("upstream detail that must never leak")
        self.status_code = status_code


class ExternalGradingTest(unittest.TestCase):
    def setUp(self):
        self.router = FakeRouter(OUTPUT)
        self.router.respond(json.dumps(OUTPUT))
        self.enterContext(patch.dict(os.environ, {
            "ASSESSMENT_EXTERNAL_GRADING_ENABLED": "true",
            "ASSESSMENT_EXTERNAL_GRADING_TOKEN": TOKEN,
            "ASSESSMENT_EXTERNAL_GRADING_SIGNING_KEY": KEY,
            "ASSESSMENT_EXTERNAL_GRADING_POLICY": POLICY,
            "ASSESSMENT_EXTERNAL_GRADING_MODEL": "assessment-text",
        }))
        self.enterContext(patch.object(
            external_grading, "litellm_router", lambda: (self.router, MODELS)
        ))
        self.enterContext(patch.object(
            external_grading, "litellm_module",
            lambda: types.SimpleNamespace(Timeout=TimeoutError),
        ))
        self.client = self.enterContext(TestClient(create_app()))

    def signed(self, body, expiry=None):
        expiry = str(expiry if expiry is not None else int(time.time()) + 30)
        nonce = str(uuid.uuid4())
        digest = hashlib.sha256(body).hexdigest()
        message = f"{POLICY}.{expiry}.{nonce}.{digest}".encode()
        return {
            "Authorization": f"Bearer {TOKEN}",
            "X-Assessment-Policy": POLICY,
            "X-Assessment-Expires": expiry,
            "X-Assessment-Nonce": nonce,
            "X-Assessment-Signature": hmac.new(KEY.encode(), message, hashlib.sha256).hexdigest(),
        }

    def test_only_minimal_text_reaches_gateway_and_replay_is_blocked(self):
        body = json.dumps(BODY).encode()
        headers = self.signed(body)
        res = self.client.post("/v1/grade-text", content=body, headers=headers)
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json(), OUTPUT)
        self.assertEqual(len(self.router.calls), 1)
        call = self.router.calls[0]
        self.assertEqual(call["model"], "assessment-text")
        self.assertEqual(call["max_tokens"], 2048)
        self.assertEqual(call["response_format"], {"type": "json_object"})
        self.assertEqual(call["messages"][0], {"role": "system", "content": INSTRUCTION})
        self.assertEqual(json.loads(call["messages"][1]["content"]), BODY)
        self.assertNotIn("X-Assessment-Nonce", json.dumps(call))
        self.assertNotIn("image_url", json.dumps(call))
        res = self.client.post("/v1/grade-text", content=body, headers=headers)
        self.assertEqual(res.status_code, 409)
        self.assertEqual(len(self.router.calls), 1)

    def test_gateway_request_is_text_only_with_no_images(self):
        body = json.dumps(BODY).encode()
        res = self.client.post("/v1/grade-text", content=body, headers=self.signed(body))
        self.assertEqual(res.status_code, 200, res.text)
        call = self.router.calls[0]
        self.assertIsInstance(call["messages"][1]["content"], str)
        self.assertEqual(json.loads(call["messages"][1]["content"]), BODY)

    def test_code_fence_is_stripped_from_gateway_content(self):
        body = json.dumps(BODY).encode()
        self.router.respond("```json\n" + json.dumps(OUTPUT) + "\n```")
        res = self.client.post("/v1/grade-text", content=body, headers=self.signed(body))
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json(), OUTPUT)

    def test_missing_or_unknown_gateway_model_is_a_preflight_error(self):
        body = json.dumps(BODY).encode()
        for patched in (
            patch.object(
                external_grading, "litellm_router",
                side_effect=HTTPException(503, "model_provider_configuration_required"),
            ),
            patch.object(
                external_grading, "litellm_router", lambda: (self.router, {"other-model"})
            ),
            patch.dict(os.environ, {"ASSESSMENT_EXTERNAL_GRADING_MODEL": "bad model"}),
        ):
            with patched:
                res = self.client.post("/v1/grade-text", content=body, headers=self.signed(body))
                self.assertEqual(res.status_code, 503)
                self.assertEqual(res.json()["detail"], "external_grading_configuration_required")
        self.assertEqual(self.router.calls, [])

    def test_malformed_or_identifiable_content_never_reaches_provider(self):
        for payload in (
            {**BODY, "images": []},
            {**BODY, "answer": "Em tên là Nguyễn Văn A."},
            {**BODY, "answer": "https://example.org"},
            {**BODY, "answer": "Đọc thêm tại example.org/bai-lam"},
            {**BODY, "answer": "Gửi vào a@example.org"},
            {**BODY, "answer": "Điện thoại 0901 234 567"},
            {**BODY, "criteria": [{**BODY["criteria"][0], "description": "Mã học sinh: 123"}]},
        ):
            with self.subTest(payload=payload):
                body = json.dumps(payload).encode()
                res = self.client.post("/v1/grade-text", content=body, headers=self.signed(body))
                self.assertEqual(res.status_code, 422)
        self.assertEqual(self.router.calls, [])

    def test_disabled_tampered_expired_and_legacy_routes_never_call_provider(self):
        body = json.dumps(BODY).encode()
        headers = self.signed(body)
        with patch.dict(os.environ, {"ASSESSMENT_EXTERNAL_GRADING_ENABLED": "false"}):
            self.assertEqual(self.client.post("/v1/grade-text", content=body, headers=headers).status_code, 503)
        for sent, signature in (
            (body + b" ", headers),
            (body, self.signed(body, int(time.time()) - 1)),
            (body, self.signed(body, int(time.time()) + 120)),
            (body, {**headers, "Authorization": "Bearer wrong"}),
        ):
            self.assertEqual(self.client.post("/v1/grade-text", content=sent, headers=signature).status_code, 401)
        self.assertEqual(self.client.post("/v1/generate", content=body, headers=headers).status_code, 404)
        self.assertEqual(self.router.calls, [])

    def test_confidence_is_passed_through_and_unknown_values_rejected(self):
        body = json.dumps(BODY).encode()
        self.router.respond(json.dumps({"criteria": [{**OUTPUT["criteria"][0], "confidence": "low"}]}))
        res = self.client.post("/v1/grade-text", content=body, headers=self.signed(body))
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()["criteria"][0]["confidence"], "low")
        self.router.respond(json.dumps({"criteria": [{**OUTPUT["criteria"][0], "confidence": "sure"}]}))
        res = self.client.post("/v1/grade-text", content=body, headers=self.signed(body))
        self.assertEqual(res.status_code, 502)

    def test_upstream_failures_are_mapped_and_sanitized(self):
        body = json.dumps(BODY).encode()
        self.router.result = FakeError(429)
        res = self.client.post("/v1/grade-text", content=body, headers=self.signed(body))
        self.assertEqual(res.status_code, 429)
        self.assertEqual(res.json()["detail"], "external_grading_provider_error")
        self.router.result = TimeoutError()
        res = self.client.post("/v1/grade-text", content=body, headers=self.signed(body))
        self.assertEqual(res.status_code, 504)
        self.assertEqual(res.json()["detail"], "external_grading_timeout")
        self.router.result = RuntimeError("private upstream error")
        res = self.client.post("/v1/grade-text", content=body, headers=self.signed(body))
        self.assertEqual(res.status_code, 502)
        self.assertEqual(res.json()["detail"], "external_grading_provider_error")
        self.assertNotIn("private upstream error", res.text)

    def test_invalid_provider_output_is_sanitized(self):
        body = json.dumps(BODY).encode()
        self.router.respond(json.dumps({
            "criteria": [{"id": "c1", "earnedUnits": 999, "reason": "Secret raw text"}],
        }))
        res = self.client.post("/v1/grade-text", content=body, headers=self.signed(body))
        self.assertEqual(res.status_code, 502)
        self.assertNotIn("Secret raw text", res.text)
        self.assertEqual(len(self.router.calls), 1)

    def test_oversized_gateway_output_is_rejected(self):
        body = json.dumps(BODY).encode()
        self.router.respond(json.dumps({
            "criteria": [{"id": "c1", "earnedUnits": 250, "reason": "ok"}],
            "padding": "x" * (64 * 1024 + 1),
        }))
        res = self.client.post("/v1/grade-text", content=body, headers=self.signed(body))
        self.assertEqual(res.status_code, 502)
        self.assertEqual(res.json()["detail"], "external_grading_response_limit")
