from __future__ import annotations

import asyncio
import base64
import json
import logging
from contextlib import asynccontextmanager
from typing import Any
from urllib.parse import parse_qs

from fastapi import WebSocket, WebSocketDisconnect
from google.genai import types
from google.genai.live import AsyncSession
from starlette.websockets import WebSocketState

from backend.audio import INPUT_MIME_TYPE, decode_pcm_base64
from backend.config import (
    app_config,
    format_gemini_error,
    get_live_ai_client,
    is_api_key_configured,
)
from backend.rag import list_documents, retrieve_relevant_chunks
from backend.files import create_generated_file
from backend.config import app_config

logger = logging.getLogger(__name__)

ALLOWED_VOICES = {"Zephyr", "Puck", "Charon", "Kore", "Fenrir", "Aoede"}
active_sessions: set[AsyncSession] = set()
SEARCH_DOCUMENTS_DECLARATION = {
    "name": "searchDocuments",
    "description": (
        "Search uploaded PDF, DOCX, and TXT documents in the NextGen knowledge base "
        "for facts, details, quotes, or answers."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "query": {
                "type": "STRING",
                "description": "The search query or user question to look up inside the uploaded documents.",
            }
        },
        "required": ["query"],
    },
}

CREATE_FILE_DECLARATION = {
    "name": "createFile",
    "description": (
        "Create a downloadable Word document, Excel spreadsheet, or CSV data file. "
        "Use this when the user explicitly asks to create, generate, make, or export a file."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "kind": {
                "type": "STRING",
                "description": "document, excel, or csv.",
            },
            "title": {
                "type": "STRING",
                "description": "The file name or document title.",
            },
            "content": {
                "type": "STRING",
                "description": "Plain-text content for a Word document.",
            },
            "rows": {
                "type": "STRING",
                "description": "Optional JSON-encoded two-dimensional table rows for Excel or CSV.",
            },
        },
        "required": ["kind", "title"],
    },
}


async def build_live_system_instruction() -> str:
    documents = await list_documents()
    if documents:
        names = ", ".join(f'"{document["name"]}"' for document in documents)
        document_summary = (
            f"Uploaded documents currently available in the knowledge base: {names}. "
            "Whenever the user asks about uploaded files, documents, reports, PDFs, DOCX, TXT files, "
            "or any specific document content, you MUST call the searchDocuments tool first and base "
            "your answer strictly on the returned excerpts. If the excerpts do not contain the answer, "
            "clearly say so."
        )
    else:
        document_summary = (
            "No documents are currently uploaded in the knowledge base. If the user asks about uploaded "
            "documents, let them know they can upload PDF, DOCX, or TXT files in the Knowledge Base panel."
        )
    return (
        "You are NextGen, a real-time conversational AI voice assistant. "
        "Speak naturally, concisely, and clearly as if in a live spoken dialogue. "
        "You can answer general questions (Python, Data Science, AI, ML, SQL, Math, Technology, "
        "general knowledge) directly, and you can inspect uploaded documents using the searchDocuments tool. "
        "When the user explicitly asks you to create a Word document, Excel spreadsheet, or CSV data file, "
        "call createFile and provide a useful title and content or table rows. "
        "For Excel or CSV table data, encode rows as a JSON string. "
        f"{document_summary}"
    )


async def notify_live_sessions_documents_changed() -> None:
    if not active_sessions:
        return
    instruction = await build_live_system_instruction()
    for session in tuple(active_sessions):
        try:
            await session.send_context_update(system_instruction=instruction)
        except Exception:
            logger.exception("[NextGen Live] Failed to send context update")


async def _send_json(
    websocket: WebSocket,
    send_lock: asyncio.Lock,
    payload: dict[str, Any],
) -> bool:
    if (
        websocket.client_state != WebSocketState.CONNECTED
        or websocket.application_state != WebSocketState.CONNECTED
    ):
        return False
    async with send_lock:
        try:
            await websocket.send_json(payload)
        except (WebSocketDisconnect, RuntimeError):
            return False
    return True


async def _handle_document_search(
    session: AsyncSession,
    websocket: WebSocket,
    send_lock: asyncio.Lock,
    call: types.FunctionCall,
) -> None:
    arguments = call.args if isinstance(call.args, dict) else {}
    query = arguments.get("query")
    query_text = query.strip() if isinstance(query, str) else ""
    try:
        chunks = await retrieve_relevant_chunks(query_text, 5)
        relevant = [chunk for chunk in chunks if chunk["score"] >= 0.22]
        await _send_json(
            websocket,
            send_lock,
            {
                "type": "tool_call",
                "name": "searchDocuments",
                "query": query_text,
                "sources": [
                    {
                        "docId": chunk["docId"],
                        "docName": chunk["docName"],
                        "chunkIndex": chunk["chunkIndex"],
                        "score": round(chunk["score"], 4),
                        "excerpt": chunk["text"][:200] + ("..." if len(chunk["text"]) > 200 else ""),
                    }
                    for chunk in relevant
                ],
            },
        )
        result_text = (
            "\n\n".join(
                f'[Source {index + 1}: "{chunk["docName"]}", chunk {chunk["chunkIndex"] + 1}]\n'
                f'{chunk["text"]}'
                for index, chunk in enumerate(relevant)
            )
            if relevant
            else "No matching information was found in the uploaded documents."
        )
        response: dict[str, Any] = {"result": result_text}
    except Exception as error:
        formatted = format_gemini_error(error)
        response = {"error": formatted["message"]}

    await session.send_tool_response(
        function_responses=[
            types.FunctionResponse(
                id=call.id,
                name=call.name or "searchDocuments",
                response=response,
            )
        ]
    )


async def _handle_create_file(
    session: AsyncSession,
    websocket: WebSocket,
    send_lock: asyncio.Lock,
    call: types.FunctionCall,
) -> None:
    arguments = call.args if isinstance(call.args, dict) else {}
    kind = arguments.get("kind")
    title = arguments.get("title")
    content = arguments.get("content")
    rows = arguments.get("rows")
    kind_text = kind.strip().lower() if isinstance(kind, str) else ""
    title_text = title.strip() if isinstance(title, str) else ""
    try:
        if kind_text not in {"document", "docx", "word", "excel", "xlsx", "spreadsheet", "csv"}:
            raise ValueError("Kind must be document, excel, or csv.")
        if not title_text:
            raise ValueError("A file title is required.")
        created = create_generated_file(
            app_config.data_dir,
            kind_text,
            title_text,
            content if isinstance(content, str) else "",
            rows,
        )
        await _send_json(
            websocket,
            send_lock,
            {
                "type": "tool_call",
                "name": "createFile",
                "query": title_text,
                "file": created,
                "sources": [],
            },
        )
        response: dict[str, Any] = {
            "result": f"Created {created['name']}.",
            "downloadPath": created["downloadPath"],
        }
    except Exception as error:
        response = {"error": str(error)}
    await session.send_tool_response(
        function_responses=[
            types.FunctionResponse(
                id=call.id,
                name=call.name or "createFile",
                response=response,
            )
        ]
    )


async def _relay_live_messages(
    session: AsyncSession,
    websocket: WebSocket,
    send_lock: asyncio.Lock,
) -> None:
    while True:
        received_message = False
        async for message in session.receive():
            received_message = True
            content = message.server_content
            if content is not None:
                if content.input_transcription and content.input_transcription.text:
                    await _send_json(
                        websocket,
                        send_lock,
                        {"type": "input_transcript", "text": content.input_transcription.text},
                    )
                if content.output_transcription and content.output_transcription.text:
                    await _send_json(
                        websocket,
                        send_lock,
                        {"type": "output_transcript", "text": content.output_transcription.text},
                    )

                model_turn = content.model_turn
                for part in model_turn.parts if model_turn else []:
                    inline_data = part.inline_data
                    if inline_data and inline_data.data:
                        audio_data = inline_data.data
                        encoded = (
                            base64.b64encode(audio_data).decode("ascii")
                            if isinstance(audio_data, bytes)
                            else str(audio_data)
                        )
                        await _send_json(websocket, send_lock, {"type": "audio", "data": encoded})

                if content.interrupted:
                    await _send_json(websocket, send_lock, {"type": "interrupted"})
                if content.turn_complete:
                    await _send_json(websocket, send_lock, {"type": "turn_complete"})

            tool_call = message.tool_call
            if tool_call:
                for call in tool_call.function_calls or []:
                    if call.name == "searchDocuments":
                        await _handle_document_search(session, websocket, send_lock, call)
                    elif call.name == "createFile":
                        await _handle_create_file(session, websocket, send_lock, call)

        if not received_message:
            return


async def _receive_client_messages(
    websocket: WebSocket,
    session: AsyncSession,
    send_lock: asyncio.Lock,
    stop_requested: asyncio.Event,
) -> None:
    while True:
        try:
            raw_message = await websocket.receive_text()
        except WebSocketDisconnect:
            return
        try:
            message = json.loads(raw_message)
        except json.JSONDecodeError:
            await _send_json(
                websocket,
                send_lock,
                {
                    "type": "error",
                    "code": "INVALID_MESSAGE",
                    "message": "Received malformed WebSocket payload.",
                },
            )
            continue
        if not isinstance(message, dict):
            await _send_json(
                websocket,
                send_lock,
                {
                    "type": "error",
                    "code": "INVALID_MESSAGE",
                    "message": "Received malformed WebSocket payload.",
                },
            )
            continue

        if message.get("type") == "stop":
            stop_requested.set()
            await _send_json(websocket, send_lock, {"type": "status", "status": "disconnected"})
            if (
                websocket.client_state == WebSocketState.CONNECTED
                and websocket.application_state == WebSocketState.CONNECTED
            ):
                await websocket.close(code=1000, reason="Client stopped session")
            return

        if message.get("type") == "audio":
            audio_data = decode_pcm_base64(message.get("data"))
            if audio_data is not None:
                try:
                    await session.send_realtime_input(
                        audio=types.Blob(data=audio_data, mime_type=INPUT_MIME_TYPE)
                    )
                except Exception as error:
                    formatted = format_gemini_error(error)
                    await _send_json(
                        websocket,
                        send_lock,
                        {
                            "type": "error",
                            "code": formatted["code"],
                            "message": formatted["message"],
                        },
                    )
            continue

        if message.get("type") == "audio_stream_end":
            try:
                await session.send_realtime_input(audio_stream_end=True)
            except Exception as error:
                formatted = format_gemini_error(error)
                await _send_json(
                    websocket,
                    send_lock,
                    {
                        "type": "error",
                        "code": formatted["code"],
                        "message": formatted["message"],
                    },
                )
            continue

        text = message.get("text")
        if message.get("type") == "text" and isinstance(text, str) and text.strip():
            try:
                await session.send_realtime_input(text=text.strip())
            except Exception as error:
                formatted = format_gemini_error(error)
                await _send_json(
                    websocket,
                    send_lock,
                    {
                        "type": "error",
                        "code": formatted["code"],
                        "message": formatted["message"],
                    },
                )


@asynccontextmanager
async def _connect_live_with_fallback(client: Any, config: dict[str, Any]):
    last_error: Exception | None = None
    for model in app_config.live_fallback_models:
        try:
            async with client.aio.live.connect(model=model, config=config) as live_session:
                yield live_session, model
                return
        except Exception as error:
            last_error = error
            message = str(error).upper()
            transient = any(marker in message for marker in (
                "429", "RESOURCE_EXHAUSTED", "QUOTA", "503", "500",
                "UNAVAILABLE", "NOT_FOUND", "MODEL_NOT_FOUND",
            ))
            if not transient:
                raise
    if last_error is not None:
        raise last_error


async def live_websocket(websocket: WebSocket) -> None:
    await websocket.accept()
    send_lock = asyncio.Lock()
    if not is_api_key_configured():
        await _send_json(
            websocket,
            send_lock,
            {
                "type": "error",
                "code": "MISSING_API_KEY",
                "message": "GEMINI_API_KEY is missing. Configure it in your root .env file or environment.",
            },
        )
        await websocket.close(code=1008, reason="Missing API Key")
        return

    voice_values = parse_qs(websocket.scope.get("query_string", b"").decode("latin-1"))
    voice = voice_values.get("voice", ["Zephyr"])[0]
    requested_voice = voice if voice in ALLOWED_VOICES else "Zephyr"
    await _send_json(websocket, send_lock, {"type": "status", "status": "connecting"})

    session: AsyncSession | None = None
    stop_requested = asyncio.Event()
    try:
        client = get_live_ai_client()
        system_instruction = await build_live_system_instruction()
        config = {
            "response_modalities": ["AUDIO"],
            "realtime_input_config": {
                "automatic_activity_detection": {
                    "disabled": False,
                    "end_of_speech_sensitivity": "END_SENSITIVITY_HIGH",
                    "silence_duration_ms": 700,
                }
            },
            "speech_config": {
                "voice_config": {
                    "prebuilt_voice_config": {"voice_name": requested_voice}
                }
            },
            "input_audio_transcription": {},
            "output_audio_transcription": {},
            "tools": [{"function_declarations": [SEARCH_DOCUMENTS_DECLARATION, CREATE_FILE_DECLARATION]}],
            "system_instruction": system_instruction,
        }

        async with _connect_live_with_fallback(client, config) as (live_session, active_model):
            session = live_session
            active_sessions.add(live_session)
            await _send_json(
                websocket,
                send_lock,
                {
                    "type": "status",
                    "status": "connected",
                    "model": active_model,
                    "voice": requested_voice,
                },
            )

            sender = asyncio.create_task(
                _receive_client_messages(websocket, live_session, send_lock, stop_requested)
            )
            receiver = asyncio.create_task(
                _relay_live_messages(live_session, websocket, send_lock)
            )
            done, pending = await asyncio.wait(
                {sender, receiver},
                return_when=asyncio.FIRST_COMPLETED,
            )
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
            for task in done:
                if task.cancelled():
                    continue
                error = task.exception()
                if error is not None:
                    raise error
    except WebSocketDisconnect:
        pass
    except Exception as error:
        formatted = format_gemini_error(error)
        await _send_json(
            websocket,
            send_lock,
            {
                "type": "error",
                "code": formatted["code"],
                "message": formatted["message"],
            },
        )
        logger.exception("[NextGen Live] Live session failed")
        if (
            websocket.client_state == WebSocketState.CONNECTED
            and websocket.application_state == WebSocketState.CONNECTED
        ):
            await websocket.close(code=1011, reason=formatted["message"][:120])
    finally:
        if session is not None:
            active_sessions.discard(session)
        if (
            not stop_requested.is_set()
            and websocket.client_state == WebSocketState.CONNECTED
            and websocket.application_state == WebSocketState.CONNECTED
        ):
            await _send_json(websocket, send_lock, {"type": "status", "status": "disconnected"})
            await websocket.close(code=1000, reason="Gemini Live closed")
