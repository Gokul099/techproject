import React, { useEffect, useRef, useState } from 'react';
import { FilesetResolver, HandLandmarker, type NormalizedLandmark } from '@mediapipe/tasks-vision';

interface AirGestureControllerProps {
  enabled: boolean;
  onOpenLatest: () => void;
  onShareLatest: () => void;
  onZoom: (scale: number) => void;
  onScroll: (direction: 'up' | 'down') => void;
}

function distance(a: NormalizedLandmark, b: NormalizedLandmark): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export const AirGestureController: React.FC<AirGestureControllerProps> = ({
  enabled,
  onOpenLatest,
  onShareLatest,
  onZoom,
  onScroll,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const landmarkerRef = useRef<HandLandmarker | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const frameRef = useRef<number | null>(null);
  const previousIndexYRef = useRef<number | null>(null);
  const previousTwoHandDistanceRef = useRef<number | null>(null);
  const pinchActiveRef = useRef(false);
  const pinchCooldownRef = useRef(0);
  const [status, setStatus] = useState<'off' | 'starting' | 'active' | 'error'>('off');
  const [gestureText, setGestureText] = useState('Gestures off');

  useEffect(() => {
    if (!enabled) {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      setStatus('off');
      setGestureText('Gestures off');
      return;
    }

    let cancelled = false;
    const start = async () => {
      try {
        setStatus('starting');
        setGestureText('Starting camera...');
        const vision = await FilesetResolver.forVisionTasks(
          'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@latest/wasm'
        );
        landmarkerRef.current = await HandLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath:
              'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
            delegate: 'GPU',
          },
          runningMode: 'VIDEO',
          numHands: 2,
        });
        if (cancelled) return;

        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'user', width: 640, height: 480 },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        streamRef.current = stream;
        if (!videoRef.current) return;
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
        setStatus('active');
        setGestureText('Tracking hands');

        const processFrame = () => {
          if (!videoRef.current || !canvasRef.current || !landmarkerRef.current) return;
          const video = videoRef.current;
          const canvas = canvasRef.current;
          const ctx = canvas.getContext('2d');
          if (video.readyState >= 2 && ctx) {
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            const result = landmarkerRef.current.detectForVideo(video, performance.now());

            if (result.landmarks.length === 2) {
              const left = result.landmarks[0];
              const right = result.landmarks[1];
              const handDistance = Math.hypot(left[9].x - right[9].x, left[9].y - right[9].y);
              if (previousTwoHandDistanceRef.current !== null) {
                const change = handDistance - previousTwoHandDistanceRef.current;
                if (Math.abs(change) > 0.012) {
                  onZoom(change > 0 ? 1.08 : 0.92);
                  setGestureText(change > 0 ? 'Zoom in' : 'Zoom out');
                }
              }
              previousTwoHandDistanceRef.current = handDistance;
              previousIndexYRef.current = null;
            } else if (result.landmarks.length === 1) {
              previousTwoHandDistanceRef.current = null;
              const hand = result.landmarks[0];
              const indexTip = hand[8];
              const thumbTip = hand[4];
              const pinchDistance = distance(indexTip, thumbTip);

              if (pinchDistance < 0.055) {
                if (!pinchActiveRef.current && performance.now() > pinchCooldownRef.current) {
                  pinchActiveRef.current = true;
                  pinchCooldownRef.current = performance.now() + 900;
                  onOpenLatest();
                  setGestureText('Pinch: open latest');
                }
              } else if (pinchDistance > 0.09) {
                pinchActiveRef.current = false;
              }

              if (!pinchActiveRef.current) {
                if (previousIndexYRef.current !== null) {
                  const delta = indexTip.y - previousIndexYRef.current;
                  if (Math.abs(delta) > 0.018) {
                    onScroll(delta < 0 ? 'down' : 'up');
                    setGestureText(delta < 0 ? 'Move up' : 'Move down');
                  }
                }
                previousIndexYRef.current = indexTip.y;
              }

              ctx.fillStyle = '#22d3ee';
              for (const point of hand) {
                ctx.beginPath();
                ctx.arc(point.x * canvas.width, point.y * canvas.height, 3, 0, Math.PI * 2);
                ctx.fill();
              }
            } else {
              previousIndexYRef.current = null;
              previousTwoHandDistanceRef.current = null;
              setGestureText('Show a hand');
            }
          }
          frameRef.current = requestAnimationFrame(processFrame);
        };
        frameRef.current = requestAnimationFrame(processFrame);
      } catch (error) {
        if (!cancelled) {
          setStatus('error');
          setGestureText(error instanceof Error ? error.message : 'Camera unavailable');
        }
      }
    };

    void start();
    return () => {
      cancelled = true;
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
      streamRef.current?.getTracks().forEach((track) => track.stop());
      landmarkerRef.current?.close();
    };
  }, [enabled, onOpenLatest, onScroll, onZoom, onShareLatest]);

  return (
    <div className="flex items-center gap-2">
      {enabled && (
        <div className="relative h-14 w-20 overflow-hidden rounded-lg border border-cyan-500/30 bg-slate-950">
          <video ref={videoRef} muted playsInline className="h-full w-full object-cover opacity-75" />
          <canvas ref={canvasRef} className="absolute inset-0 h-full w-full" />
        </div>
      )}
      {enabled && (
        <div className="hidden xl:block">
          <p className="text-[11px] font-medium text-slate-200">{gestureText}</p>
          <p className="text-[10px] text-slate-500">Pinch open · 2 hands zoom · 1 hand scroll</p>
        </div>
      )}
      {status === 'error' && enabled && (
        <span className="hidden text-[10px] text-rose-300 xl:inline">Camera unavailable</span>
      )}
    </div>
  );
};
