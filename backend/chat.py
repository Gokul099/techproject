from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Sequence
from typing import TypedDict

from backend.config import app_config, get_ai_client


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
    message = str(error)
    return any(
        marker in message
        for marker in ("503", "500", "UNAVAILABLE", "DEADLINE_EXCEEDED")
    )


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
    for attempt in range(3):
        try:
            stream = await client.aio.models.generate_content_stream(
                model=app_config.chat_model,
                contents=contents,
                config={"system_instruction": GENERAL_SYSTEM_INSTRUCTION},
            )
            break
        except Exception as error:
            if not _is_transient_error(error) or attempt == 2:
                raise
            await asyncio.sleep(0.4 * (2**attempt))

    if stream is None:
        raise RuntimeError("Gemini did not create a text response stream.")

    has_text = False
    async for chunk in stream:
        text = chunk.text or ""
        if text:
            has_text = True
            yield text
    if not has_text:
        raise RuntimeError("Gemini returned an empty response.")
