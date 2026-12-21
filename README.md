# NextGen — Real-Time AI Voice Assistant with RAG

NextGen is a full-stack real-time speech-to-speech AI assistant combining **Gemini Live** bidirectional audio streaming, **General AI** text chat, and **Document AI** Retrieval-Augmented Generation (RAG) for PDF, DOCX, and TXT files.

## Architecture & Folder Structure

```text
.
├── index.html                  # App entry HTML & typography
├── metadata.json               # AI Studio permissions & capabilities
├── package.json                # React/Vite frontend dependencies & scripts
├── requirements.txt            # Python backend dependencies
├── server.py                   # Python/FastAPI application entry point
├── backend/
│   ├── audio.py                # PCM16 audio validation & RMS utilities
│   ├── chat.py                 # Streamed Gemini text assistant
│   ├── config.py               # Environment, Gemini clients, error formatting
│   ├── live.py                 # Gemini Live WebSocket bridge + live RAG tool
│   ├── main.py                 # FastAPI routes and built frontend hosting
│   └── rag.py                  # PDF/DOCX/TXT extraction, chunking, embeddings, RAG
├── public/
│   └── pcm-worklet.js          # Browser AudioWorklet (16kHz PCM16 capture)
├── src/
│   ├── App.tsx                 # Main NextGen workspace UI
│   ├── index.css               # Tailwind CSS & typography styles
│   ├── audio/
│   │   └── liveVoiceEngine.ts  # Web Audio 16kHz capture + 24kHz playback engine
│   └── components/
│       ├── DocumentPanel.tsx   # Knowledge Base upload & document list
│       ├── MessageContent.tsx  # Safe React markdown & code renderer
│       └── VoiceVisualizer.tsx # Real-time mic & AI speech visualizer
├── .env.example                # Environment variable template
├── run_first_time.bat          # Windows first-time setup script
└── start.bat                   # Windows startup launcher
```

## Capabilities

1. **Live Voice AI (`gemini-4-live`)**:
   - Real-time 16kHz PCM microphone capture via `AudioWorklet` and 24kHz gapless PCM playback.
   - Supports natural interruptions (barge-in), live user/AI transcription, voice selection, and mute/unmute.
   - Automatically invokes the `searchDocuments` tool during voice sessions when you ask about uploaded documents.
2. **General AI Text Chat (`gemini-4-hydrogen`)**:
   - Works independently of Live mode and microphone availability for Python, Data Science, AI/ML, SQL, Mathematics, Technology, and general questions.
3. **Document AI – RAG (`gemini-embedding-2` + `gemini-4-hydrogen`)**:
   - Extracts text from PDF, DOCX, and TXT files, chunks content with overlap, deduplicates by SHA-256 hash, embeds chunks, and retrieves top matches for grounded answers with source citations.

## Windows Local Installation

1. Install **Python 3.11+** and **Node.js 22 LTS** or newer. Node.js is only needed to build the React frontend.
2. Double-click `run_first_time.bat` to create a Python virtual environment, install dependencies, and build the frontend.
3. Set your valid **Google AI Studio Gemini API key** (`GEMINI_API_KEY`) in `.env`.
4. Optional: add fallback model lists:
   - `GEMINI_CHAT_FALLBACK_MODELS="gemini-2.5-flash,gemini-2.5-flash-lite"`
   - `GEMINI_LIVE_FALLBACK_MODELS="gemini-2.5-flash-native-audio-preview"`
   The app automatically retries quota, rate-limit, unavailable, model-not-found, and 5xx failures on the next configured model.
5. Optional Groq text fallback:
   - Create a Groq API key and set `GROQ_API_KEY`.
   - Configure `GROQ_CHAT_MODELS="llama-3.3-70b-versatile,llama-3.1-8b-instant"`.
   - If Gemini chat or document AI is down or exhausted, the app automatically tries Groq.
4. Double-click `start.bat` and open `http://localhost:3000`.

For frontend development with hot reload, start the Python backend with `.venv\Scripts\python.exe server.py`, then run `npm run dev` in a second terminal and open `http://localhost:5173`. Vite proxies API and WebSocket requests to the Python backend.

## API Key Troubleshooting

- If you see `API_KEY_INVALID` or `ACCESS_TOKEN_TYPE_UNSUPPORTED`:
  - In AI Studio, open **Settings > Secrets** and verify `GEMINI_API_KEY` is set to a valid Gemini Developer API key from Google AI Studio (`aistudio.google.com`).
  - If using an `AQ.` key created in Google Cloud Console, verify its **API restrictions** allow **Generative Language API** (`generativelanguage.googleapis.com`).
