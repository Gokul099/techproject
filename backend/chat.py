from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Sequence
from typing import TypedDict

from backend.config import app_config, get_ai_client, get_groq_client, is_groq_configured


class GeneralChatMessage(TypedDict):
    role: str
    content: str


GENERAL_SYSTEM_INSTRUCTION = (
    "You are NextGen, a knowledgeable, crisp, and accurate AI assistant. "
    "You excel at Python programming, Data Science, Artificial Intelligence, Machine Learning, SQL, Mathematics, "
    "Technology, and general knowledge. Provide well-structured, accurate, directly useful answers. "
    "Use Markdown code blocks with language tags for code snippets."
)


def _is_transient_error(error: Exception) -> bool:
    message = str(error).upper()
    return any(
        marker in message
        for marker in (
            "429",
            "RESOURCE_EXHAUSTED",
            "QUOTA",
            "RATE LIMIT",
            "503",
            "500",
            "UNAVAILABLE",
            "DEADLINE_EXCEEDED",
            "NOT_FOUND",
            "MODEL_NOT_FOUND",
        )
    )


async def _stream_groq_assistant(
    message: str,
    history: Sequence[GeneralChatMessage],
) -> AsyncIterator[str]:
    groq_messages = [{"role": "system", "content": GENERAL_SYSTEM_INSTRUCTION}]
    groq_messages.extend(
        {
            "role": "assistant" if turn["role"] == "assistant" else "user",
            "content": turn["content"],
        }
        for turn in history[-12:]
    )
    groq_messages.append({"role": "user", "content": message})
    client = get_groq_client()

    for model in app_config.groq_fallback_models:
        try:
            stream = await client.chat.completions.create(
                model=model,
                messages=groq_messages,
                temperature=0.7,
                stream=True,
            )
            has_text = False
            async for chunk in stream:
                choices = getattr(chunk, "choices", None) or []
                if not choices:
                    continue
                text = getattr(choices[0].delta, "content", None)
                if text:
                    has_text = True
                    yield text
            if has_text:
                return
        except Exception as error:
            if not _is_transient_error(error):
                raise


async def stream_general_assistant(
    message: str,
    history: Sequence[GeneralChatMessage] = (),
) -> AsyncIterator[str]:
    client = get_ai_client()
    contents = [
        {
            "role": "model" if turn["role"] == "assistant" else "user",
            "parts": [{"text": turn["content"]}],
        }
        for turn in history[-12:]
    ]
    contents.append({"role": "user", "parts": [{"text": message}]})

    stream = None
    last_error: Exception | None = None
    for model_index, model in enumerate(app_config.chat_fallback_models):
        for attempt in range(3 if model_index == 0 else 2):
            try:
                stream = await client.aio.models.generate_content_stream(
                    model=model,
                    contents=contents,
                    config={"system_instruction": GENERAL_SYSTEM_INSTRUCTION},
                )
                break
            except Exception as error:
                last_error = error
                if not _is_transient_error(error):
                    raise
                if attempt < (2 if model_index == 0 else 1):
                    await asyncio.sleep(0.4 * (2**attempt))
        if stream is not None:
            break
    if stream is not None:
        has_text = False
        async for chunk in stream:
            text = chunk.text or ""
            if text:
                has_text = True
                yield text
        if has_text:
            return

    if is_groq_configured():
        groq_had_text = False
        async for text in _stream_groq_assistant(message, history):
            groq_had_text = True
            yield text
        if groq_had_text:
            return

    if last_error is not None:
        raise last_error
    raise RuntimeError("The AI providers returned an empty response.")
