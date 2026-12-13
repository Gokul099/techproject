import React, { useMemo } from 'react';
import type { LiveSessionState } from '../audio/liveVoiceEngine';

interface VoiceVisualizerProps {
  status: LiveSessionState;
  micLevel: number;
  aiLevel: number;
}

const BAR_COUNT = 28;

export const VoiceVisualizer: React.FC<VoiceVisualizerProps> = ({ status, micLevel, aiLevel }) => {
  const activeEnergy =
    status === 'speaking'
      ? Math.max(0.2, aiLevel)
      : status === 'listening' || status === 'connected'
        ? Math.max(0.08, micLevel * 2.2)
        : status === 'connecting'
          ? 0.18
          : 0.04;

  const bars = useMemo(() => {
    const center = (BAR_COUNT - 1) / 2;
    return Array.from({ length: BAR_COUNT }, (_, idx) => {
      const dist = Math.abs(idx - center) / center;
      const envelope = Math.cos(dist * (Math.PI / 2));
      const harmonic = 0.65 + 0.35 * Math.sin(idx * 1.45);
      return { idx, envelope, harmonic };
    });
  }, []);

  const barColorClass =
    status === 'speaking'
      ? 'bg-cyan-400'
      : status === 'listening' || status === 'connected'
        ? 'bg-sky-400'
        : status === 'connecting'
          ? 'bg-amber-400'
          : status === 'error'
            ? 'bg-rose-500/70'
            : 'bg-slate-700';

  return (
    <div
      className="flex h-12 items-center justify-center gap-1 px-2"
      aria-label={`Voice activity visualizer: ${status}`}
    >
      {bars.map(({ idx, envelope, harmonic }) => {
        const dynamicScale =
          status === 'disconnected'
            ? 0.14
            : status === 'error'
              ? 0.16
              : Math.min(1, 0.14 + activeEnergy * envelope * harmonic * 0.95);

        return (
          <span
            key={idx}
            className={`w-1 rounded-full transition-transform duration-100 ease-out will-change-transform ${barColorClass}`}
            style={{
              height: '38px',
              transform: `scaleY(${dynamicScale.toFixed(3)})`,
            }}
          />
        );
      })}
    </div>
  );
};
