// ==============================================================================
// Voice Input & Audio Voice-Note Service (Zero AI / LLM Quota Usage)
// 1. Deterministic keyword/synonym matcher for OTP Breach & DSR RCA dropdowns
//    that also formats the spoken phrase for the Remarks text field.
// 2. Browser Web Speech API wrapper (SpeechRecognition / webkitSpeechRecognition)
//    configured for Indian English (en-IN) with multi-alternative matching.
// 3. 30-second low-bitrate (24 kbps) MediaRecorder wrapper + Supabase Storage
//    upload, lazy signed-URL playback cache, and 30-day Storage auto-cleanup.
// ==============================================================================

import { isSupabaseConfigured, supabase } from '../config/supabaseClient';
import {
  DSR_RCA_OPTIONS,
  type DsrRca,
  OTP_BREACH_RCA_OPTIONS,
  type OtpBreachRca,
} from './s2pOtpService';

export type RcaVoiceMode = 'otp' | 'dsr';

export const RCA_VOICE_NOTES_BUCKET = 'rca-voice-notes';
export const MAX_VOICE_NOTE_SECONDS = 30;
export const VOICE_NOTE_BITS_PER_SECOND = 24_000;
export const MAX_VOICE_NOTE_BYTES = 250 * 1024; // 250 KB client guard (< 256 KB bucket cap)
export const VOICE_NOTE_RETENTION_DAYS = 30;

interface KeywordRule<T extends string> {
  option: T;
  /** Phrases/keywords ordered from most specific to general. */
  keywords: readonly string[];
}

const OTP_RCA_KEYWORD_RULES: readonly KeywordRule<OtpBreachRca>[] = [
  {
    option: 'New Rider- Under Training',
    keywords: [
      'new rider',
      'under training',
      'new joiner',
      'newly joined',
      'first day',
      'training',
      'fresher',
      'onboarding',
      'trainee',
    ],
  },
  {
    option: 'Traffic Issue',
    keywords: [
      'traffic issue',
      'heavy traffic',
      'traffic jam',
      'road block',
      'roadblock',
      'traffic',
      'signal',
      'congestion',
      'diversion',
      'jam',
    ],
  },
  {
    option: 'Bike Issue',
    keywords: [
      'bike issue',
      'vehicle issue',
      'bike breakdown',
      'flat tyre',
      'flat tire',
      'battery dead',
      'low battery',
      'no petrol',
      'puncture',
      'breakdown',
      'scooter',
      'petrol',
      'battery',
      'tyre',
      'tire',
      'fuel',
      'chain',
      'brake',
      'gaadi',
      'bike',
    ],
  },
  {
    option: 'FC Delay',
    keywords: [
      'product missing',
      'missing product',
      'item missing',
      'missing item',
      'items missing',
      'product not found',
      'item not found',
      'short item',
      'out of stock',
      'fc delay',
      'store delay',
      'packing delay',
      'picking delay',
      'dispatch delay',
      'late handover',
      'late dispatch',
      'staging delay',
      'handover',
      'packing',
      'picking',
      'bagging',
      'staging',
      'warehouse',
      'missing',
      'fc',
    ],
  },
  {
    option: 'Mobile/App Issue',
    keywords: [
      'mobile issue',
      'app issue',
      'network issue',
      'internet issue',
      'phone hung',
      'app crash',
      'app not working',
      'gps issue',
      'login issue',
      'server down',
      'mobile',
      'network',
      'internet',
      'phone',
      'crash',
      'gps',
      'app',
    ],
  },
  {
    option: 'Behavioural Issue - Warned the Rider',
    keywords: [
      'behavioural issue',
      'behavioral issue',
      'warned the rider',
      'warned rider',
      'tea break',
      'stopped on way',
      'rider delayed',
      'behavioural',
      'behavioral',
      'behaviour',
      'behavior',
      'counselled',
      'counseled',
      'attitude',
      'warning',
      'timepass',
      'warned',
      'rude',
      'lazy',
    ],
  },
];

const DSR_RCA_KEYWORD_RULES: readonly KeywordRule<DsrRca>[] = [
  {
    option: 'Customer Unreachable/Not Responding',
    keywords: [
      'customer unreachable',
      'not responding',
      'no response',
      'not picking',
      'did not pick',
      'didnt pick',
      'switched off',
      'phone off',
      'call busy',
      'not answering',
      'unanswered',
      'unreachable',
      'ringing',
    ],
  },
  {
    option: 'Customer Unavailable',
    keywords: [
      'customer unavailable',
      'not at home',
      'not available',
      'out of station',
      'house locked',
      'door locked',
      'nobody home',
      'not home',
      'unavailable',
    ],
  },
  {
    option: 'Customer Rejected',
    keywords: [
      'customer rejected',
      'order rejected',
      'cancelled by customer',
      'customer cancelled',
      'customer refused',
      'dont want',
      'do not want',
      'refused',
      'rejected',
      'reject',
      'denied',
    ],
  },
  {
    option: 'Incorrect/Incomplete Address',
    keywords: [
      'incomplete address',
      'incorrect address',
      'half address',
      'partial address',
      'no flat number',
      'no house number',
      'missing address',
      'address incomplete',
      'address incorrect',
      'incomplete',
      'incorrect',
    ],
  },
  {
    option: 'Wrong Location',
    keywords: [
      'wrong location',
      'location wrong',
      'wrong pin',
      'map pin',
      'different area',
      'wrong area',
      'mismatch location',
      'far location',
      'pin issue',
      'location',
    ],
  },
  {
    option: 'Vehicle Issue',
    keywords: [
      'vehicle issue',
      'bike issue',
      'bike breakdown',
      'flat tyre',
      'flat tire',
      'puncture',
      'breakdown',
      'scooter',
      'battery',
      'petrol',
      'vehicle',
      'tyre',
      'tire',
      'fuel',
      'gaadi',
      'bike',
    ],
  },
  {
    option: 'Product Missing',
    keywords: [
      'product missing',
      'item missing',
      'missing item',
      'missing product',
      'short item',
      'item damaged',
      'product damaged',
      'damaged',
      'spilled',
      'leakage',
      'missing',
    ],
  },
];

export interface VoiceRcaMatchResult {
  matchedRca: string | null;
  matchedKeyword: string | null;
  remarksText: string;
}

function normalizeForMatch(input: string): string {
  return input
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Formats a raw speech transcript cleanly for the Remarks text input (<=300 chars).
 */
export function formatSpokenRemarks(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const capitalized = collapsed.charAt(0).toUpperCase() + collapsed.slice(1);
  return capitalized.slice(0, 300);
}

/**
 * Deterministically matches spoken phrase(s) against OTP Breach or DSR RCA options
 * and returns both the matched dropdown option and cleaned Remarks text.
 */
export function matchSpokenTextToRca(
  transcriptOrAlternatives: string | readonly string[],
  mode: RcaVoiceMode
): VoiceRcaMatchResult {
  const candidates = (
    Array.isArray(transcriptOrAlternatives)
      ? transcriptOrAlternatives
      : [transcriptOrAlternatives]
  )
    .map((t) => String(t ?? '').trim())
    .filter((t) => t.length > 0);

  if (candidates.length === 0) {
    return { matchedRca: null, matchedKeyword: null, remarksText: '' };
  }

  const primaryRemarks = formatSpokenRemarks(candidates[0]);
  const rules: readonly KeywordRule<string>[] =
    mode === 'dsr' ? DSR_RCA_KEYWORD_RULES : OTP_RCA_KEYWORD_RULES;
  const options: readonly string[] =
    mode === 'dsr' ? DSR_RCA_OPTIONS : OTP_BREACH_RCA_OPTIONS;

  let bestOption: string | null = null;
  let bestKeyword: string | null = null;
  let bestScore = 0;

  for (let altIdx = 0; altIdx < candidates.length; altIdx++) {
    const norm = normalizeForMatch(candidates[altIdx]);
    if (!norm) continue;
    // Slight preference for primary recognition alternative
    const altBonus = altIdx === 0 ? 2 : 0;

    // 1. Exact/full option label match gets top priority
    for (const opt of options) {
      const normOpt = normalizeForMatch(opt);
      if (normOpt && norm.includes(normOpt)) {
        const score = 100 + normOpt.length + altBonus;
        if (score > bestScore) {
          bestScore = score;
          bestOption = opt;
          bestKeyword = opt;
        }
      }
    }

    // 2. Keyword / phrase boundary match
    for (const rule of rules) {
      for (const kw of rule.keywords) {
        const normKw = normalizeForMatch(kw);
        if (!normKw) continue;
        const pattern = new RegExp(`(?:^|\\s)${escapeRegExp(normKw)}(?:$|\\s)`);
        if (pattern.test(norm)) {
          const wordCount = normKw.split(' ').length;
          const score = wordCount * 20 + normKw.length + altBonus;
          if (score > bestScore) {
            bestScore = score;
            bestOption = rule.option;
            bestKeyword = kw;
          }
        }
      }
    }
  }

  return {
    matchedRca: bestOption,
    matchedKeyword: bestKeyword,
    remarksText: primaryRemarks,
  };
}

// ------------------------------------------------------------------------------
// Browser Web Speech API (SpeechRecognition) Wrapper
// ------------------------------------------------------------------------------
interface SpeechAlternativeLike {
  transcript: string;
  confidence?: number;
}

interface SpeechResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: SpeechAlternativeLike;
}

interface SpeechResultListLike {
  readonly length: number;
  [index: number]: SpeechResultLike;
}

interface SpeechRecognitionEventLike {
  readonly results: SpeechResultListLike;
}

interface SpeechRecognitionErrorEventLike {
  readonly error: string;
  readonly message?: string;
}

interface SpeechRecognitionInstance {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionInstance;

function getSpeechRecognitionConstructor(): SpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

export function isSpeechRecognitionSupported(): boolean {
  return getSpeechRecognitionConstructor() !== null;
}

export interface SpeechSessionHandle {
  stop: () => void;
}

export function startOneShotSpeechRecognition(callbacks: {
  lang?: string;
  onInterim?: (transcript: string) => void;
  onResult: (alternatives: string[]) => void;
  onError: (friendlyMessage: string) => void;
  onEnd?: () => void;
}): SpeechSessionHandle | null {
  const Ctor = getSpeechRecognitionConstructor();
  if (!Ctor) {
    callbacks.onError('Voice recognition is not supported in this browser. Please use Chrome or Safari.');
    return null;
  }

  const recognition = new Ctor();
  recognition.lang = callbacks.lang ?? 'en-IN';
  recognition.continuous = false;
  recognition.interimResults = true;
  recognition.maxAlternatives = 3;

  let finished = false;
  let latestInterim = '';
  let finalDelivered = false;

  const safetyTimer = window.setTimeout(() => {
    if (!finished) {
      try {
        recognition.stop();
      } catch {
        // Ignore stop errors
      }
    }
  }, 10_000);

  recognition.onresult = (event) => {
    const lastIdx = event.results.length - 1;
    if (lastIdx < 0) return;
    const res = event.results[lastIdx];
    const alts: string[] = [];
    for (let i = 0; i < res.length; i++) {
      const t = String(res[i]?.transcript ?? '').trim();
      if (t) alts.push(t);
    }
    if (alts.length === 0) return;

    if (res.isFinal) {
      finalDelivered = true;
      callbacks.onResult(alts);
    } else {
      latestInterim = alts[0];
      callbacks.onInterim?.(latestInterim);
    }
  };

  recognition.onerror = (event) => {
    finished = true;
    window.clearTimeout(safetyTimer);
    const code = String(event.error ?? '').toLowerCase();
    if (code === 'aborted') {
      return;
    }
    if (code === 'not-allowed' || code === 'service-not-allowed') {
      callbacks.onError('Microphone permission denied. Please allow microphone access in browser settings.');
    } else if (code === 'no-speech') {
      callbacks.onError('No speech detected. Tap the mic and speak clearly.');
    } else if (code === 'network') {
      callbacks.onError('Speech recognition network error. Check connection or record a voice note instead.');
    } else {
      callbacks.onError(`Voice input unavailable (${code || 'unknown error'}).`);
    }
  };

  recognition.onend = () => {
    finished = true;
    window.clearTimeout(safetyTimer);
    // Safari sometimes ends without marking the last interim result as isFinal
    if (!finalDelivered && latestInterim) {
      finalDelivered = true;
      callbacks.onResult([latestInterim]);
    }
    callbacks.onEnd?.();
  };

  try {
    recognition.start();
  } catch (err) {
    window.clearTimeout(safetyTimer);
    callbacks.onError(
      err instanceof Error ? err.message : 'Unable to start microphone for voice recognition.'
    );
    return null;
  }

  return {
    stop: () => {
      window.clearTimeout(safetyTimer);
      try {
        recognition.stop();
      } catch {
        // Ignore
      }
    },
  };
}

// ------------------------------------------------------------------------------
// 30-Second Low-Bitrate Voice Note Recorder (MediaRecorder)
// ------------------------------------------------------------------------------
export interface AudioCodecSelection {
  mimeType: string;
  uploadContentType: string;
  extension: string;
}

export function isVoiceRecordingSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== 'undefined'
  );
}

export function selectSupportedAudioCodec(): AudioCodecSelection {
  const candidates: AudioCodecSelection[] = [
    // Prefer MP4/AAC first so recordings play natively on both iPhone Safari and Android/Desktop
    { mimeType: 'audio/mp4', uploadContentType: 'audio/mp4', extension: 'mp4' },
    { mimeType: 'audio/webm;codecs=opus', uploadContentType: 'audio/webm', extension: 'webm' },
    { mimeType: 'audio/webm', uploadContentType: 'audio/webm', extension: 'webm' },
    { mimeType: 'audio/ogg;codecs=opus', uploadContentType: 'audio/ogg', extension: 'ogg' },
  ];

  if (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function') {
    for (const c of candidates) {
      try {
        if (MediaRecorder.isTypeSupported(c.mimeType)) {
          return c;
        }
      } catch {
        // Continue checking fallbacks
      }
    }
  }

  return { mimeType: '', uploadContentType: 'audio/webm', extension: 'webm' };
}

export interface RecordedVoiceNoteDraft {
  blob: Blob;
  objectUrl: string;
  durationSec: number;
  uploadContentType: string;
  extension: string;
}

export interface ActiveVoiceRecordingHandle {
  stop: () => void;
  cancel: () => void;
}

export async function startVoiceNoteRecording(callbacks: {
  maxSeconds?: number;
  onTick?: (elapsedSec: number) => void;
  onComplete: (draft: RecordedVoiceNoteDraft) => void;
  onError: (friendlyMessage: string) => void;
}): Promise<ActiveVoiceRecordingHandle | null> {
  if (!isVoiceRecordingSupported()) {
    callbacks.onError('Audio recording is not supported in this browser.');
    return null;
  }

  const maxSec = callbacks.maxSeconds ?? MAX_VOICE_NOTE_SECONDS;
  let stream: MediaStream;

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    callbacks.onError(
      /denied|notallowed|permission/i.test(msg)
        ? 'Microphone permission denied. Please allow microphone access to record a voice note.'
        : 'Could not access microphone. Please check your device audio settings.'
    );
    return null;
  }

  const codec = selectSupportedAudioCodec();
  const chunks: BlobPart[] = [];
  let cancelled = false;
  const startedAt = Date.now();

  const stopTracks = () => {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore
      }
    }
  };

  let recorder: MediaRecorder;
  try {
    const options: MediaRecorderOptions = {
      audioBitsPerSecond: VOICE_NOTE_BITS_PER_SECOND,
    };
    if (codec.mimeType) {
      options.mimeType = codec.mimeType;
    }
    recorder = new MediaRecorder(stream, options);
  } catch {
    try {
      recorder = new MediaRecorder(stream);
    } catch (err) {
      stopTracks();
      callbacks.onError(
        err instanceof Error ? err.message : 'Failed to initialize audio recorder.'
      );
      return null;
    }
  }

  const tickInterval = window.setInterval(() => {
    const elapsed = Math.min(maxSec, Math.floor((Date.now() - startedAt) / 1000));
    callbacks.onTick?.(elapsed);
  }, 250);

  const maxTimer = window.setTimeout(() => {
    if (recorder.state === 'recording') {
      try {
        recorder.stop();
      } catch {
        // Ignore
      }
    }
  }, maxSec * 1000);

  const clearTimers = () => {
    window.clearInterval(tickInterval);
    window.clearTimeout(maxTimer);
  };

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) {
      chunks.push(ev.data);
    }
  };

  recorder.onerror = () => {
    clearTimers();
    stopTracks();
    if (!cancelled) {
      callbacks.onError('Recording interrupted due to an audio error.');
    }
  };

  recorder.onstop = () => {
    clearTimers();
    stopTracks();
    if (cancelled) return;

    const durationSec = Math.max(1, Math.min(maxSec, Math.round((Date.now() - startedAt) / 1000)));
    const actualType = (recorder.mimeType || codec.uploadContentType || 'audio/webm').split(';')[0].trim();
    const ext = actualType.includes('mp4') || actualType.includes('aac') || actualType.includes('m4a')
      ? 'mp4'
      : actualType.includes('ogg')
        ? 'ogg'
        : codec.extension;
    const blob = new Blob(chunks, { type: actualType || codec.uploadContentType });

    if (blob.size === 0) {
      callbacks.onError('Recorded voice note was empty. Please try again.');
      return;
    }

    if (blob.size > MAX_VOICE_NOTE_BYTES) {
      callbacks.onError('Voice note exceeded the 250 KB free-tier size cap. Please record a shorter clip.');
      return;
    }

    const objectUrl = URL.createObjectURL(blob);
    callbacks.onComplete({
      blob,
      objectUrl,
      durationSec,
      uploadContentType: actualType || codec.uploadContentType,
      extension: ext,
    });
  };

  try {
    recorder.start(500);
    callbacks.onTick?.(0);
  } catch (err) {
    clearTimers();
    stopTracks();
    callbacks.onError(
      err instanceof Error ? err.message : 'Could not start voice recording.'
    );
    return null;
  }

  return {
    stop: () => {
      if (recorder.state === 'recording') {
        try {
          recorder.stop();
        } catch {
          clearTimers();
          stopTracks();
        }
      }
    },
    cancel: () => {
      cancelled = true;
      clearTimers();
      if (recorder.state === 'recording') {
        try {
          recorder.stop();
        } catch {
          // Ignore
        }
      }
      stopTracks();
    },
  };
}

// ------------------------------------------------------------------------------
// Supabase Storage Upload, Signed Playback URL Cache & 30-Day Auto-Cleanup
// ------------------------------------------------------------------------------
interface CachedSignedUrl {
  url: string;
  expiresAt: number;
}

const signedUrlCache = new Map<string, CachedSignedUrl>();
const SIGNED_URL_TTL_SECONDS = 3600; // 1 hour server expiry
const SIGNED_URL_CACHE_MS = 45 * 60 * 1000; // Refresh after 45 min

export function buildVoiceNoteStoragePath(params: {
  storeId: string;
  orderDate?: string;
  mode: RcaVoiceMode;
  orderId: string;
  extension: string;
  nowMs?: number;
}): string {
  const safeStoreId = params.storeId.trim();
  const rawDate = (params.orderDate ?? '').trim();
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
    ? rawDate
    : new Date().toISOString().slice(0, 10);
  const safeOrderId = params.orderId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'order';
  const safeExt = params.extension.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'webm';
  const stamp = params.nowMs ?? Date.now();
  return `${safeStoreId}/${safeDate}/${params.mode}_${safeOrderId}_${stamp}.${safeExt}`;
}

export async function uploadVoiceNoteBlob(params: {
  storeId: string;
  orderDate?: string;
  mode: RcaVoiceMode;
  orderId: string;
  draft: RecordedVoiceNoteDraft;
}): Promise<{ path: string | null; error?: string }> {
  if (!isSupabaseConfigured) {
    return { path: null, error: 'Supabase is not configured.' };
  }

  if (params.draft.blob.size > MAX_VOICE_NOTE_BYTES) {
    return { path: null, error: 'Voice note exceeds 250 KB limit.' };
  }

  const objectPath = buildVoiceNoteStoragePath({
    storeId: params.storeId,
    orderDate: params.orderDate,
    mode: params.mode,
    orderId: params.orderId,
    extension: params.draft.extension,
  });

  const { error } = await supabase.storage
    .from(RCA_VOICE_NOTES_BUCKET)
    .upload(objectPath, params.draft.blob, {
      contentType: params.draft.uploadContentType,
      cacheControl: '3600',
      upsert: true,
    });

  if (error) {
    return { path: null, error: `Failed to upload voice note: ${error.message}` };
  }

  return { path: objectPath };
}

export async function getVoiceNoteSignedUrl(
  storagePath: string
): Promise<{ url: string | null; error?: string }> {
  const cleanPath = storagePath.trim();
  if (!cleanPath) return { url: null, error: 'Missing voice note path.' };

  const cached = signedUrlCache.get(cleanPath);
  if (cached && cached.expiresAt > Date.now()) {
    return { url: cached.url };
  }

  if (!isSupabaseConfigured) {
    return { url: null, error: 'Supabase is not configured.' };
  }

  const { data, error } = await supabase.storage
    .from(RCA_VOICE_NOTES_BUCKET)
    .createSignedUrl(cleanPath, SIGNED_URL_TTL_SECONDS);

  if (error || !data?.signedUrl) {
    return { url: null, error: error?.message || 'Unable to load voice note URL.' };
  }

  signedUrlCache.set(cleanPath, {
    url: data.signedUrl,
    expiresAt: Date.now() + SIGNED_URL_CACHE_MS,
  });

  return { url: data.signedUrl };
}

export async function deleteVoiceNoteFiles(paths: string[]): Promise<void> {
  if (!isSupabaseConfigured) return;
  const validPaths = Array.from(
    new Set(paths.map((p) => p.trim()).filter((p) => p.length > 0 && !p.includes('..')))
  );
  if (validPaths.length === 0) return;

  for (const p of validPaths) {
    signedUrlCache.delete(p);
  }

  try {
    await supabase.storage.from(RCA_VOICE_NOTES_BUCKET).remove(validPaths);
  } catch {
    // Non-blocking cleanup
  }
}

/**
 * Opportunistic once-per-24h client Storage sweep per store that deletes voice
 * note folders older than 30 days via the Supabase Storage API so underlying
 * S3 bytes are reclaimed within Free Tier limits.
 */
export async function pruneExpiredStoreVoiceNotes(
  storeId: string,
  retentionDays = VOICE_NOTE_RETENTION_DAYS
): Promise<void> {
  if (!isSupabaseConfigured || !storeId || typeof window === 'undefined') return;

  const guardKey = `uc_voice_prune_v1_${storeId}`;
  try {
    const lastRun = Number(window.localStorage.getItem(guardKey) || '0');
    if (Date.now() - lastRun < 24 * 60 * 60 * 1000) {
      return;
    }
    window.localStorage.setItem(guardKey, String(Date.now()));
  } catch {
    // Ignore localStorage restrictions
  }

  try {
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);

    const { data: dateFolders, error: listErr } = await supabase.storage
      .from(RCA_VOICE_NOTES_BUCKET)
      .list(storeId, { limit: 100 });

    if (listErr || !dateFolders?.length) return;

    const expiredFolders = dateFolders
      .map((f) => f.name)
      .filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name) && name < cutoff);

    for (const folder of expiredFolders) {
      const folderPrefix = `${storeId}/${folder}`;
      const { data: files } = await supabase.storage
        .from(RCA_VOICE_NOTES_BUCKET)
        .list(folderPrefix, { limit: 200 });

      if (files && files.length > 0) {
        const pathsToDelete = files
          .filter((f) => Boolean(f.name))
          .map((f) => `${folderPrefix}/${f.name}`);
        if (pathsToDelete.length > 0) {
          await supabase.storage.from(RCA_VOICE_NOTES_BUCKET).remove(pathsToDelete);
        }
      }
    }
  } catch {
    // Best-effort background cleanup
  }
}
