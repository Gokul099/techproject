import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  Eraser,
  FolderOpen,
  Loader2,
  Mic,
  MicOff,
  PhoneOff,
  Radio,
  Send,
  Sparkles,
  Volume2,
  X,
} from 'lucide-react';
import {
  LiveVoiceEngine,
  type LiveSessionState,
  type LiveSourceItem,
  type MicState,
} from './audio/liveVoiceEngine';
import { DocumentPanel, type UploadedDocumentItem } from './components/DocumentPanel';
import { MessageContent } from './components/MessageContent';
import { VoiceVisualizer } from './components/VoiceVisualizer';

type ChatMode = 'general' | 'document';

interface ConversationMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  channel: 'text' | 'voice';
  mode: ChatMode | 'live';
  timestamp: string;
  sources?: LiveSourceItem[];
  isStreaming?: boolean;
}

interface HealthInfo {
  apiKeyConfigured: boolean;
  models: {
    chat: string;
    live: string;
    embed: string;
  };
  maxUploadMb: number;
  documentCount: number;
}

const VOICE_OPTIONS = [
  { id: 'Zephyr', label: 'Zephyr' },
  { id: 'Puck', label: 'Puck' },
  { id: 'Kore', label: 'Kore' },
  { id: 'Charon', label: 'Charon' },
  { id: 'Fenrir', label: 'Fenrir' },
  { id: 'Aoede', label: 'Aoede' },
];

const STATUS_DISPLAY: Record<LiveSessionState, { label: string; dotClass: string; textClass: string }> = {
  disconnected: { label: 'Disconnected', dotClass: 'bg-slate-500', textClass: 'text-slate-400' },
  connecting: { label: 'Connecting', dotClass: 'bg-amber-400 animate-pulse', textClass: 'text-amber-300' },
  connected: { label: 'Connected', dotClass: 'bg-cyan-400', textClass: 'text-cyan-300' },
  listening: { label: 'Listening', dotClass: 'bg-cyan-400 animate-pulse', textClass: 'text-cyan-300' },
  speaking: { label: 'AI Speaking', dotClass: 'bg-sky-400 animate-pulse', textClass: 'text-sky-300' },
  error: { label: 'Error', dotClass: 'bg-rose-500', textClass: 'text-rose-400' },
};

const MIC_DISPLAY: Record<MicState, string> = {
  idle: 'Microphone standby',
  requesting: 'Requesting permission',
  active: 'Microphone active',
  muted: 'Microphone muted',
  denied: 'Permission denied',
  unavailable: 'Microphone unavailable',
};

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export default function App() {
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [chatMode, setChatMode] = useState<ChatMode>('general');
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [inputText, setInputText] = useState('');
  const [isSendingText, setIsSendingText] = useState(false);
  const [textError, setTextError] = useState<string | null>(null);

  const [documents, setDocuments] = useState<UploadedDocumentItem[]>([]);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadStatusText, setUploadStatusText] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [mobileDocsOpen, setMobileDocsOpen] = useState(false);

  const [liveStatus, setLiveStatus] = useState<LiveSessionState>('disconnected');
  const [micState, setMicState] = useState<MicState>('idle');
  const [isMuted, setIsMuted] = useState(false);
  const [selectedVoice, setSelectedVoice] = useState('Zephyr');
  const [audioLevels, setAudioLevels] = useState({ mic: 0, ai: 0 });
  const [liveError, setLiveError] = useState<string | null>(null);

  const engineRef = useRef<LiveVoiceEngine | null>(null);
  const chatBottomRef = useRef<HTMLDivElement | null>(null);
  const activeVoiceMsgIdsRef = useRef<{ user: string | null; assistant: string | null }>({
    user: null,
    assistant: null,
  });
  const pendingLiveSourcesRef = useRef<LiveSourceItem[]>([]);

  const fetchInitialData = useCallback(async () => {
    try {
      const [healthRes, docsRes] = await Promise.all([
        fetch('/api/health'),
        fetch('/api/documents'),
      ]);
      if (healthRes.ok) {
        const healthData = (await healthRes.json()) as HealthInfo;
        setHealth(healthData);
      }
      if (docsRes.ok) {
        const docsData = (await docsRes.json()) as { documents: UploadedDocumentItem[] };
        setDocuments(docsData.documents || []);
      }
    } catch {
      // ignore initial offline probe error; user actions surface specific errors
    }
  }, []);

  useEffect(() => {
    void fetchInitialData();
  }, [fetchInitialData]);

  useEffect(() => {
    chatBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isSendingText]);

  useEffect(() => {
    return () => {
      if (engineRef.current) {
        void engineRef.current.stop();
        engineRef.current = null;
      }
    };
  }, []);

  const appendOrUpdateLiveTranscript = useCallback(
    (role: 'user' | 'assistant', chunk: string) => {
      const cleanChunk = chunk;
      if (!cleanChunk) return;

      setMessages((prev) => {
        const existingId = activeVoiceMsgIdsRef.current[role];
        if (existingId) {
          const idx = prev.findIndex((m) => m.id === existingId);
          if (idx !== -1) {
            const updated = [...prev];
            const current = updated[idx];
            const needsSpace =
              current.content.length > 0 &&
              !current.content.endsWith(' ') &&
              !cleanChunk.startsWith(' ') &&
              !/^[.,!?;:']/.test(cleanChunk);
            const mergedSources =
              role === 'assistant' && pendingLiveSourcesRef.current.length > 0
                ? pendingLiveSourcesRef.current
                : current.sources;
            if (role === 'assistant' && pendingLiveSourcesRef.current.length > 0) {
              pendingLiveSourcesRef.current = [];
            }
            updated[idx] = {
              ...current,
              content: `${current.content}${needsSpace ? ' ' : ''}${cleanChunk}`,
              sources: mergedSources,
            };
            return updated;
          }
        }

        // When assistant starts speaking, finalize the previous user voice turn ID
        if (role === 'assistant') {
          activeVoiceMsgIdsRef.current.user = null;
        } else {
          activeVoiceMsgIdsRef.current.assistant = null;
        }

        const newId = `voice-${role}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        activeVoiceMsgIdsRef.current[role] = newId;
        const attachedSources =
          role === 'assistant' && pendingLiveSourcesRef.current.length > 0
            ? [...pendingLiveSourcesRef.current]
            : undefined;
        if (role === 'assistant') {
          pendingLiveSourcesRef.current = [];
        }

        return [
          ...prev,
          {
            id: newId,
            role,
            content: cleanChunk.trimStart(),
            channel: 'voice',
            mode: 'live',
            timestamp: new Date().toISOString(),
            sources: attachedSources,
            isStreaming: true,
          },
        ];
      });
    },
    []
  );

  const finalizeLiveTurn = useCallback(() => {
    const { user, assistant } = activeVoiceMsgIdsRef.current;
    if (user || assistant) {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === user || m.id === assistant ? { ...m, isStreaming: false } : m
        )
      );
    }
    activeVoiceMsgIdsRef.current = { user: null, assistant: null };
  }, []);

  const handleStartLive = async () => {
    setLiveError(null);
    setIsMuted(false);

    if (engineRef.current) {
      await engineRef.current.stop();
      engineRef.current = null;
    }

    const engine = new LiveVoiceEngine({
      onStatusChange: (status) => {
        setLiveStatus(status);
        if (status === 'disconnected') {
          finalizeLiveTurn();
          setAudioLevels({ mic: 0, ai: 0 });
        }
      },
      onMicStateChange: (nextMic) => {
        setMicState(nextMic);
      },
      onAudioLevel: (mic, ai) => {
        setAudioLevels({ mic, ai });
      },
      onInputTranscript: (text) => {
        appendOrUpdateLiveTranscript('user', text);
      },
      onOutputTranscript: (text) => {
        appendOrUpdateLiveTranscript('assistant', text);
      },
      onTurnComplete: () => {
        finalizeLiveTurn();
      },
      onToolCall: (_name, _query, sources) => {
        if (sources.length > 0) {
          pendingLiveSourcesRef.current = sources;
        }
      },
      onError: (msg) => {
        setLiveError(msg);
        finalizeLiveTurn();
      },
    });

    engineRef.current = engine;
    await engine.start(selectedVoice);
  };

  const handleStopLive = async () => {
    if (engineRef.current) {
      await engineRef.current.stop();
      engineRef.current = null;
    }
    setLiveStatus('disconnected');
    setMicState('idle');
    setIsMuted(false);
    setAudioLevels({ mic: 0, ai: 0 });
    finalizeLiveTurn();
  };

  const handleToggleMute = () => {
    if (!engineRef.current) return;
    const nextMuted = !isMuted;
    setIsMuted(nextMuted);
    engineRef.current.setMuted(nextMuted);
  };

  const isLiveActive =
    liveStatus === 'connecting' ||
    liveStatus === 'connected' ||
    liveStatus === 'listening' ||
    liveStatus === 'speaking';

  const handleSendText = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const trimmed = inputText.trim();
    if (!trimmed || isSendingText) return;

    setTextError(null);
    setInputText('');

    const userMsg: ConversationMessage = {
      id: `txt-user-${Date.now()}`,
      role: 'user',
      content: trimmed,
      channel: 'text',
      mode: chatMode,
      timestamp: new Date().toISOString(),
    };

    const nextMessages = [...messages, userMsg];
    setMessages(nextMessages);
    setIsSendingText(true);

    try {
      const historyPayload = nextMessages
        .filter((m) => m.mode === chatMode || m.mode === 'live')
        .slice(-12)
        .map((m) => ({ role: m.role, content: m.content }));

      if (chatMode === 'document') {
        const res = await fetch('/api/rag/query', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            question: trimmed,
            history: historyPayload.slice(0, -1),
          }),
        });
        const data = (await res.json()) as {
          answer?: string;
          sources?: LiveSourceItem[];
          error?: string;
        };

        if (!res.ok) {
          throw new Error(data.error || 'Document query failed.');
        }

        setMessages((prev) => [
          ...prev,
          {
            id: `txt-ai-${Date.now()}`,
            role: 'assistant',
            content: data.answer || '',
            channel: 'text',
            mode: 'document',
            timestamp: new Date().toISOString(),
            sources: data.sources,
          },
        ]);
      } else {
        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: trimmed,
            history: historyPayload.slice(0, -1),
          }),
        });
        if (!res.ok) {
          const data = (await res.json()) as { error?: string };
          throw new Error(data.error || 'Failed to generate AI response.');
        }

        if (!res.body) {
          throw new Error('The server did not provide a streaming response.');
        }

        const assistantId = `txt-ai-${Date.now()}`;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let answer = '';
        let completed = false;

        const processLine = (line: string) => {
          if (!line.trim()) return;
          const parsed = JSON.parse(line) as { text?: unknown; error?: unknown; done?: unknown };
          if (typeof parsed.error === 'string') {
            throw new Error(parsed.error);
          }
          if (typeof parsed.text === 'string' && parsed.text) {
            answer += parsed.text;
            setMessages((prev) => {
              const existingIndex = prev.findIndex((message) => message.id === assistantId);
              const assistantMessage: ConversationMessage = {
                id: assistantId,
                role: 'assistant',
                content: answer,
                channel: 'text',
                mode: 'general',
                timestamp: new Date().toISOString(),
                isStreaming: true,
              };

              if (existingIndex === -1) return [...prev, assistantMessage];
              const updated = [...prev];
              updated[existingIndex] = assistantMessage;
              return updated;
            });
          }
          if (parsed.done === true) completed = true;
        };

        while (true) {
          const { value, done } = await reader.read();
          buffer += decoder.decode(value, { stream: !done });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) processLine(line);
          if (done) break;
        }
        if (buffer.trim()) processLine(buffer);
        if (!completed || !answer.trim()) {
          throw new Error('The text response ended before it was complete.');
        }

        setMessages((prev) =>
          prev.map((message) =>
            message.id === assistantId ? { ...message, isStreaming: false } : message
          )
        );
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Request failed.';
      setTextError(errorMsg);
    } finally {
      setIsSendingText(false);
    }
  };

  const handleUploadFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    setUploadError(null);
    setIsUploading(true);

    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        setUploadStatusText(`Processing ${file.name} (${i + 1}/${files.length})...`);
        const formData = new FormData();
        formData.append('file', file);

        const res = await fetch('/api/documents/upload', {
          method: 'POST',
          body: formData,
        });

        const data = (await res.json()) as {
          document?: UploadedDocumentItem;
          deduplicated?: boolean;
          error?: string;
        };

        if (!res.ok) {
          throw new Error(data.error || `Failed to upload ${file.name}`);
        }

        if (data.document) {
          setDocuments((prev) => {
            const exists = prev.some((d) => d.id === data.document!.id);
            return exists ? prev : [data.document!, ...prev];
          });
          setUploadStatusText(
            data.deduplicated
              ? `"${data.document.name}" is already indexed.`
              : `Indexed "${data.document.name}" (${data.document.chunkCount} chunks).`
          );
        }
      }
      setTimeout(() => setUploadStatusText(null), 4000);
    } catch (err) {
      setUploadStatusText(null);
      setUploadError(err instanceof Error ? err.message : 'Document upload failed.');
    } finally {
      setIsUploading(false);
    }
  };

  const handleDeleteDocument = async (docId: string) => {
    setUploadError(null);
    try {
      const res = await fetch(`/api/documents/${encodeURIComponent(docId)}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const data = (await res.json()) as { error?: string };
        throw new Error(data.error || 'Failed to delete document.');
      }
      setDocuments((prev) => prev.filter((d) => d.id !== docId));
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Failed to delete document.');
    }
  };

  const handleClearDocuments = async () => {
    setUploadError(null);
    try {
      const res = await fetch('/api/documents', { method: 'DELETE' });
      if (!res.ok) {
        const data = (await res.json()) as { error?: string };
        throw new Error(data.error || 'Failed to clear documents.');
      }
      setDocuments([]);
      setUploadStatusText('Knowledge base cleared.');
      setTimeout(() => setUploadStatusText(null), 3000);
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Failed to clear documents.');
    }
  };

  const handleClearConversation = () => {
    setMessages([]);
    setTextError(null);
    activeVoiceMsgIdsRef.current = { user: null, assistant: null };
  };

  const statusMeta = STATUS_DISPLAY[liveStatus];

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[#090D16] text-slate-100">
      {/* Top Bar Contract: Brand wordmark — Nav links — 1 Primary Action */}
      <header className="flex h-16 shrink-0 items-center justify-between gap-8 border-b border-slate-800/80 bg-[#0B101B] px-5 lg:px-7">
        <a
          href="#workspace"
          className="font-display flex items-center gap-2.5 text-lg font-bold tracking-tight text-slate-50 whitespace-nowrap shrink-0"
        >
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-cyan-400 to-blue-600 text-slate-950">
            <Radio className="h-4 w-4 stroke-[2.4]" />
          </span>
          <span>NextGen</span>
        </a>

        <nav className="hidden md:flex items-center gap-7 text-sm font-medium text-slate-400">
          <a
            href="#workspace"
            className="transition-colors hover:text-slate-100 whitespace-nowrap shrink-0"
          >
            Workspace
          </a>
          <a
            href="#voice-stage"
            className="transition-colors hover:text-slate-100 whitespace-nowrap shrink-0"
          >
            Live Voice
          </a>
          <a
            href="#knowledge-base"
            onClick={(e) => {
              if (window.innerWidth < 1024) {
                e.preventDefault();
                setMobileDocsOpen(true);
              }
            }}
            className="transition-colors hover:text-slate-100 whitespace-nowrap shrink-0"
          >
            Knowledge Base
          </a>
        </nav>

        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => setMobileDocsOpen(true)}
            className="inline-flex lg:hidden items-center gap-2 rounded-lg border border-slate-700/80 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:border-slate-600 whitespace-nowrap shrink-0"
          >
            <FolderOpen className="h-4 w-4 text-cyan-400" />
            <span>Docs ({documents.length})</span>
          </button>

          {isLiveActive ? (
            <button
              type="button"
              onClick={handleStopLive}
              className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-rose-500 whitespace-nowrap shrink-0"
            >
              <PhoneOff className="h-3.5 w-3.5" />
              <span>Stop Live</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={handleStartLive}
              className="inline-flex items-center gap-2 rounded-lg bg-gradient-to-r from-cyan-500 to-blue-600 px-4 py-2 text-xs font-semibold text-slate-950 transition-opacity hover:opacity-95 whitespace-nowrap shrink-0"
            >
              <Mic className="h-3.5 w-3.5" />
              <span>Start Live</span>
            </button>
          )}
        </div>
      </header>

      {/* Main 2-Column Workspace */}
      <div id="workspace" className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[1fr_340px]">
        {/* Left/Center: Voice Engine Strip + Mode Toolbar + Conversation + Composer */}
        <main className="flex min-h-0 flex-col bg-[#090D16]">
          {/* Missing API Key Banner (explicit server check, never faked) */}
          {health && !health.apiKeyConfigured && (
            <div
              role="alert"
              className="flex items-center gap-3 border-b border-rose-500/30 bg-rose-500/10 px-5 py-2.5 text-xs text-rose-200"
            >
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
              <span>
                GEMINI_API_KEY is not configured on the server. Add it in Settings &gt; Secrets or your root .env file to enable Live Voice, General AI, and Document RAG.
              </span>
            </div>
          )}

          {/* Live Voice Control & Status Stage */}
          <section
            id="voice-stage"
            className="border-b border-slate-800/80 bg-[#0C1220] px-5 py-3.5 lg:px-7"
          >
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-5">
                <div className="flex items-center gap-2.5">
                  <span className={`h-2.5 w-2.5 rounded-full ${statusMeta.dotClass}`} />
                  <div>
                    <p className={`text-sm font-semibold ${statusMeta.textClass}`}>
                      {statusMeta.label}
                    </p>
                    <p className="text-xs text-slate-400">
                      {MIC_DISPLAY[micState]}
                    </p>
                  </div>
                </div>

                <div className="hidden sm:block h-8 w-px bg-slate-800" />

                <div className="hidden sm:block w-52 md:w-64">
                  <VoiceVisualizer
                    status={liveStatus}
                    micLevel={audioLevels.mic}
                    aiLevel={audioLevels.ai}
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <label className="flex items-center gap-2 text-xs text-slate-400">
                  <span>Voice</span>
                  <select
                    value={selectedVoice}
                    disabled={isLiveActive}
                    onChange={(e) => setSelectedVoice(e.target.value)}
                    className="rounded-lg border border-slate-700/80 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 focus:border-cyan-500 focus:outline-none disabled:opacity-50"
                  >
                    {VOICE_OPTIONS.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.label}
                      </option>
                    ))}
                  </select>
                </label>

                {isLiveActive && (
                  <button
                    type="button"
                    onClick={handleToggleMute}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                      isMuted
                        ? 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                        : 'border-slate-700/80 bg-slate-900 text-slate-200 hover:border-slate-600'
                    }`}
                  >
                    {isMuted ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5 text-cyan-400" />}
                    <span>{isMuted ? 'Unmute' : 'Mute'}</span>
                  </button>
                )}

                {isLiveActive ? (
                  <button
                    type="button"
                    onClick={handleStopLive}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 transition-colors hover:bg-rose-500/20 whitespace-nowrap shrink-0"
                  >
                    <PhoneOff className="h-3.5 w-3.5" />
                    <span>Stop Live</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleStartLive}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-3 py-1.5 text-xs font-medium text-cyan-300 transition-colors hover:bg-cyan-500/20 whitespace-nowrap shrink-0"
                  >
                    <Volume2 className="h-3.5 w-3.5" />
                    <span>Start Live</span>
                  </button>
                )}
              </div>
            </div>

            {liveError && (
              <div
                role="alert"
                className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2 text-xs text-rose-200"
              >
                <div className="flex items-center gap-2">
                  <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
                  <span>{liveError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setLiveError(null)}
                  className="text-rose-300 hover:text-rose-100"
                  aria-label="Dismiss live error"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </section>

          {/* Mode & Conversation Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 px-5 py-2.5 lg:px-7">
            <div className="flex items-center gap-1 rounded-lg bg-slate-900/90 p-1 border border-slate-800/80">
              <button
                type="button"
                onClick={() => setChatMode('general')}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  chatMode === 'general'
                    ? 'bg-gradient-to-r from-cyan-500/20 to-blue-500/20 text-cyan-200 border border-cyan-500/30'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>General AI</span>
              </button>
              <button
                type="button"
                onClick={() => setChatMode('document')}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  chatMode === 'document'
                    ? 'bg-gradient-to-r from-cyan-500/20 to-blue-500/20 text-cyan-200 border border-cyan-500/30'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <BookOpen className="h-3.5 w-3.5" />
                <span>Document AI ({documents.length})</span>
              </button>
            </div>

            <div className="flex items-center gap-4">
              <span className="hidden sm:inline text-xs text-slate-400">
                {chatMode === 'general'
                  ? 'Text answers work independently without Live mode'
                  : 'Answers strictly grounded in uploaded documents'}
              </span>
              <button
                type="button"
                onClick={handleClearConversation}
                disabled={messages.length === 0}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 px-3 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:border-slate-700 hover:text-white disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                <Eraser className="h-3.5 w-3.5" />
                <span>Clear conversation</span>
              </button>
            </div>
          </div>

          {/* Chat Conversation Stream */}
          <div className="flex-1 overflow-y-auto px-5 py-6 lg:px-7">
            {messages.length === 0 ? (
              <div className="mx-auto flex h-full max-w-2xl flex-col items-center justify-center text-center">
                <h1 className="font-display text-2xl font-semibold tracking-tight text-slate-50 sm:text-3xl text-balance">
                  Speak naturally or type any question
                </h1>
                <p className="mt-2.5 max-w-lg text-sm leading-relaxed text-slate-400">
                  Start a Live voice session for real-time speech-to-speech dialogue, ask general questions via text at any time, or upload PDF, DOCX, and TXT files for grounded document Q&A.
                </p>

                <div className="mt-7 grid w-full grid-cols-1 gap-3 sm:grid-cols-3 text-left">
                  <button
                    type="button"
                    onClick={() => {
                      setChatMode('general');
                      setInputText('Explain Python async/await with a concise example.');
                    }}
                    className="rounded-xl border border-slate-800/80 bg-[#0C1220] p-4 transition-colors hover:border-cyan-500/40"
                  >
                    <p className="text-xs font-medium text-cyan-300">General AI</p>
                    <p className="mt-1 text-sm font-medium text-slate-200">
                      Python, SQL, ML, Math &amp; Tech
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => setChatMode('document')}
                    className="rounded-xl border border-slate-800/80 bg-[#0C1220] p-4 transition-colors hover:border-cyan-500/40"
                  >
                    <p className="text-xs font-medium text-cyan-300">Document AI</p>
                    <p className="mt-1 text-sm font-medium text-slate-200">
                      Grounded PDF, DOCX &amp; TXT RAG
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={handleStartLive}
                    className="rounded-xl border border-slate-800/80 bg-[#0C1220] p-4 transition-colors hover:border-cyan-500/40"
                  >
                    <p className="text-xs font-medium text-cyan-300">Live Voice AI</p>
                    <p className="mt-1 text-sm font-medium text-slate-200">
                      Real-time speech with RAG tools
                    </p>
                  </button>
                </div>
              </div>
            ) : (
              <div className="mx-auto flex max-w-3xl flex-col gap-5">
                {messages.map((msg) => {
                  const isUser = msg.role === 'user';
                  const modeLabel =
                    msg.mode === 'live'
                      ? 'Live Voice'
                      : msg.mode === 'document'
                        ? 'Document AI'
                        : 'General AI';

                  return (
                    <div
                      key={msg.id}
                      className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
                    >
                      <div className="mb-1.5 flex items-center gap-2 text-xs text-slate-400">
                        <span className="font-medium text-slate-300">
                          {isUser ? 'You' : 'NextGen'}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{modeLabel}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">{formatTime(msg.timestamp)}</span>
                      </div>

                      <div
                        className={`max-w-[88%] rounded-2xl px-4 py-3 sm:max-w-[80%] ${
                          isUser
                            ? 'bg-gradient-to-br from-cyan-600/25 to-blue-600/25 border border-cyan-500/30 text-slate-100'
                            : 'border border-slate-800/80 bg-[#0E1626] text-slate-200'
                        }`}
                      >
                        {isUser ? (
                          <p className="whitespace-pre-wrap text-[15px] leading-relaxed">{msg.content}</p>
                        ) : (
                          <MessageContent content={msg.content} />
                        )}

                        {msg.sources && msg.sources.length > 0 && (
                          <div className="mt-3 border-t border-slate-800/80 pt-2.5">
                            <p className="text-xs font-medium text-cyan-300">
                              Referenced sources
                            </p>
                            <div className="mt-1.5 space-y-1.5">
                              {msg.sources.slice(0, 3).map((src, idx) => (
                                <div key={`${src.docId}-${src.chunkIndex}-${idx}`} className="text-xs text-slate-400">
                                  <span className="font-medium text-slate-300">{src.docName}</span>
                                  <span className="mx-1.5">·</span>
                                  <span className="font-mono tabular-nums">
                                    Chunk {src.chunkIndex + 1} · {(src.score * 100).toFixed(0)}% match
                                  </span>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}

                {isSendingText && (
                  <div className="flex flex-col items-start">
                    <div className="mb-1.5 flex items-center gap-2 text-xs text-slate-400">
                      <span className="font-medium text-slate-300">NextGen</span>
                      <span aria-hidden="true">·</span>
                      <span>{chatMode === 'document' ? 'Searching documents' : 'Thinking'}</span>
                    </div>
                    <div className="inline-flex items-center gap-2.5 rounded-2xl border border-slate-800/80 bg-[#0E1626] px-4 py-3 text-sm text-slate-300">
                      <Loader2 className="h-4 w-4 animate-spin text-cyan-400" />
                      <span>
                        {chatMode === 'document'
                          ? 'Retrieving document excerpts...'
                          : 'Generating response...'}
                      </span>
                    </div>
                  </div>
                )}

                <div ref={chatBottomRef} />
              </div>
            )}
          </div>

          {/* Text Chat Input Composer (always available without Live session) */}
          <div className="border-t border-slate-800/80 bg-[#0B101B] px-5 py-4 lg:px-7">
            <div className="mx-auto max-w-3xl">
              {textError && (
                <div
                  role="alert"
                  className="mb-3 flex items-center justify-between gap-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2 text-xs text-rose-200"
                >
                  <div className="flex items-center gap-2">
                    <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
                    <span>{textError}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setTextError(null)}
                    className="text-rose-300 hover:text-rose-100"
                    aria-label="Dismiss chat error"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              <form onSubmit={handleSendText} className="flex items-end gap-3">
                <div className="relative flex-1">
                  <textarea
                    rows={1}
                    value={inputText}
                    onChange={(e) => setInputText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        void handleSendText();
                      }
                    }}
                    placeholder={
                      chatMode === 'document'
                        ? 'Ask a question about your uploaded PDF, DOCX, or TXT files...'
                        : 'Ask any question (Python, AI/ML, SQL, Math, General Knowledge)...'
                    }
                    className="w-full resize-none rounded-xl border border-slate-700/80 bg-[#101827] px-4 py-3 text-sm text-slate-100 placeholder-slate-500 focus:border-cyan-500 focus:outline-none"
                  />
                </div>
                <button
                  type="submit"
                  disabled={!inputText.trim() || isSendingText}
                  className="inline-flex h-[46px] items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-600 px-5 text-sm font-semibold text-slate-950 transition-opacity hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap shrink-0"
                >
                  {isSendingText ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Send className="h-4 w-4" />
                  )}
                  <span>Send</span>
                </button>
              </form>
            </div>
          </div>
        </main>

        {/* Desktop Right Sidebar: Knowledge Base */}
        <div className="hidden lg:block min-h-0">
          <DocumentPanel
            documents={documents}
            maxUploadMb={health?.maxUploadMb ?? 20}
            isUploading={isUploading}
            uploadStatusText={uploadStatusText}
            uploadError={uploadError}
            onUploadFiles={handleUploadFiles}
            onDeleteDocument={handleDeleteDocument}
            onClearDocuments={handleClearDocuments}
          />
        </div>
      </div>

      {/* Mobile Knowledge Base Drawer */}
      {mobileDocsOpen && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/60 lg:hidden">
          <div className="relative h-full w-full max-w-sm bg-[#0C1220] shadow-2xl">
            <button
              type="button"
              onClick={() => setMobileDocsOpen(false)}
              aria-label="Close knowledge base drawer"
              className="absolute right-4 top-3.5 z-10 rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
            >
              <X className="h-4 w-4" />
            </button>
            <DocumentPanel
              documents={documents}
              maxUploadMb={health?.maxUploadMb ?? 20}
              isUploading={isUploading}
              uploadStatusText={uploadStatusText}
              uploadError={uploadError}
              onUploadFiles={handleUploadFiles}
              onDeleteDocument={handleDeleteDocument}
              onClearDocuments={handleClearDocuments}
            />
          </div>
        </div>
      )}
    </div>
  );
}
