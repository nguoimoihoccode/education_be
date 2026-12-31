"""Internal, stateless AI inference for the assessment worker.

Every model call goes through LiteLLM (in-process ``Router``) configured by
``assessment-config/litellm.yaml``: model aliases, provider dialects, API keys
and fallbacks live in that config and its env file, not in this service. The
worker only ever sees the OpenAI chat shape it already parses.

LiteLLM is imported lazily inside the generation path: ``/healthz``,
``/v1/import-exam`` and process boot do not pay its ~230 MB import.
"""

import asyncio
import hashlib
import json
import os
import re
from contextlib import asynccontextmanager
from hmac import compare_digest
from typing import Annotated, Literal

from exam_import import DOCX_LIMIT, ExamImportError, parse_exam

from fastapi import FastAPI, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError

REQUEST_LIMIT = 24 * 1024 * 1024
RESPONSE_LIMIT = 2 * 1024 * 1024
DEFAULT_CONFIG_PATH = "/app/assessment-config/litellm.yaml"
# Hard ceiling for one LiteLLM Router call. The grading routes keep the
# original 90 s bound; the interactive "Hỏi AI" chat uses a shorter one
# (CHAT_TIMEOUT_SECONDS) so a hung upstream fails before the backend's own
# 60 s client timeout and releases its inference slot sooner.
ROUTER_TIMEOUT_SECONDS = 90
FENCE = re.compile(r"^```(?:json)?\s*|\s*```$")
Provider = Literal["google", "deepseek"]
CredentialRef = Annotated[str, Field(pattern=r"^[A-Z][A-Z0-9_]*$")]
MODEL_ALIAS = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$")

_litellm_module = None


def litellm_module():
    """Import LiteLLM lazily: only model calls pay its import cost."""
    global _litellm_module
    if _litellm_module is None:
        import litellm as module

        module.suppress_debug_info = True
        _litellm_module = module
    return _litellm_module


class InternalPayload(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Image(InternalPayload):
    mime: Literal["image/jpeg", "image/png", "image/webp"]
    data: Annotated[str, Field(min_length=1, max_length=REQUEST_LIMIT)]


class Credential(InternalPayload):
    provider: Provider
    credentialRef: CredentialRef


class Generate(Credential):
    dialect: Literal["google_generate_content", "openai_chat_completions"]
    model: Annotated[str, Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9._-]*$", max_length=100)]
    reasoningPolicy: Literal["disabled", "low", "provider_default"]
    maxOutputTokens: Annotated[int, Field(ge=256, le=8192)]
    instruction: Annotated[str, Field(max_length=262144)]
    inputJson: Annotated[str, Field(max_length=262144)]
    images: Annotated[list[Image], Field(max_length=2)]


class LocalGenerate(InternalPayload):
    maxOutputTokens: Annotated[int, Field(ge=256, le=8192)]
    instruction: Annotated[str, Field(max_length=262144)]
    inputJson: Annotated[str, Field(max_length=262144)]
    images: Annotated[list[Image], Field(max_length=2)]


class ChatRequest(InternalPayload):
    """Text-only grading-assistant turn (no images, plain-text answer)."""

    maxOutputTokens: Annotated[int, Field(ge=64, le=2048)]
    instruction: Annotated[str, Field(min_length=1, max_length=16384)]
    inputJson: Annotated[str, Field(min_length=1, max_length=65536)]


class Readiness(InternalPayload):
    # Kept for wire compatibility with older readiness probes; provider
    # credentials live in the LiteLLM config env now, not in this service.
    credentials: Annotated[list[Credential], Field(min_length=1, max_length=64)]


class ImportExam(InternalPayload):
    data: Annotated[str, Field(min_length=1, max_length=4 * ((DOCX_LIMIT + 2) // 3))]
    examCode: Annotated[str, Field(min_length=1, max_length=50)]
    maxScoreUnits: Annotated[int, Field(ge=1, le=1000000)]


def _resolve_env(value):
    """Substitute LiteLLM's ``os.environ/NAME`` references before Router sees them."""
    if isinstance(value, dict):
        return {key: _resolve_env(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_resolve_env(item) for item in value]
    if isinstance(value, str) and value.startswith("os.environ/"):
        return os.environ.get(value.split("/", 1)[1], "")
    return value


def _config_path() -> str:
    return (
        os.environ.get("ASSESSMENT_LITELLM_CONFIG_PATH") or DEFAULT_CONFIG_PATH
    ).strip()


def _load_config():
    import yaml

    try:
        with open(_config_path(), "rb") as handle:
            raw = handle.read(512 * 1024)
        config = _resolve_env(yaml.safe_load(raw))
    except (OSError, yaml.YAMLError):
        raise HTTPException(503, "model_provider_configuration_required") from None
    models = config.get("model_list") if isinstance(config, dict) else None
    if not isinstance(models, list) or not models:
        raise HTTPException(503, "model_provider_configuration_required")
    names: set[str] = set()
    for entry in models:
        if not isinstance(entry, dict):
            raise HTTPException(503, "model_provider_configuration_required")
        name = entry.get("model_name")
        params = entry.get("litellm_params")
        if (
            not isinstance(name, str)
            or not MODEL_ALIAS.fullmatch(name)
            or not isinstance(params, dict)
            or not isinstance(params.get("model"), str)
            or not params["model"]
            or ("api_key" in params and not params.get("api_key"))
            or ("api_base" in params and not params.get("api_base"))
        ):
            raise HTTPException(503, "model_provider_configuration_required")
        names.add(name)
    return config, names


_router_state: dict[str, object] = {"digest": None, "router": None}


def litellm_router():
    """Return ``(Router, model_names)`` built from the mounted LiteLLM config.

    The config is re-read on every call so a rotated upstream key or an edited
    alias takes effect without a restart; the Router is only rebuilt when the
    resolved config changes.
    """
    config, names = _load_config()
    settings = config.get("litellm_settings") or {}
    router_settings = config.get("router_settings") or {}
    digest = hashlib.sha256(
        json.dumps(config, sort_keys=True, default=str).encode()
    ).hexdigest()
    if _router_state["digest"] != digest or _router_state["router"] is None:
        module = litellm_module()
        from litellm import Router

        callbacks = settings.get("success_callback") or []
        if isinstance(callbacks, list) and callbacks:
            module.success_callback = callbacks
        module.drop_params = bool(settings.get("drop_params", False))
        # Metadata-only tracing (e.g. Langfuse) must not ship prompts/images.
        module.turn_off_message_logging = bool(
            settings.get("turn_off_message_logging", False)
        )
        router = Router(
            model_list=config["model_list"],
            num_retries=int(settings.get("num_retries", 1) or 0),
            timeout=float(settings.get("request_timeout", 85) or 85),
            fallbacks=router_settings.get("fallbacks") or None,
            set_verbose=False,
        )
        _router_state.update(digest=digest, router=router)
    return _router_state["router"], names


def litellm_model(
    model_env: str = "ASSESSMENT_LITELLM_MODEL",
    default: str = "assessment-vision",
) -> str:
    model = (os.environ.get(model_env) or "").strip()
    if not model and model_env == "ASSESSMENT_LITELLM_MODEL":
        model = (os.environ.get("ASSESSMENT_LITELLM_TEXT_MODEL") or "").strip()
    model = model or default
    if not MODEL_ALIAS.fullmatch(model):
        raise HTTPException(503, "model_provider_configuration_required")
    return model


def chat_messages(
    instruction: str, input_json: str, images: list[Image]
) -> list[dict]:
    content: object = input_json
    if images:
        content = [{"type": "text", "text": input_json}]
        content.extend(
            {
                "type": "image_url",
                "image_url": {"url": f"data:{image.mime};base64,{image.data}"},
            }
            for image in images
        )
    return [
        {"role": "system", "content": instruction},
        {"role": "user", "content": content},
    ]


def assert_provider_dialect(provider: str, dialect: str) -> None:
    """Routing snapshots still name a provider/dialect pair; keep rejecting
    mismatches so a bad snapshot fails before any model call."""
    if (provider == "google" and dialect == "google_generate_content") or (
        provider == "deepseek" and dialect == "openai_chat_completions"
    ):
        return
    raise HTTPException(422, "provider_dialect_invalid")


async def read_payload(request: Request, model: type[BaseModel], limit: int):
    length = request.headers.get("content-length")
    if length is not None and (not length.isdecimal() or int(length) > limit):
        raise HTTPException(413, "inference_request_limit")
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > limit:
            raise HTTPException(413, "inference_request_limit")
        body.extend(chunk)
    try:
        return model.model_validate_json(body)
    except ValidationError:
        raise HTTPException(422, "inference_request_invalid") from None


async def _router_completion(
    request: Request,
    model: str,
    max_tokens: int,
    messages: list[dict],
    response_format: dict | None,
    timeout_s: float = ROUTER_TIMEOUT_SECONDS,
):
    """One LiteLLM Router call with the shared slot limit and error mapping."""
    module = litellm_module()
    router, names = litellm_router()
    if model not in names:
        raise HTTPException(503, "model_provider_configuration_required")
    slots = request.app.state.slots
    if slots.locked():
        raise HTTPException(503, "inference_busy")
    kwargs: dict = {
        "model": model,
        "messages": messages,
        "max_tokens": max_tokens,
    }
    if response_format is not None:
        kwargs["response_format"] = response_format
    async with slots:
        try:
            async with asyncio.timeout(timeout_s):
                response = await router.acompletion(**kwargs)
        except (TimeoutError, module.Timeout):
            raise HTTPException(504, "provider_timeout") from None
        except Exception as error:  # noqa: BLE001 - sanitize every upstream failure
            status = getattr(error, "status_code", None)
            if isinstance(status, int) and 400 <= status <= 599:
                raise HTTPException(status, f"provider_http_{status}") from None
            raise HTTPException(502, "provider_unavailable") from None
    try:
        return json.loads(response.model_dump_json())
    except (AttributeError, TypeError, ValueError):
        raise HTTPException(502, "provider_output_invalid") from None


async def gateway_completion(
    request: Request,
    model: str,
    max_tokens: int,
    instruction: str,
    input_json: str,
    images: list[Image],
):
    data = await _router_completion(
        request,
        model,
        max_tokens,
        chat_messages(instruction, input_json, images),
        {"type": "json_object"},
    )
    # Some upstreams ignore response_format and wrap JSON in a code fence.
    for choice in data.get("choices") or []:
        message = choice.get("message") if isinstance(choice, dict) else None
        content = message.get("content") if isinstance(message, dict) else None
        if isinstance(content, str) and content.lstrip().startswith("```"):
            message["content"] = FENCE.sub("", content.strip())
    payload = json.dumps(data, ensure_ascii=False)
    if len(payload.encode()) > RESPONSE_LIMIT:
        raise HTTPException(502, "provider_response_limit")
    return Response(payload, media_type="application/json")


CHAT_MODEL_ENV = "ASSESSMENT_LITELLM_CHAT_MODEL"
CHAT_ANSWER_LIMIT = 8000
# Below the backend's 60 s AI-chat client timeout (AI_CHAT_TIMEOUT_MS).
CHAT_TIMEOUT_SECONDS = 50


def chat_model() -> str:
    """Model alias for the text-only grading assistant (default assessment-chat)."""
    model = (os.environ.get(CHAT_MODEL_ENV) or "assessment-chat").strip()
    if not MODEL_ALIAS.fullmatch(model):
        raise HTTPException(503, "model_provider_configuration_required")
    return model


async def gateway_chat(
    request: Request,
    model: str,
    max_tokens: int,
    instruction: str,
    input_json: str,
):
    """Plain-text assistant turn: no images, no JSON mode, bounded answer."""
    data = await _router_completion(
        request,
        model,
        max_tokens,
        chat_messages(instruction, input_json, []),
        None,
        timeout_s=CHAT_TIMEOUT_SECONDS,
    )
    choices = data.get("choices") or []
    choice = choices[0] if choices else None
    message = (choice or {}).get("message") or {}
    if (
        not choice
        or choice.get("finish_reason") != "stop"
        or message.get("refusal")
    ):
        raise HTTPException(502, "provider_output_incomplete")
    text = message.get("content")
    if not isinstance(text, str):
        raise HTTPException(502, "provider_output_invalid")
    text = text.strip()
    if text.startswith("```"):
        text = FENCE.sub("", text).strip()
    if not text or len(text) > CHAT_ANSWER_LIMIT:
        raise HTTPException(502, "provider_output_invalid")
    return Response(
        json.dumps({"answer": text}, ensure_ascii=False),
        media_type="application/json",
    )


def create_app() -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        token = os.environ.get("ASSESSMENT_INFERENCE_TOKEN", "")
        if len(token) < 32 or not token.isascii() or not token.isalnum():
            raise RuntimeError("assessment_inference_token_invalid")
        app.state.authorization = f"Bearer {token}".encode()
        app.state.slots = asyncio.Semaphore(2)
        yield

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

    def authorize(request: Request):
        supplied = request.headers.get("authorization", "").encode()
        if not compare_digest(supplied, request.app.state.authorization):
            raise HTTPException(401, "inference_unauthorized")

    @app.get("/healthz", status_code=204)
    async def health():
        return Response(status_code=204)

    @app.post("/v1/readiness", status_code=204)
    async def readiness(request: Request):
        authorize(request)
        if os.environ.get("ASSESSMENT_INFERENCE_MODE") != "synthetic":
            raise HTTPException(403, "public_inference_disabled")
        await read_payload(request, Readiness, 8192)
        _, names = litellm_router()
        if litellm_model() not in names:
            raise HTTPException(503, "model_provider_configuration_required")
        return Response(status_code=204)

    @app.post("/v1/import-exam")
    async def import_exam(request: Request):
        authorize(request)
        payload = await read_payload(request, ImportExam, 4 * ((DOCX_LIMIT + 2) // 3) + 1024)
        slots = request.app.state.slots
        if slots.locked():
            raise HTTPException(503, "inference_busy")
        async with slots:
            try:
                return await asyncio.to_thread(
                    parse_exam, payload.data, payload.examCode, payload.maxScoreUnits
                )
            except ExamImportError as error:
                raise HTTPException(422, str(error)) from None

    @app.post("/v1/generate")
    async def generate(request: Request):
        authorize(request)
        if os.environ.get("ASSESSMENT_INFERENCE_MODE") != "synthetic":
            raise HTTPException(403, "public_inference_disabled")
        payload = await read_payload(request, Generate, REQUEST_LIMIT)
        assert_provider_dialect(payload.provider, payload.dialect)
        return await gateway_completion(
            request,
            payload.model,
            payload.maxOutputTokens,
            payload.instruction,
            payload.inputJson,
            payload.images,
        )

    @app.get("/v1/local-readiness", status_code=204)
    async def local_readiness(request: Request):
        authorize(request)
        _, names = litellm_router()
        if litellm_model() not in names:
            raise HTTPException(503, "model_provider_configuration_required")
        return Response(status_code=204)

    @app.post("/v1/generate-local")
    async def generate_local(request: Request):
        authorize(request)
        payload = await read_payload(request, LocalGenerate, REQUEST_LIMIT)
        return await gateway_completion(
            request,
            litellm_model(),
            payload.maxOutputTokens,
            payload.instruction,
            payload.inputJson,
            payload.images,
        )

    @app.post("/v1/chat")
    async def chat(request: Request):
        authorize(request)
        payload = await read_payload(request, ChatRequest, 96 * 1024)
        return await gateway_chat(
            request,
            chat_model(),
            payload.maxOutputTokens,
            payload.instruction,
            payload.inputJson,
        )

    return app


app = create_app()
