from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Request, UploadFile, WebSocket
from fastapi.responses import JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

from backend.chat import GeneralChatMessage, stream_general_assistant
from backend.config import (
    PROJECT_ROOT,
    AppError,
    app_config,
    format_gemini_error,
    is_api_key_configured,
    is_groq_configured,
)
from backend.live import live_websocket, notify_live_sessions_documents_changed
from backend.rag import (
    answer_document_question,
    clear_all_documents,
    delete_document,
    index_document,
    list_documents,
)
from backend.files import create_generated_file, find_generated_file, list_generated_files

logger = logging.getLogger("nextgen")
app = FastAPI(title="NextGen", docs_url=None, redoc_url=None)


def _error_response(error: BaseException) -> JSONResponse:
    if isinstance(error, AppError):
        formatted: dict[str, Any] = {
            "status": error.status,
            "code": error.code,
            "message": str(error),
        }
    else:
        formatted = format_gemini_error(error)
    return JSONResponse(
        status_code=formatted["status"],
        content={"error": formatted["message"], "code": formatted["code"]},
    )


async def _read_json_object(request: Request) -> dict[str, Any] | None:
    try:
        body = await request.json()
    except (ValueError, UnicodeDecodeError):
        return None
    return body if isinstance(body, dict) else None


def _chat_history(value: object, limit: int) -> list[GeneralChatMessage]:
    if not isinstance(value, list):
        return []
    return [
        {"role": item["role"], "content": item["content"]}
        for item in value
        if isinstance(item, dict)
        and item.get("role") in {"user", "assistant"}
        and isinstance(item.get("content"), str)
    ][-limit:]


@app.get("/api/health")
async def health() -> dict[str, Any]:
    documents = await list_documents()
    return {
        "status": "ok",
        "apiKeyConfigured": is_api_key_configured(),
        "groqConfigured": is_groq_configured(),
        "models": {
            "chat": app_config.chat_model,
            "chatFallbacks": list(app_config.chat_fallback_models),
            "live": app_config.live_model,
            "liveFallbacks": list(app_config.live_fallback_models),
            "groqChat": app_config.groq_model,
            "groqFallbacks": list(app_config.groq_fallback_models),
            "embed": app_config.embed_model,
        },
        "maxUploadMb": app_config.max_upload_mb,
        "documentCount": len(documents),
    }


@app.post("/api/chat")
async def chat(request: Request) -> Response:
    body = await _read_json_object(request)
    message = body.get("message") if body else None
    if not isinstance(message, str) or not message.strip():
        return JSONResponse(
            status_code=400,
            content={"error": "Message text is required.", "code": "INVALID_INPUT"},
        )
    history = _chat_history(body.get("history"), 16)

    async def stream_response():
        yield '{"ready":true}\n'
        try:
            async for text in stream_general_assistant(message.strip(), history):
                yield json.dumps({"text": text}, ensure_ascii=False) + "\n"
            yield '{"done":true}\n'
        except Exception as error:
            formatted = format_gemini_error(error)
            logger.exception("[NextGen Chat] Text generation failed")
            yield json.dumps(
                {"error": formatted["message"], "code": formatted["code"]},
                ensure_ascii=False,
            ) + "\n"

    return StreamingResponse(
        stream_response(),
        media_type="application/x-ndjson",
        headers={"Cache-Control": "no-cache, no-transform"},
    )


@app.get("/api/documents")
async def documents() -> dict[str, Any]:
    return {"documents": await list_documents()}


@app.post("/api/documents/upload")
async def upload_document(file: UploadFile | None = File(default=None)) -> JSONResponse:
    if file is None:
        return JSONResponse(
            status_code=400,
            content={"error": "No file provided.", "code": "MISSING_FILE"},
        )
    try:
        data = await file.read(app_config.max_upload_bytes + 1)
        if len(data) > app_config.max_upload_bytes:
            return JSONResponse(
                status_code=413,
                content={
                    "error": f"File exceeds maximum upload limit of {app_config.max_upload_mb} MB.",
                    "code": "FILE_TOO_LARGE",
                },
            )
        result = await index_document(
            data,
            file.filename or "document.txt",
            file.content_type or "",
        )
        await notify_live_sessions_documents_changed()
        return JSONResponse(content=result)
    except Exception as error:
        return _error_response(error)
    finally:
        await file.close()


@app.delete("/api/documents/{document_id}")
async def remove_document(document_id: str) -> JSONResponse:
    try:
        deleted = await delete_document(document_id)
        if not deleted:
            return JSONResponse(
                status_code=404,
                content={"error": "Document not found.", "code": "NOT_FOUND"},
            )
        await notify_live_sessions_documents_changed()
        return JSONResponse(content={"deleted": True})
    except Exception as error:
        return _error_response(error)


@app.delete("/api/documents")
async def remove_all_documents() -> JSONResponse:
    try:
        await clear_all_documents()
        await notify_live_sessions_documents_changed()
        return JSONResponse(content={"cleared": True})
    except Exception as error:
        return _error_response(error)


@app.post("/api/rag/query")
async def rag_query(request: Request) -> JSONResponse:
    body = await _read_json_object(request)
    question = body.get("question") if body else None
    if not isinstance(question, str) or not question.strip():
        return JSONResponse(
            status_code=400,
            content={"error": "Question text is required.", "code": "INVALID_INPUT"},
        )

    history = _chat_history(body.get("history"), 10)
    doc_ids_value = body.get("docIds")
    doc_ids = (
        [item for item in doc_ids_value if isinstance(item, str)]
        if isinstance(doc_ids_value, list)
        else None
    )
    try:
        result = await answer_document_question(question.strip(), history, doc_ids)
        return JSONResponse(content=result)
    except Exception as error:
        return _error_response(error)


@app.get("/api/files")
async def generated_files() -> dict[str, Any]:
    return {"files": list_generated_files(app_config.data_dir)}


@app.post("/api/files/create")
async def create_file(request: Request) -> JSONResponse:
    body = await _read_json_object(request)
    if not body:
        return JSONResponse(status_code=400, content={"error": "File details are required.", "code": "INVALID_INPUT"})
    kind = body.get("kind")
    title = body.get("title")
    content = body.get("content")
    if kind not in {"document", "docx", "word", "excel", "xlsx", "spreadsheet", "csv"}:
        return JSONResponse(status_code=400, content={"error": "Supported kinds are document, excel, and csv.", "code": "INVALID_KIND"})
    if not isinstance(title, str) or not title.strip():
        return JSONResponse(status_code=400, content={"error": "A file title is required.", "code": "INVALID_INPUT"})
    try:
        result = create_generated_file(
            app_config.data_dir,
            str(kind),
            title,
            content if isinstance(content, str) else "",
            body.get("rows"),
        )
        return JSONResponse(content=result)
    except Exception as error:
        return _error_response(error)


@app.get("/api/files/{file_id}/download")
async def download_generated_file(file_id: str) -> Response:
    path = find_generated_file(app_config.data_dir, file_id)
    if path is None:
        return JSONResponse(status_code=404, content={"error": "File not found.", "code": "NOT_FOUND"})
    return Response(
        content=path.read_bytes(),
        media_type=(
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            if path.suffix == ".xlsx"
            else "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            if path.suffix == ".docx"
            else "text/csv"
        ),
        headers={"Content-Disposition": f'attachment; filename="{path.name.split("-", 1)[1]}"'},
    )


@app.websocket("/ws/live")
async def live_route(websocket: WebSocket) -> None:
    await live_websocket(websocket)


dist_dir = PROJECT_ROOT / "dist"
if (dist_dir / "index.html").is_file():
    app.mount("/", StaticFiles(directory=Path(dist_dir), html=True), name="frontend")
else:
    @app.get("/")
    async def missing_frontend() -> JSONResponse:
        return JSONResponse(
            status_code=503,
            content={"error": "Frontend build is missing. Run npm run build first.", "code": "MISSING_FRONTEND"},
        )
