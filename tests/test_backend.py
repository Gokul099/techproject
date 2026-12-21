from __future__ import annotations

import base64
import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend.audio import compute_pcm16_rms, is_valid_pcm_base64
from backend import config
from backend.main import app
from backend import rag
from backend.rag import chunk_text, generate_embeddings, sanitize_filename


class ConfigTests(unittest.TestCase):
    def test_get_live_ai_client_initializes_missing_client(self) -> None:
        fake_client = object()
        with (
            patch("backend.config.get_ai_client"),
            patch("backend.config._live_ai_client", None),
            patch("backend.config.require_api_key", return_value="test-key"),
            patch("backend.config.genai.Client", return_value=fake_client),
        ):
            self.assertIs(config.get_live_ai_client(), fake_client)


class RagHelpersTests(unittest.TestCase):
    def test_chunk_text_overlaps_adjacent_chunks(self) -> None:
        chunks = chunk_text("a" * 1500)

        self.assertEqual(len(chunks), 2)
        self.assertEqual(chunks[0][-180:], chunks[1][:180])

    def test_sanitize_filename_handles_windows_and_posix_paths(self) -> None:
        self.assertEqual(sanitize_filename(r"..\reports\summary.txt"), "summary.txt")
        self.assertEqual(sanitize_filename("/tmp/report.txt"), "report.txt")

    def test_audio_validation_and_rms(self) -> None:
        pcm = (16384).to_bytes(2, "little", signed=True) + (-16384).to_bytes(
            2, "little", signed=True
        )
        encoded = base64.b64encode(pcm).decode("ascii")

        self.assertTrue(is_valid_pcm_base64(encoded))
        self.assertAlmostEqual(compute_pcm16_rms(encoded), 0.5)
        self.assertFalse(is_valid_pcm_base64("not base64!"))


class EmbeddingTests(unittest.IsolatedAsyncioTestCase):
    async def test_embedding_2_requests_one_vector_per_input(self) -> None:
        class FakeModels:
            def __init__(self) -> None:
                self.contents: list[object] = []
                self.models: list[str] = []

            async def embed_content(self, *, model: str, contents: object) -> object:
                self.models.append(model)
                self.contents.append(contents)
                return SimpleNamespace(embeddings=[SimpleNamespace(values=[1.0, 0.0])])

        fake_models = FakeModels()
        fake_client = SimpleNamespace(aio=SimpleNamespace(models=fake_models))
        with (
            patch("backend.rag.app_config", SimpleNamespace(embed_model="gemini-embedding-2")),
            patch("backend.rag.get_ai_client", return_value=fake_client),
        ):
            vectors = await generate_embeddings(["first chunk", "second chunk"])

        self.assertEqual(fake_models.contents, ["first chunk", "second chunk"])
        self.assertEqual(fake_models.models, ["gemini-embedding-2", "gemini-embedding-2"])
        self.assertEqual(vectors, [[1.0, 0.0], [1.0, 0.0]])

    async def test_embedding_2_runs_concurrently_and_preserves_input_order(self) -> None:
        class FakeModels:
            def __init__(self) -> None:
                self.contents: list[object] = []
                self.all_started = asyncio.Event()

            async def embed_content(self, *, model: str, contents: object) -> object:
                self.contents.append(contents)
                if len(self.contents) == 3:
                    self.all_started.set()
                await asyncio.wait_for(self.all_started.wait(), timeout=5)
                values = {
                    "first chunk": [1.0, 0.0],
                    "second chunk": [0.0, 1.0],
                    "third chunk": [1.0, 1.0],
                }[str(contents)]
                return SimpleNamespace(embeddings=[SimpleNamespace(values=values)])

        fake_models = FakeModels()
        fake_client = SimpleNamespace(aio=SimpleNamespace(models=fake_models))
        with (
            patch("backend.rag.app_config", SimpleNamespace(embed_model="gemini-embedding-2")),
            patch("backend.rag.get_ai_client", return_value=fake_client),
        ):
            vectors = await generate_embeddings(["first chunk", "second chunk", "third chunk"])

        self.assertCountEqual(
            fake_models.contents,
            ["first chunk", "second chunk", "third chunk"],
        )
        self.assertEqual(vectors, [[1.0, 0.0], [0.0, 1.0], [1.0, 1.0]])

    async def test_legacy_embedding_model_batches_inputs(self) -> None:
        class FakeModels:
            def __init__(self) -> None:
                self.contents: list[object] = []
                self.models: list[str] = []

            async def embed_content(self, *, model: str, contents: object) -> object:
                self.models.append(model)
                self.contents.append(contents)
                return SimpleNamespace(
                    embeddings=[
                        SimpleNamespace(values=[1.0, 0.0])
                        for _ in contents
                    ]
                )

        fake_models = FakeModels()
        fake_client = SimpleNamespace(aio=SimpleNamespace(models=fake_models))
        with (
            patch("backend.rag.app_config", SimpleNamespace(embed_model="gemini-embedding-001")),
            patch("backend.rag.get_ai_client", return_value=fake_client),
        ):
            vectors = await generate_embeddings(["first chunk", "second chunk"])

        self.assertEqual(fake_models.contents, [["first chunk", "second chunk"]])
        self.assertEqual(fake_models.models, ["gemini-embedding-001"])
        self.assertEqual(len(vectors), 2)

    async def test_index_persists_chunks_and_deduplicates_content(self) -> None:
        class FakeModels:
            async def embed_content(self, **_: object) -> object:
                return SimpleNamespace(embeddings=[SimpleNamespace(values=[1.0, 0.0])])

        fake_client = SimpleNamespace(aio=SimpleNamespace(models=FakeModels()))
        previous_documents = rag._documents
        previous_chunks = rag._chunks
        previous_loaded = rag._index_loaded
        with tempfile.TemporaryDirectory() as temporary_directory:
            index_file = Path(temporary_directory) / "rag-index.json"
            rag._documents = []
            rag._chunks = []
            rag._index_loaded = True
            try:
                with (
                    patch(
                        "backend.rag.app_config",
                        SimpleNamespace(
                            embed_model="gemini-embedding-2",
                            data_dir=Path(temporary_directory),
                        ),
                    ),
                    patch("backend.rag.INDEX_FILE", index_file),
                    patch("backend.rag.get_ai_client", return_value=fake_client),
                ):
                    data = b"This is a readable document body."
                    indexed = await rag.index_document(data, "notes.txt", "text/plain")
                    duplicate = await rag.index_document(data, "notes.txt", "text/plain")
                    retrieved = await rag.retrieve_relevant_chunks("document")
                    persisted = json.loads(index_file.read_text(encoding="utf-8"))
            finally:
                rag._documents = previous_documents
                rag._chunks = previous_chunks
                rag._index_loaded = previous_loaded

        self.assertFalse(indexed["deduplicated"])
        self.assertTrue(duplicate["deduplicated"])
        self.assertEqual(persisted["documents"][0]["name"], "notes.txt")
        self.assertEqual(persisted["chunks"][0]["embedding"], [1.0, 0.0])
        self.assertEqual(retrieved[0]["score"], 1.0)


class ApiTests(unittest.TestCase):
    def test_create_file_rows_schema_avoids_nested_arrays(self) -> None:
        from backend.live import CREATE_FILE_DECLARATION

        rows_schema = CREATE_FILE_DECLARATION["parameters"]["properties"]["rows"]
        self.assertEqual(rows_schema["type"], "STRING")
        self.assertNotIn("items", rows_schema)

    def test_general_chat_falls_back_to_secondary_model(self) -> None:
        attempted_models: list[str] = []

        class FakeModels:
            async def generate_content_stream(self, **kwargs: object) -> object:
                model = str(kwargs.get("model"))
                attempted_models.append(model)
                if model == "gemini-primary":
                    raise RuntimeError("429 RESOURCE_EXHAUSTED")

                async def chunks():
                    yield SimpleNamespace(text="Fallback response")

                return chunks()

        fake_client = SimpleNamespace(aio=SimpleNamespace(models=FakeModels()))
        with (
            patch(
                "backend.chat.app_config",
                SimpleNamespace(
                    chat_fallback_models=("gemini-primary", "gemini-backup"),
                ),
            ),
            patch("backend.chat.get_ai_client", return_value=fake_client),
        ):
            async def run():
                import backend.chat as chat
                chunks = [chunk async for chunk in chat.stream_general_assistant("Hello")]
                return "".join(chunks)

            result = asyncio.run(run())

        self.assertEqual(result, "Fallback response")
        self.assertEqual(
            attempted_models,
            ["gemini-primary", "gemini-primary", "gemini-primary", "gemini-backup"],
        )

    def test_health_and_invalid_chat_contracts(self) -> None:
        with TestClient(app) as client:
            health = client.get("/api/health")
            invalid_chat = client.post("/api/chat", json={"message": " "})

        self.assertEqual(health.status_code, 200)
        self.assertEqual(health.json()["status"], "ok")
        self.assertEqual(invalid_chat.status_code, 400)
        self.assertEqual(invalid_chat.json()["code"], "INVALID_INPUT")

    def test_general_chat_streams_ndjson(self) -> None:
        class FakeModels:
            async def generate_content_stream(self, **_: object) -> object:
                async def chunks():
                    yield SimpleNamespace(text="Hello ")
                    yield SimpleNamespace(text="there.")

                return chunks()

        fake_client = SimpleNamespace(aio=SimpleNamespace(models=FakeModels()))
        with patch("backend.chat.get_ai_client", return_value=fake_client):
            with TestClient(app) as client:
                response = client.post("/api/chat", json={"message": "Hi"})

        events = [json.loads(line) for line in response.text.splitlines()]
        self.assertEqual(response.status_code, 200)
        self.assertEqual("".join(item.get("text", "") for item in events), "Hello there.")
        self.assertEqual(events[-1], {"done": True})

    def test_live_websocket_connects_and_stops_cleanly(self) -> None:
        captured_config: dict[str, object] = {}
        realtime_inputs: list[dict[str, object]] = []

        class FakeSession:
            async def receive(self):
                await asyncio.Event().wait()
                yield SimpleNamespace()

            async def send_realtime_input(self, **_: object) -> None:
                realtime_inputs.append(_)

            async def send_context_update(self, **_: object) -> None:
                return None

            async def send_tool_response(self, **_: object) -> None:
                return None

        class FakeConnection:
            async def __aenter__(self) -> FakeSession:
                return FakeSession()

            async def __aexit__(self, *_: object) -> None:
                return None

        class FakeLive:
            def connect(self, **kwargs: object) -> FakeConnection:
                config = kwargs.get("config")
                if isinstance(config, dict):
                    captured_config.update(config)
                return FakeConnection()

        fake_client = SimpleNamespace(aio=SimpleNamespace(live=FakeLive()))
        with (
            patch("backend.live.is_api_key_configured", return_value=True),
            patch("backend.live.get_live_ai_client", return_value=fake_client),
            patch("backend.live.build_live_system_instruction", return_value="system instruction"),
        ):
            with TestClient(app) as client:
                with client.websocket_connect("/ws/live?voice=unsupported") as websocket:
                    self.assertEqual(websocket.receive_json()["status"], "connecting")
                    connected = websocket.receive_json()
                    self.assertEqual(connected["status"], "connected")
                    self.assertEqual(connected["voice"], "Zephyr")
                    websocket.send_json({"type": "audio_stream_end"})
                    websocket.send_json({"type": "stop"})
                    self.assertEqual(websocket.receive_json()["status"], "disconnected")

        self.assertEqual(realtime_inputs, [{"audio_stream_end": True}])
        self.assertEqual(
            captured_config["realtime_input_config"],
            {
                "automatic_activity_detection": {
                    "disabled": False,
                    "end_of_speech_sensitivity": "END_SENSITIVITY_HIGH",
                    "silence_duration_ms": 700,
                }
            },
        )

    def test_live_websocket_stays_connected_across_completed_turns(self) -> None:
        realtime_inputs: list[dict[str, object]] = []
        first_prompt = asyncio.Event()
        second_prompt = asyncio.Event()

        def server_message(
            *,
            output_text: str | None = None,
            turn_complete: bool = False,
        ) -> SimpleNamespace:
            return SimpleNamespace(
                server_content=SimpleNamespace(
                    input_transcription=None,
                    output_transcription=(
                        SimpleNamespace(text=output_text) if output_text else None
                    ),
                    model_turn=None,
                    interrupted=False,
                    turn_complete=turn_complete,
                ),
                tool_call=None,
            )

        class FakeSession:
            def __init__(self) -> None:
                self.receive_calls = 0

            async def receive(self):
                self.receive_calls += 1
                if self.receive_calls == 1:
                    await first_prompt.wait()
                    yield server_message(turn_complete=True)
                    return
                if self.receive_calls == 2:
                    await second_prompt.wait()
                    yield server_message(output_text="Second response")
                    yield server_message(turn_complete=True)
                    return
                await asyncio.Event().wait()
                yield server_message()

            async def send_realtime_input(self, **payload: object) -> None:
                realtime_inputs.append(payload)
                if payload.get("text") == "first question":
                    first_prompt.set()
                if payload.get("text") == "second question":
                    second_prompt.set()

            async def send_context_update(self, **_: object) -> None:
                return None

            async def send_tool_response(self, **_: object) -> None:
                return None

        fake_session = FakeSession()

        class FakeConnection:
            async def __aenter__(self) -> FakeSession:
                return fake_session

            async def __aexit__(self, *_: object) -> None:
                return None

        class FakeLive:
            def connect(self, **_: object) -> FakeConnection:
                return FakeConnection()

        fake_client = SimpleNamespace(aio=SimpleNamespace(live=FakeLive()))
        with (
            patch("backend.live.is_api_key_configured", return_value=True),
            patch("backend.live.get_live_ai_client", return_value=fake_client),
            patch("backend.live.build_live_system_instruction", return_value="system instruction"),
        ):
            with TestClient(app) as client:
                with client.websocket_connect("/ws/live") as websocket:
                    self.assertEqual(websocket.receive_json()["status"], "connecting")
                    self.assertEqual(websocket.receive_json()["status"], "connected")
                    websocket.send_json({"type": "text", "text": "first question"})
                    self.assertEqual(websocket.receive_json(), {"type": "turn_complete"})
                    websocket.send_json({"type": "text", "text": "second question"})
                    self.assertEqual(
                        websocket.receive_json(),
                        {"type": "output_transcript", "text": "Second response"},
                    )
                    self.assertEqual(websocket.receive_json(), {"type": "turn_complete"})
                    websocket.send_json({"type": "stop"})
                    self.assertEqual(websocket.receive_json()["status"], "disconnected")

        self.assertEqual(
            realtime_inputs,
            [{"text": "first question"}, {"text": "second question"}],
        )


if __name__ == "__main__":
    unittest.main()
