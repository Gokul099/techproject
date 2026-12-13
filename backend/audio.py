from __future__ import annotations

import base64
import binascii
import math
import re

INPUT_SAMPLE_RATE = 16_000
OUTPUT_SAMPLE_RATE = 24_000
INPUT_MIME_TYPE = "audio/pcm;rate=16000"
MAX_CHUNK_BYTES = 128 * 1024
_BASE64_PATTERN = re.compile(r"^[A-Za-z0-9+/=]+$")


def decode_pcm_base64(data: object) -> bytes | None:
    if not isinstance(data, str) or not data:
        return None
    if len(data) > MAX_CHUNK_BYTES * 2 or not _BASE64_PATTERN.fullmatch(data):
        return None
    try:
        decoded = base64.b64decode(data, validate=True)
    except (binascii.Error, ValueError):
        return None
    return decoded if len(decoded) <= MAX_CHUNK_BYTES else None


def is_valid_pcm_base64(data: object) -> bool:
    return decode_pcm_base64(data) is not None


def compute_pcm16_rms(base64_pcm: str) -> float:
    pcm = decode_pcm_base64(base64_pcm)
    if not pcm:
        return 0.0
    sample_count = len(pcm) // 2
    if sample_count == 0:
        return 0.0
    sum_squares = 0.0
    for offset in range(0, sample_count * 2, 2):
        sample = int.from_bytes(pcm[offset : offset + 2], byteorder="little", signed=True) / 32768
        sum_squares += sample * sample
    return min(1.0, math.sqrt(sum_squares / sample_count))
