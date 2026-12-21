export type LiveSessionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'listening'
  | 'speaking'
  | 'error';

export type MicState = 'idle' | 'requesting' | 'active' | 'muted' | 'denied' | 'unavailable';

export interface LiveSourceItem {
  docId: string;
  docName: string;
  chunkIndex: number;
  score: number;
  excerpt: string;
}

export interface LiveCallbacks {
  onStatusChange: (status: LiveSessionState) => void;
  onMicStateChange: (micState: MicState) => void;
  onAudioLevel: (micLevel: number, aiLevel: number) => void;
  onInputTranscript: (text: string) => void;
  onOutputTranscript: (text: string) => void;
  onTurnComplete: () => void;
  onToolCall: (name: string, query: string, sources: LiveSourceItem[]) => void;
  onCreatedFile?: (file: GeneratedFileItem) => void;
  onClap?: () => void;
  onError: (message: string, code?: string) => void;
}

export interface GeneratedFileItem {
  id: string;
  name: string;
  kind: 'document' | 'excel' | 'csv' | string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  downloadPath: string;
}

const SPEECH_RMS_THRESHOLD = 0.01;
const END_OF_SPEECH_SILENCE_MS = 700;

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, i + chunk);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToInt16Array(base64: string): Int16Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer);
}

export class LiveVoiceEngine {
  private ws: WebSocket | null = null;
  private inputCtx: AudioContext | null = null;
  private outputCtx: AudioContext | null = null;
  private outputAnalyser: AnalyserNode | null = null;
  private mediaStream: MediaStream | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextStartTime = 0;
  private isMuted = false;
  private isStopping = false;
  private speechDetected = false;
  private silenceStartedAt: number | null = null;
  private inputStreamEnded = false;
  private currentState: LiveSessionState = 'disconnected';
  private levelAnimFrame: number | null = null;
  private lastMicLevel = 0;
  private clapPeaks: number[] = [];
  private callbacks: LiveCallbacks;

  constructor(callbacks: LiveCallbacks) {
    this.callbacks = callbacks;
  }

  public getState(): LiveSessionState {
    return this.currentState;
  }

  public setMuted(muted: boolean): void {
    this.isMuted = muted;
    if (muted) {
      this.sendAudioStreamEnd();
      this.speechDetected = false;
      this.silenceStartedAt = null;
      this.inputStreamEnded = true;
    } else {
      this.inputStreamEnded = false;
    }
    if (this.mediaStream) {
      for (const track of this.mediaStream.getAudioTracks()) {
        track.enabled = !muted;
      }
    }
    if (this.currentState === 'listening' || this.currentState === 'connected' || this.currentState === 'speaking') {
      this.callbacks.onMicStateChange(muted ? 'muted' : 'active');
    }
  }

  public async start(voiceName = 'Zephyr'): Promise<void> {
    if (this.ws || this.currentState === 'connecting' || this.currentState === 'connected' || this.currentState === 'listening') {
      return;
    }

    this.isStopping = false;
    this.isMuted = false;
    this.speechDetected = false;
    this.silenceStartedAt = null;
    this.inputStreamEnded = false;
    this.setState('connecting');
    this.callbacks.onMicStateChange('requesting');

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.callbacks.onMicStateChange('unavailable');
      this.setState('error');
      this.callbacks.onError('Microphone capture is not supported in this browser or context.', 'MIC_UNAVAILABLE');
      return;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      this.mediaStream = stream;
      this.callbacks.onMicStateChange('active');
    } catch (err) {
      const msg =
        err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')
          ? 'Microphone permission was denied. Allow microphone access in your browser and try again.'
          : 'Unable to access microphone. Check your audio input device.';
      this.callbacks.onMicStateChange('denied');
      this.setState('error');
      this.callbacks.onError(msg, 'MIC_DENIED');
      return;
    }

    try {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.inputCtx = new AudioCtx({ sampleRate: 16000 });
      this.outputCtx = new AudioCtx({ sampleRate: 24000 });

      if (this.inputCtx.state === 'suspended') {
        await this.inputCtx.resume();
      }
      if (this.outputCtx.state === 'suspended') {
        await this.outputCtx.resume();
      }

      this.outputAnalyser = this.outputCtx.createAnalyser();
      this.outputAnalyser.fftSize = 256;
      this.outputAnalyser.connect(this.outputCtx.destination);

      await this.inputCtx.audioWorklet.addModule('/pcm-worklet.js');
      this.sourceNode = this.inputCtx.createMediaStreamSource(stream);
      this.workletNode = new AudioWorkletNode(this.inputCtx, 'pcm-capture-processor');

      const silentGain = this.inputCtx.createGain();
      silentGain.gain.value = 0;
      this.sourceNode.connect(this.workletNode);
      this.workletNode.connect(silentGain);
      silentGain.connect(this.inputCtx.destination);

      this.workletNode.port.onmessage = (event: MessageEvent<{ pcm: ArrayBuffer; rms: number }>) => {
        if (this.isStopping || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        const { pcm, rms } = event.data;
        this.lastMicLevel = this.isMuted ? 0 : rms;

        if (!this.isMuted && rms >= 0.18) {
          const now = performance.now();
          this.clapPeaks = this.clapPeaks.filter((timestamp) => now - timestamp < 1400);
          const lastPeak = this.clapPeaks[this.clapPeaks.length - 1];
          if (!lastPeak || now - lastPeak > 350) {
            this.clapPeaks.push(now);
            if (this.clapPeaks.length >= 2) {
              this.clapPeaks = [];
              this.callbacks.onClap?.();
            }
          }
        }

        if (this.isMuted || !['connected', 'listening', 'speaking'].includes(this.currentState)) return;

        const speechDetected = rms >= SPEECH_RMS_THRESHOLD;
        const now = performance.now();
        let endOfSpeech = false;
        if (speechDetected) {
          this.speechDetected = true;
          this.silenceStartedAt = null;
          this.inputStreamEnded = false;
        } else if (this.speechDetected) {
          this.silenceStartedAt ??= now;
          if (now - this.silenceStartedAt >= END_OF_SPEECH_SILENCE_MS) {
            endOfSpeech = true;
            this.speechDetected = false;
            this.silenceStartedAt = null;
            this.inputStreamEnded = true;
          }
        }

        if (!this.inputStreamEnded || endOfSpeech) {
          this.ws.send(JSON.stringify({ type: 'audio', data: arrayBufferToBase64(pcm) }));
          if (endOfSpeech) this.sendAudioStreamEnd();
        }
      };
    } catch (err) {
      await this.cleanup();
      this.setState('error');
      this.callbacks.onError(
        err instanceof Error ? `Audio pipeline initialization failed: ${err.message}` : 'Audio pipeline failed.',
        'AUDIO_INIT_ERROR'
      );
      return;
    }

    const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProtocol}//${window.location.host}/ws/live?voice=${encodeURIComponent(voiceName)}`;

    try {
      const socket = new WebSocket(wsUrl);
      this.ws = socket;

      socket.onmessage = (event) => {
        if (this.isStopping) return;
        let msg: {
          type?: string;
          status?: string;
          data?: string;
          text?: string;
          name?: string;
          query?: string;
          sources?: LiveSourceItem[];
          file?: GeneratedFileItem;
          message?: string;
          code?: string;
        };

        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        switch (msg.type) {
          case 'status':
            if (msg.status === 'connecting') {
              this.setState('connecting');
            } else if (msg.status === 'connected') {
              this.setState('listening');
              this.startLevelLoop();
            } else if (msg.status === 'disconnected') {
              this.stop();
            }
            break;

          case 'audio':
            if (msg.data) {
              this.setState('speaking');
              this.enqueueOutputAudio(msg.data);
            }
            break;

          case 'input_transcript':
            if (msg.text) {
              this.callbacks.onInputTranscript(msg.text);
            }
            break;

          case 'output_transcript':
            if (msg.text) {
              this.callbacks.onOutputTranscript(msg.text);
            }
            break;

          case 'interrupted':
            this.flushOutputAudio();
            this.setState('listening');
            break;

          case 'turn_complete':
            this.callbacks.onTurnComplete();
            if (this.activeSources.size === 0 && this.currentState === 'speaking') {
              this.setState('listening');
            }
            break;

          case 'tool_call':
            if (msg.name) {
              this.callbacks.onToolCall(msg.name, msg.query || '', msg.sources || []);
              if (msg.name === 'createFile' && msg.file) {
                this.callbacks.onCreatedFile?.(msg.file);
              }
            }
            break;

          case 'error':
            this.setState('error');
            this.callbacks.onError(msg.message || 'Live session error occurred.', msg.code);
            break;
        }
      };

      socket.onerror = () => {
        if (this.isStopping) return;
        this.setState('error');
        this.callbacks.onError('WebSocket connection error with NextGen server.', 'WS_ERROR');
      };

      socket.onclose = (event) => {
        if (this.isStopping) return;
        const wasError = this.currentState === 'error';
        void this.cleanup().then(() => {
          if (!wasError) {
            if (event.code !== 1000 && event.reason) {
              this.setState('error');
              this.callbacks.onError(event.reason, 'WS_CLOSED');
            } else {
              this.setState('disconnected');
            }
          }
          this.callbacks.onMicStateChange('idle');
        });
      };
    } catch (err) {
      await this.cleanup();
      this.setState('error');
      this.callbacks.onError(
        err instanceof Error ? err.message : 'Failed to open WebSocket connection.',
        'WS_OPEN_FAILED'
      );
    }
  }

  public sendText(text: string): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && text.trim()) {
      this.ws.send(JSON.stringify({ type: 'text', text: text.trim() }));
    }
  }

  private sendAudioStreamEnd(): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'audio_stream_end' }));
    }
  }

  public async stop(): Promise<void> {
    if (this.isStopping) return;
    this.isStopping = true;

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'stop' }));
      } catch {
        // ignore
      }
    }

    await this.cleanup();
    this.setState('disconnected');
    this.callbacks.onMicStateChange('idle');
    this.callbacks.onAudioLevel(0, 0);
  }

  private setState(next: LiveSessionState): void {
    this.currentState = next;
    this.callbacks.onStatusChange(next);
  }

  private enqueueOutputAudio(base64Pcm: string): void {
    if (!this.outputCtx || !this.outputAnalyser) return;

    const int16 = base64ToInt16Array(base64Pcm);
    if (int16.length === 0) return;

    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) {
      float32[i] = int16[i] / 32768;
    }

    const audioBuffer = this.outputCtx.createBuffer(1, float32.length, 24000);
    audioBuffer.getChannelData(0).set(float32);

    const source = this.outputCtx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.outputAnalyser);

    const now = this.outputCtx.currentTime;
    if (this.nextStartTime < now) {
      this.nextStartTime = now + 0.025;
    }

    source.start(this.nextStartTime);
    this.nextStartTime += audioBuffer.duration;
    this.activeSources.add(source);

    source.onended = () => {
      this.activeSources.delete(source);
      if (this.activeSources.size === 0 && this.currentState === 'speaking' && !this.isStopping) {
        this.setState('listening');
      }
    };
  }

  private flushOutputAudio(): void {
    for (const src of this.activeSources) {
      try {
        src.stop();
      } catch {
        // ignore already stopped
      }
    }
    this.activeSources.clear();
    this.nextStartTime = 0;
  }

  private startLevelLoop(): void {
    if (this.levelAnimFrame !== null) {
      cancelAnimationFrame(this.levelAnimFrame);
    }

    const freqData = this.outputAnalyser ? new Uint8Array(this.outputAnalyser.frequencyBinCount) : null;

    const tick = () => {
      if (this.isStopping || this.currentState === 'disconnected' || this.currentState === 'error') {
        this.levelAnimFrame = null;
        return;
      }

      let aiLevel = 0;
      if (this.outputAnalyser && freqData && this.activeSources.size > 0) {
        this.outputAnalyser.getByteFrequencyData(freqData);
        let sum = 0;
        for (let i = 0; i < freqData.length; i++) {
          sum += freqData[i];
        }
        aiLevel = Math.min(1, sum / (freqData.length * 140));
      }

      this.callbacks.onAudioLevel(this.lastMicLevel, aiLevel);
      this.levelAnimFrame = requestAnimationFrame(tick);
    };

    this.levelAnimFrame = requestAnimationFrame(tick);
  }

  private async cleanup(): Promise<void> {
    if (this.levelAnimFrame !== null) {
      cancelAnimationFrame(this.levelAnimFrame);
      this.levelAnimFrame = null;
    }

    this.flushOutputAudio();

    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
          this.ws.close(1000, 'Session closed');
        }
      } catch {
        // ignore
      }
      this.ws = null;
    }

    if (this.workletNode) {
      try {
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      } catch {
        // ignore
      }
      this.workletNode = null;
    }

    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // ignore
      }
      this.sourceNode = null;
    }

    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) {
        track.stop();
      }
      this.mediaStream = null;
    }

    if (this.inputCtx) {
      try {
        await this.inputCtx.close();
      } catch {
        // ignore
      }
      this.inputCtx = null;
    }

    if (this.outputCtx) {
      try {
        await this.outputCtx.close();
      } catch {
        // ignore
      }
      this.outputCtx = null;
    }

    this.outputAnalyser = null;
    this.lastMicLevel = 0;
  }
}
