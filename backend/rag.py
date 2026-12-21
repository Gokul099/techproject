from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import math
import mimetypes
import re
import uuid
from datetime import datetime, timezone
from io import BytesIO
from pathlib import Path
from typing import Any, TypedDict
from types import SimpleNamespace

import pymupdf
from docx import Document

from backend.config import (
    AppError,
    app_config,
    get_ai_client,
    get_groq_client,
    is_groq_configured,
)

logger = logging.getLogger(__name__)

CHUNK_SIZE = 900
CHUNK_OVERLAP = 180
EMBED_BATCH_SIZE = 16
EMBED_CONCURRENCY = 4
INDEX_FILE = app_config.data_dir / "rag-index.json"


class ChatTurn(TypedDict):
    role: str
    content: str


_documents: list[dict[str, Any]] = []
_chunks: list[dict[str, Any]] = []
_index_loaded = False
_load_lock = asyncio.Lock()
_index_lock = asyncio.Lock()


async def _ensure_loaded() -> None:
    global _documents, _chunks, _index_loaded
    if _index_loaded:
        return
    async with _load_lock:
        if _index_loaded:
            return
        try:
            app_config.data_dir.mkdir(parents=True, exist_ok=True)
            if INDEX_FILE.exists():
                parsed = json.loads(INDEX_FILE.read_text(encoding="utf-8"))
                if isinstance(parsed.get("documents"), list) and isinstance(parsed.get("chunks"), list):
                    _documents = parsed["documents"]
                    _chunks = parsed["chunks"]
        except (OSError, json.JSONDecodeError, AttributeError) as error:
            logger.warning("[NextGen RAG] Failed to load persisted index, starting fresh: %s", error)
            _documents = []
            _chunks = []
        finally:
            _index_loaded = True


async def _persist_index() -> None:
    app_config.data_dir.mkdir(parents=True, exist_ok=True)
    temporary_file = INDEX_FILE.with_suffix(".json.tmp")
    payload = json.dumps({"documents": _documents, "chunks": _chunks}, ensure_ascii=False)
    await asyncio.to_thread(temporary_file.write_text, payload, encoding="utf-8")
    await asyncio.to_thread(temporary_file.replace, INDEX_FILE)


def sanitize_filename(raw_name: str | None) -> str:
    name = (raw_name or "document.txt").replace("\\", "/").rsplit("/", 1)[-1]
    name = re.sub(r"[\x00-\x1f\x7f]", "", name).strip()
    return name or "document.txt"


def extract_document_text(data: bytes, filename: str, mime_type: str) -> str:
    extension = Path(filename).suffix.lower()
    if extension == ".pdf" or mime_type == "application/pdf":
        with pymupdf.open(stream=data, filetype="pdf") as pdf:
            return "\n".join(page.get_text() for page in pdf).strip()

    if extension == ".docx" or mime_type == (
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    ):
        document = Document(BytesIO(data))
        return "\n".join(paragraph.text for paragraph in document.paragraphs).strip()

    if extension in {".txt", ".md"} or mime_type.startswith("text/"):
        return data.decode("utf-8", errors="replace").strip()

    raise AppError(
        "Unsupported file format. Please upload a PDF, DOCX, or TXT document.",
        status=400,
        code="UNSUPPORTED_FORMAT",
    )


def chunk_text(raw_text: str) -> list[str]:
    normalized = re.sub(r"\n{3,}", "\n\n", raw_text.replace("\r\n", "\n")).strip()
    if not normalized:
        return []

    result: list[str] = []
    cursor = 0
    while cursor < len(normalized):
        end = min(cursor + CHUNK_SIZE, len(normalized))
        if end < len(normalized):
            search_start = max(cursor + int(CHUNK_SIZE * 0.6), cursor)
            section = normalized[search_start:end]
            paragraph_break = section.rfind("\n\n")
            sentence_break = max(section.rfind(". "), section.rfind("? "), section.rfind("! "))
            line_break = section.rfind("\n")

            if paragraph_break != -1:
                end = search_start + paragraph_break + 2
            elif sentence_break != -1:
                end = search_start + sentence_break + 2
            elif line_break != -1:
                end = search_start + line_break + 1

        piece = normalized[cursor:end].strip()
        if piece:
            result.append(piece)
        if end >= len(normalized):
            break
        cursor = max(end - CHUNK_OVERLAP, cursor + 1)
    return result


def _embedding_vectors(response: Any, expected_count: int) -> list[list[float]]:
    embeddings = response.embeddings or []
    if len(embeddings) != expected_count:
        raise RuntimeError("Embedding response count did not match input chunk count.")
    vectors: list[list[float]] = []
    for item in embeddings:
        if not item.values:
            raise RuntimeError("Received empty embedding vector from Gemini.")
        vectors.append([float(value) for value in item.values])
    return vectors


async def generate_embeddings(texts: list[str]) -> list[list[float]]:
    if not texts:
        return []
    client = get_ai_client()
    vectors: list[list[float]] = []
    supports_multiple_embeddings = not app_config.embed_model.startswith("gemini-embedding-2")

    if not supports_multiple_embeddings:
        for offset in range(0, len(texts), EMBED_CONCURRENCY):
            batch = texts[offset : offset + EMBED_CONCURRENCY]
            responses = await asyncio.gather(
                *(
                    client.aio.models.embed_content(
                        model=app_config.embed_model,
                        contents=text,
                    )
                    for text in batch
                )
            )
            for response in responses:
                vectors.extend(_embedding_vectors(response, 1))
        return vectors

    for offset in range(0, len(texts), EMBED_BATCH_SIZE):
        batch = texts[offset : offset + EMBED_BATCH_SIZE]
        response = await client.aio.models.embed_content(
            model=app_config.embed_model,
            contents=batch,
        )
        vectors.extend(_embedding_vectors(response, len(batch)))
    return vectors


def cosine_similarity(left: list[float], right: list[float]) -> float:
    length = min(len(left), len(right))
    if length == 0:
        return 0.0
    dot = sum(left[index] * right[index] for index in range(length))
    norm_left = sum(value * value for value in left[:length])
    norm_right = sum(value * value for value in right[:length])
    denominator = math.sqrt(norm_left) * math.sqrt(norm_right)
    return 0.0 if denominator == 0 else dot / denominator


async def index_document(
    data: bytes,
    original_name: str,
    mime_type: str,
) -> dict[str, Any]:
    await _ensure_loaded()
    clean_name = sanitize_filename(original_name)
    content_hash = hashlib.sha256(data).hexdigest()

    async with _index_lock:
        existing = next((doc for doc in _documents if doc.get("hash") == content_hash), None)
        if existing:
            return {"document": existing, "deduplicated": True}

        extracted = await asyncio.to_thread(extract_document_text, data, clean_name, mime_type)
        if not extracted or len(extracted) < 5:
            raise AppError(
                f'No readable text could be extracted from "{clean_name}".',
                status=400,
                code="EMPTY_DOCUMENT",
            )

        text_chunks = chunk_text(extracted)
        embeddings = await generate_embeddings(text_chunks)
        document_id = str(uuid.uuid4())
        document_record = {
            "id": document_id,
            "name": clean_name,
            "mimeType": mime_type or mimetypes.guess_type(clean_name)[0] or "application/octet-stream",
            "sizeBytes": len(data),
            "hash": content_hash,
            "chunkCount": len(text_chunks),
            "charCount": len(extracted),
            "uploadedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        }
        new_chunks = [
            {
                "id": f"{document_id}:{index}",
                "docId": document_id,
                "docName": clean_name,
                "chunkIndex": index,
                "text": text,
                "embedding": embeddings[index],
            }
            for index, text in enumerate(text_chunks)
        ]
        _documents.insert(0, document_record)
        _chunks.extend(new_chunks)
        await _persist_index()
        return {"document": document_record, "deduplicated": False}


async def list_documents() -> list[dict[str, Any]]:
    await _ensure_loaded()
    return list(_documents)


async def delete_document(document_id: str) -> bool:
    await _ensure_loaded()
    async with _index_lock:
        before = len(_documents)
        _documents[:] = [document for document in _documents if document.get("id") != document_id]
        if len(_documents) == before:
            return False
        _chunks[:] = [chunk for chunk in _chunks if chunk.get("docId") != document_id]
        await _persist_index()
        return True


async def clear_all_documents() -> None:
    await _ensure_loaded()
    async with _index_lock:
        _documents.clear()
        _chunks.clear()
        await _persist_index()


async def retrieve_relevant_chunks(
    query: str,
    top_k: int = 5,
    doc_ids: list[str] | None = None,
) -> list[dict[str, Any]]:
    await _ensure_loaded()
    trimmed = query.strip()
    if not trimmed or not _chunks:
        return []

    candidate_chunks = (
        [chunk for chunk in _chunks if chunk.get("docId") in doc_ids]
        if doc_ids
        else list(_chunks)
    )
    if not candidate_chunks:
        return []

    query_vectors = await generate_embeddings([trimmed])
    query_vector = query_vectors[0]
    scored = [
        {
            "docId": chunk["docId"],
            "docName": chunk["docName"],
            "chunkIndex": chunk["chunkIndex"],
            "score": cosine_similarity(query_vector, chunk["embedding"]),
            "text": chunk["text"],
        }
        for chunk in candidate_chunks
    ]
    scored.sort(key=lambda item: item["score"], reverse=True)
    return scored[:top_k]


async def answer_document_question(
    question: str,
    history: list[ChatTurn] | None = None,
    doc_ids: list[str] | None = None,
) -> dict[str, Any]:
    await _ensure_loaded()
    if not _documents:
        return {
            "answer": (
                "No documents are currently uploaded in the knowledge base. Upload a PDF, DOCX, "
                "or TXT file first to ask document-grounded questions."
            ),
            "foundInDocuments": False,
            "sources": [],
        }

    retrieved = await retrieve_relevant_chunks(question, 6, doc_ids)
    relevant = [item for item in retrieved if item["score"] >= 0.25]
    if not relevant:
        return {
            "answer": "I could not find relevant information for that question in the uploaded documents.",
            "foundInDocuments": False,
            "sources": [],
        }

    context_block = "\n\n---\n\n".join(
        (
            f'[Excerpt {index + 1} | Document: "{chunk["docName"]}" | '
            f'Chunk #{chunk["chunkIndex"] + 1} | Relevance: {chunk["score"] * 100:.1f}%]\n{chunk["text"]}'
        )
        for index, chunk in enumerate(relevant)
    )
    recent_history = "\n".join(
        f'{"User" if turn["role"] == "user" else "Assistant"}: {turn["content"]}'
        for turn in (history or [])[-6:]
    )
    prompt_parts = []
    if recent_history:
        prompt_parts.append(f"Recent Document Conversation:\n{recent_history}\n")
    prompt_parts.append(f"Retrieved Document Excerpts:\n{context_block}\n")
    prompt_parts.append(f"User Question: {question}")
    prompt = "\n".join(prompt_parts)

    response = None
    last_error: Exception | None = None
    for model in app_config.chat_fallback_models:
        try:
            response = await get_ai_client().aio.models.generate_content(
                model=model,
                contents=prompt,
                config={
                    "system_instruction": (
                        "You are NextGen Document AI. Answer the user question using ONLY the provided Retrieved "
                        "Document Excerpts. Do NOT invent, extrapolate, or rely on outside knowledge. If the "
                        'provided excerpts do not contain the answer, respond clearly: "The uploaded documents '
                        'do not contain information to answer that question." Cite the source document name(s) inline.'
                    )
                },
            )
            break
        except Exception as error:
            last_error = error
            message = str(error).upper()
            transient = any(marker in message for marker in (
                "429", "RESOURCE_EXHAUSTED", "QUOTA", "503", "500",
                "UNAVAILABLE", "NOT_FOUND", "MODEL_NOT_FOUND",
            ))
            if not transient:
                raise
    if response is None:
        if is_groq_configured():
            groq_messages = [
                {
                    "role": "system",
                    "content": (
                        "You are NextGen Document AI. Answer using ONLY the provided Retrieved "
                        "Document Excerpts. Do not invent or use outside knowledge."
                    ),
                },
                {"role": "user", "content": prompt},
            ]
            for model in app_config.groq_fallback_models:
                try:
                    groq_response = await get_groq_client().chat.completions.create(
                        model=model,
                        messages=groq_messages,
                        temperature=0.2,
                    )
                    answer_text = (
                        groq_response.choices[0].message.content or ""
                    ).strip()
                    if answer_text:
                        response = SimpleNamespace(text=answer_text)
                        break
                except Exception as error:
                    last_error = error
                    message = str(error).upper()
                    transient = any(marker in message for marker in (
                        "429", "RESOURCE_EXHAUSTED", "QUOTA", "503", "500",
                        "UNAVAILABLE", "MODEL", "NOT_FOUND",
                    ))
                    if not transient:
                        raise
        if response is None:
            if last_error is not None:
                raise last_error
            raise RuntimeError("Gemini and Groq could not create a document AI response.")
    answer_text = (response.text or "").strip() or "Unable to generate an answer from the retrieved excerpts."
    normalized_answer = answer_text.lower()
    unavailable = (
        "do not contain information to answer" in normalized_answer
        or "could not find that information" in normalized_answer
    )
    return {
        "answer": answer_text,
        "foundInDocuments": not unavailable,
        "sources": [
            {
                "docId": chunk["docId"],
                "docName": chunk["docName"],
                "chunkIndex": chunk["chunkIndex"],
                "score": round(chunk["score"], 4),
                "excerpt": chunk["text"][:240] + ("..." if len(chunk["text"]) > 240 else ""),
            }
            for chunk in relevant
        ],
    }
