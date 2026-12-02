import React, { useEffect, useRef, useState } from 'react';
import { getVoiceNoteSignedUrl } from '../services/voiceInputService';

interface VoiceNotePlayerButtonProps {
  /** Supabase Storage path in bucket 'rca-voice-notes' (lazily fetched on click). */
  storagePath?: string | null;
  /** Local object URL for unsaved draft recordings (0 KB network egress). */
  localUrl?: string | null;
  label?: string;
  disabled?: boolean;
}

export const VoiceNotePlayerButton: React.FC<VoiceNotePlayerButtonProps> = ({
  storagePath,
  localUrl,
  label = 'Voice Note',
  disabled = false,
}) => {
  const [status, setStatus] = useState<'idle' | 'loading' | 'playing' | 'error'>('idle');
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const stopAudio = () => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.onended = null;
      audioRef.current.onerror = null;
      audioRef.current = null;
    }
  };

  useEffect(() => {
    stopAudio();
    setStatus('idle');
    setErrMsg(null);
    return () => {
      stopAudio();
    };
  }, [storagePath, localUrl]);

  if (!storagePath && !localUrl) return null;

  const handleTogglePlay = async () => {
    if (disabled || status === 'loading') return;

    if (status === 'playing') {
      stopAudio();
      setStatus('idle');
      return;
    }

    setErrMsg(null);
    let playUrl = localUrl ?? null;

    if (!playUrl && storagePath) {
      setStatus('loading');
      const res = await getVoiceNoteSignedUrl(storagePath);
      if (!res.url) {
        setStatus('error');
        setErrMsg(res.error || 'Unable to load audio');
        return;
      }
      playUrl = res.url;
    }

    if (!playUrl) return;

    stopAudio();
    const audio = new Audio(playUrl);
    audioRef.current = audio;

    audio.onended = () => {
      setStatus('idle');
      audioRef.current = null;
    };

    audio.onerror = () => {
      setStatus('error');
      setErrMsg('Playback failed');
      audioRef.current = null;
    };

    try {
      await audio.play();
      setStatus('playing');
    } catch {
      setStatus('error');
      setErrMsg('Tap again to allow audio playback');
      audioRef.current = null;
    }
  };

  return (
    <button
      type="button"
      className={`btn-voice-play ${status === 'playing' ? 'btn-voice-play-active' : ''} ${
        status === 'error' ? 'btn-voice-play-error' : ''
      }`}
      onClick={() => void handleTogglePlay()}
      disabled={disabled || status === 'loading'}
      title={errMsg || (status === 'playing' ? 'Stop playback' : `Play ${label}`)}
      aria-label={status === 'playing' ? `Stop ${label}` : `Play ${label}`}
    >
      {status === 'loading'
        ? '⏳ Loading...'
        : status === 'playing'
        ? `⏸ Stop`
        : status === 'error'
        ? '⚠ Retry Play'
        : `▶ ${label}`}
    </button>
  );
};
