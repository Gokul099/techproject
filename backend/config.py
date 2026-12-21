from __future__ import annotations

import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from google import genai
from groq import AsyncGroq

PROJECT_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(PROJECT_ROOT / ".env")


@dataclass(frozen=True)
class AppConfig:
    port: int
    chat_model: str
    chat_fallback_models: tuple[str, ...]
    groq_model: str
    groq_fallback_models: tuple[str, ...]
    live_model: str
    live_fallback_models: tuple[str, ...]
    embed_model: str
    max_upload_mb: int
    max_upload_bytes: int
    data_dir: Path


def _sanitize_model_name(raw: str | None, fallback: str) -> str:
    value = (raw or "").strip().strip("\"'")
    if not value or re.match(r"^(AQ\.|AIza|sk-|ghp_|__)", value, re.IGNORECASE):
        return fallback
    if not re.fullmatch(r"[a-z0-9._-]+", value, re.IGNORECASE):
        return fallback
    return value


def _positive_number(raw: str | None, fallback: int, maximum: int | None = None) -> int:
    try:
        value = int(raw or fallback)
    except (TypeError, ValueError):
        return fallback
    if value <= 0:
        return fallback
    return min(value, maximum) if maximum is not None else value


def _groq_model_list(primary: str | None) -> tuple[str, ...]:
    names: list[str] = []
    for raw in (primary or "").split(","):
        model = _sanitize_model_name(raw, "")
        if model and model not in names:
            names.append(model)
    if not names:
        names.extend(("llama-3.3-70b-versatile", "llama-3.1-8b-instant"))
    return tuple(names)


def _model_list(primary: str | None, fallback: str, extra: str | None = None) -> tuple[str, ...]:
    names: list[str] = []
    for raw in ((primary or ""), *(extra or "").split(",")):
        model = _sanitize_model_name(raw, "")
        if model and model not in names:
            names.append(model)
    if not names:
        names.append(fallback)
    return tuple(names)


_max_upload_mb = _positive_number(os.getenv("MAX_UPLOAD_MB"), 20, 100)
app_config = AppConfig(
    port=_positive_number(os.getenv("PORT"), 3000, 65535),
    chat_model=_sanitize_model_name(os.getenv("GEMINI_CHAT_MODEL"), "gemini-4-hydrogen"),
    chat_fallback_models=_model_list(
        os.getenv("GEMINI_CHAT_MODEL"),
        "gemini-4-hydrogen",
        os.getenv("GEMINI_CHAT_FALLBACK_MODELS"),
    ),
    groq_model=_sanitize_model_name(
        os.getenv("GROQ_CHAT_MODEL"),
        "llama-3.3-70b-versatile",
    ),
    groq_fallback_models=_groq_model_list(os.getenv("GROQ_CHAT_MODELS")),
    live_model=_sanitize_model_name(os.getenv("GEMINI_LIVE_MODEL"), "gemini-4-live"),
    live_fallback_models=_model_list(
        os.getenv("GEMINI_LIVE_MODEL"),
        "gemini-4-live",
        os.getenv("GEMINI_LIVE_FALLBACK_MODELS"),
    ),
    embed_model=_sanitize_model_name(os.getenv("GEMINI_EMBED_MODEL"), "gemini-embedding-2"),
    max_upload_mb=_max_upload_mb,
    max_upload_bytes=_max_upload_mb * 1024 * 1024,
    data_dir=PROJECT_ROOT / ".voxmind_data",
)


class AppError(Exception):
    def __init__(self, message: str, status: int = 500, code: str = "INTERNAL_ERROR") -> None:
        super().__init__(message)
        self.status = status
        self.code = code


_cached_key = ""
_ai_client: genai.Client | None = None
_live_ai_client: genai.Client | None = None
_groq_ai_client: AsyncGroq | None = None


def get_api_key() -> str:
    return (os.getenv("GEMINI_API_KEY") or "").strip().strip("\"'")


def is_api_key_configured() -> bool:
    key = get_api_key()
    return bool(key and key != "MY_GEMINI_API_KEY")


def require_api_key() -> str:
    key = get_api_key()
    if not key or key == "MY_GEMINI_API_KEY":
        raise AppError(
            "GEMINI_API_KEY is missing. Configure it in your root .env file or environment.",
            status=503,
            code="MISSING_API_KEY",
        )
    return key


def get_ai_client() -> genai.Client:
    global _ai_client, _cached_key, _live_ai_client
    key = require_api_key()
    if _ai_client is None or _cached_key != key:
        _cached_key = key
        headers = {"User-Agent": "aistudio-build"}
        _ai_client = genai.Client(api_key=key, http_options={"headers": headers})
        _live_ai_client = genai.Client(
            api_key=key,
            http_options={"api_version": "v1beta", "headers": headers},
        )
    return _ai_client


def get_live_ai_client() -> genai.Client:
    global _live_ai_client
    get_ai_client()
    if _live_ai_client is None:
        key = require_api_key()
        _live_ai_client = genai.Client(
            api_key=key,
            http_options={"api_version": "v1beta", "headers": {"User-Agent": "aistudio-build"}},
        )
    return _live_ai_client


def get_groq_api_key() -> str:
    return (os.getenv("GROQ_API_KEY") or "").strip().strip("\"'")


def is_groq_configured() -> bool:
    key = get_groq_api_key()
    return bool(key and key not in {"MY_GROQ_API_KEY", "ANY"})


def get_groq_client() -> AsyncGroq:
    global _groq_ai_client
    key = get_groq_api_key()
    if not is_groq_configured():
        raise AppError(
            "GROQ_API_KEY is missing. Configure it in your root .env file or environment.",
            status=503,
            code="MISSING_GROQ_API_KEY",
        )
    if _groq_ai_client is None:
        _groq_ai_client = AsyncGroq(api_key=key)
    return _groq_ai_client


def format_gemini_error(error: BaseException) -> dict[str, Any]:
    raw_message = str(getattr(error, "message", "") or error or "An unexpected AI service error occurred.")
    error_code = getattr(error, "code", None)
    status = getattr(error, "status_code", None)
    if status is None and isinstance(error_code, int):
        status = error_code

    if error_code == "MISSING_API_KEY" or "GEMINI_API_KEY is missing" in raw_message:
        return {
            "status": 503,
            "code": "MISSING_API_KEY",
            "message": "GEMINI_API_KEY is not configured. Add it to the root .env file or environment.",
        }
    if "ACCESS_TOKEN_TYPE_UNSUPPORTED" in raw_message:
        return {
            "status": 401,
            "code": "API_KEY_INVALID",
            "message": "The configured GEMINI_API_KEY was rejected. Set a valid Google AI Studio Gemini API key.",
        }
    if "API_KEY_INVALID" in raw_message or "API key not valid" in raw_message:
        return {
            "status": 401,
            "code": "API_KEY_INVALID",
            "message": "The configured GEMINI_API_KEY was rejected. Verify the key in your environment settings.",
        }
    if "PERMISSION_DENIED" in raw_message or status == 403:
        return {
            "status": 403,
            "code": "PERMISSION_DENIED",
            "message": "Permission denied by Gemini API. Check the API key permissions.",
        }
    if "RESOURCE_EXHAUSTED" in raw_message or status == 429:
        return {
            "status": 429,
            "code": "RESOURCE_EXHAUSTED",
            "message": "Gemini API rate limit or quota reached. Please wait briefly and try again.",
        }
    if "NOT_FOUND" in raw_message or status == 404:
        return {
            "status": 404,
            "code": "MODEL_NOT_FOUND",
            "message": f"Requested Gemini model was not found or is unsupported: {raw_message}",
        }

    final_status = status if isinstance(status, int) and 400 <= status < 600 else 500
    return {
        "status": final_status,
        "code": str(error_code) if isinstance(error_code, str) else "INTERNAL_ERROR",
        "message": raw_message,
    }
