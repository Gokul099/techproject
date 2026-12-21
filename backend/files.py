from __future__ import annotations

import csv
import json
import uuid
from io import BytesIO, StringIO
from pathlib import Path
from typing import Any

from docx import Document
from openpyxl import Workbook

from backend.rag import sanitize_filename


GENERATED_DIR_NAME = "generated"


def ensure_generated_dir(data_dir: Path) -> Path:
    directory = data_dir / GENERATED_DIR_NAME
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def _clean_title(title: str, default: str) -> str:
    clean = sanitize_filename(title.strip()) if title.strip() else default
    stem = Path(clean).stem if Path(clean).stem else default
    return stem[:80]


def _normalize_rows(value: Any) -> list[list[str]]:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError:
            value = [[line] for line in value.splitlines() if line.strip()]
    if not isinstance(value, list):
        return [["Value"], [str(value)]]

    rows: list[list[str]] = []
    for row in value:
        if isinstance(row, list):
            rows.append([str(cell) if cell is not None else "" for cell in row])
        elif isinstance(row, dict):
            if not rows:
                rows.append([str(key) for key in row.keys()])
            rows.append([str(row.get(key, "")) if row.get(key, "") is not None else "" for key in row.keys()])
        else:
            rows.append([str(row)])
    return rows or [["Value"], [""]]


def create_generated_file(
    data_dir: Path,
    kind: str,
    title: str,
    content: str,
    rows: Any = None,
) -> dict[str, Any]:
    normalized_kind = kind.lower().strip()
    directory = ensure_generated_dir(data_dir)
    file_id = str(uuid.uuid4())

    if normalized_kind in {"word", "docx", "document"}:
        stem = _clean_title(title, "Generated document")
        filename = f"{stem}.docx"
        document = Document()
        document.add_heading(stem, level=1)
        for paragraph in content.split("\n"):
            document.add_paragraph(paragraph) if paragraph else document.add_paragraph()
        output = BytesIO()
        document.save(output)
        data = output.getvalue()
        mime_type = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    elif normalized_kind in {"excel", "xlsx", "spreadsheet"}:
        stem = _clean_title(title, "Generated spreadsheet")
        filename = f"{stem}.xlsx"
        workbook = Workbook()
        sheet = workbook.active
        sheet.title = "Data"
        for row in _normalize_rows(rows):
            sheet.append(row)
        for column_cells in sheet.columns:
            max_length = max(len(str(cell.value or "")) for cell in column_cells)
            sheet.column_dimensions[column_cells[0].column_letter].width = min(max(max_length + 2, 12), 60)
        output = BytesIO()
        workbook.save(output)
        data = output.getvalue()
        mime_type = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    else:
        normalized_kind = "csv"
        stem = _clean_title(title, "Generated data")
        filename = f"{stem}.csv"
        output = StringIO(newline="")
        writer = csv.writer(output)
        writer.writerows(_normalize_rows(rows))
        data = output.getvalue().encode("utf-8-sig")
        mime_type = "text/csv"

    path = directory / f"{file_id}-{filename}"
    path.write_bytes(data)
    return {
        "id": file_id,
        "name": filename,
        "kind": normalized_kind,
        "mimeType": mime_type,
        "sizeBytes": len(data),
        "createdAt": "now",
        "downloadPath": f"/api/files/{file_id}/download",
    }


def list_generated_files(data_dir: Path) -> list[dict[str, Any]]:
    directory = ensure_generated_dir(data_dir)
    records: list[dict[str, Any]] = []
    for path in sorted(directory.iterdir(), key=lambda item: item.stat().st_mtime, reverse=True):
        if not path.is_file():
            continue
        parts = path.name.split("-", 1)
        if len(parts) != 2:
            continue
        file_id, name = parts
        suffix = path.suffix.lower()
        kind = "excel" if suffix == ".xlsx" else "word" if suffix == ".docx" else "csv"
        mime_type = (
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            if suffix == ".xlsx"
            else "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            if suffix == ".docx"
            else "text/csv"
        )
        records.append({
            "id": file_id,
            "name": name,
            "kind": kind,
            "mimeType": mime_type,
            "sizeBytes": path.stat().st_size,
            "createdAt": "now",
            "downloadPath": f"/api/files/{file_id}/download",
        })
    return records


def find_generated_file(data_dir: Path, file_id: str) -> Path | None:
    directory = ensure_generated_dir(data_dir)
    for path in directory.iterdir():
        if path.is_file() and path.name.startswith(f"{file_id}-"):
            return path
    return None
