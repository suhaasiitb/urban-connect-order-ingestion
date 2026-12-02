import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  DSR_RCA_OPTIONS,
  OTP_BREACH_RCA_OPTIONS,
  type OrderRcaUpdateInput,
  fetchDsrRtoOrders,
  fetchOtpBreachedOrders,
  formatSlotHourLabel,
  saveDsrRcas,
  saveOtpBreachRcas,
} from '../services/s2pOtpService';
import {
  type ActiveVoiceRecordingHandle,
  MAX_VOICE_NOTE_SECONDS,
  type RecordedVoiceNoteDraft,
  type SpeechSessionHandle,
  deleteVoiceNoteFiles,
  isSpeechRecognitionSupported,
  isVoiceRecordingSupported,
  matchSpokenTextToRca,
  pruneExpiredStoreVoiceNotes,
  startOneShotSpeechRecognition,
  startVoiceNoteRecording,
  uploadVoiceNoteBlob,
} from '../services/voiceInputService';
import { VoiceNotePlayerButton } from './VoiceNotePlayerButton';

interface RcaOrderRow {
  orderId: string;
  orderDate?: string;
  slotHour?: number;
  riderName: string;
  timeDiffMinutes?: number;
  lmDistanceMeters?: number | null;
  lmDistanceKm?: number | null;
  trackingUrl?: string | null;
  status?: string;
}

interface SpeechRowFeedback {
  message: string;
  matched: boolean;
}

interface OtpBreachRcaModalProps {
  isOpen: boolean;
  onClose: () => void;
  storeId: string;
  storeCode: string;
  orderDate?: string;
  formattedDate?: string;
  slotHour?: number | null;
  startDate?: string;
  endDate?: string;
  riderName?: string;
  mode?: 'otp' | 'dsr';
  onSaved?: () => void;
}

export const OtpBreachRcaModal: React.FC<OtpBreachRcaModalProps> = ({
  isOpen,
  onClose,
  storeId,
  storeCode,
  orderDate,
  formattedDate,
  slotHour = null,
  startDate,
  endDate,
  riderName,
  mode = 'otp',
  onSaved,
}) => {
  const [orders, setOrders] = useState<RcaOrderRow[]>([]);
  const [draftRcas, setDraftRcas] = useState<Record<string, string>>({});
  const [initialRcas, setInitialRcas] = useState<Record<string, string>>({});
  const [draftRemarks, setDraftRemarks] = useState<Record<string, string>>({});
  const [initialRemarks, setInitialRemarks] = useState<Record<string, string>>({});
  const [initialVoicePaths, setInitialVoicePaths] = useState<Record<string, string>>({});
  const [draftVoiceNotes, setDraftVoiceNotes] = useState<Record<string, RecordedVoiceNoteDraft>>({});
  const [removedVoicePaths, setRemovedVoicePaths] = useState<Record<string, boolean>>({});

  const [listeningOrderId, setListeningOrderId] = useState<string | null>(null);
  const [interimSpeechText, setInterimSpeechText] = useState<string>('');
  const [speechFeedback, setSpeechFeedback] = useState<Record<string, SpeechRowFeedback>>({});

  const [recordingOrderId, setRecordingOrderId] = useState<string | null>(null);
  const [recordingElapsedSec, setRecordingElapsedSec] = useState<number>(0);

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

  const speechHandleRef = useRef<SpeechSessionHandle | null>(null);
  const recorderHandleRef = useRef<ActiveVoiceRecordingHandle | null>(null);
  const draftVoiceNotesRef = useRef<Record<string, RecordedVoiceNoteDraft>>({});
  draftVoiceNotesRef.current = draftVoiceNotes;

  const isDsrMode = mode === 'dsr';
  const isRangeMode = Boolean(startDate && endDate);
  const showSlotCol = slotHour === null;
  const rcaOptions = isDsrMode ? DSR_RCA_OPTIONS : OTP_BREACH_RCA_OPTIONS;

  const speechSupported = useMemo(() => isSpeechRecognitionSupported(), []);
  const recordingSupported = useMemo(() => isVoiceRecordingSupported(), []);

  const stopActiveVoiceSessions = () => {
    if (speechHandleRef.current) {
      speechHandleRef.current.stop();
      speechHandleRef.current = null;
    }
    if (recorderHandleRef.current) {
      recorderHandleRef.current.cancel();
      recorderHandleRef.current = null;
    }
    setListeningOrderId(null);
    setInterimSpeechText('');
    setRecordingOrderId(null);
    setRecordingElapsedSec(0);
  };

  const revokeAllDraftObjectUrls = (drafts: Record<string, RecordedVoiceNoteDraft>) => {
    for (const d of Object.values(drafts)) {
      try {
        URL.revokeObjectURL(d.objectUrl);
      } catch {
        // Ignore
      }
    }
  };

  useEffect(() => {
    return () => {
      stopActiveVoiceSessions();
      revokeAllDraftObjectUrls(draftVoiceNotesRef.current);
    };
  }, []);

  useEffect(() => {
    if (!isOpen) {
      stopActiveVoiceSessions();
      return;
    }
    if (!storeId || (!orderDate && !(startDate && endDate))) return;

    // Background once-per-24h 30-day voice note Storage cleanup
    void pruneExpiredStoreVoiceNotes(storeId);

    let active = true;
    setLoading(true);
    setError(null);
    setSaveMessage(null);
    setSpeechFeedback({});
    setRemovedVoicePaths({});
    setDraftVoiceNotes((prev) => {
      revokeAllDraftObjectUrls(prev);
      return {};
    });

    const loadOrders = async () => {
      if (isDsrMode) {
        const res = await fetchDsrRtoOrders({
          storeId,
          orderDate,
          startDate,
          endDate,
          riderName,
          slotHour,
        });
        if (!active) return;
        if (res.error) {
          setError(res.error);
          setOrders([]);
          setDraftRcas({});
          setInitialRcas({});
          setDraftRemarks({});
          setInitialRemarks({});
          setInitialVoicePaths({});
        } else {
          const rows: RcaOrderRow[] = res.orders.map((ord) => ({
            orderId: ord.orderId,
            orderDate: ord.orderDate,
            slotHour: ord.slotHour,
            riderName: ord.riderName,
            status: ord.status,
          }));
          setOrders(rows);
          const rcaMap: Record<string, string> = {};
          const remarksMap: Record<string, string> = {};
          const voiceMap: Record<string, string> = {};
          for (const ord of res.orders) {
            rcaMap[ord.orderId] = ord.dsrRca ?? '';
            remarksMap[ord.orderId] = ord.dsrRemarks ?? '';
            if (ord.dsrVoiceNotePath) {
              voiceMap[ord.orderId] = ord.dsrVoiceNotePath;
            }
          }
          setDraftRcas(rcaMap);
          setInitialRcas(rcaMap);
          setDraftRemarks(remarksMap);
          setInitialRemarks(remarksMap);
          setInitialVoicePaths(voiceMap);
        }
      } else {
        const res = await fetchOtpBreachedOrders({
          storeId,
          orderDate,
          startDate,
          endDate,
          riderName,
          slotHour,
        });
        if (!active) return;
        if (res.error) {
          setError(res.error);
          setOrders([]);
          setDraftRcas({});
          setInitialRcas({});
          setDraftRemarks({});
          setInitialRemarks({});
          setInitialVoicePaths({});
        } else {
          const rows: RcaOrderRow[] = res.orders.map((ord) => ({
            orderId: ord.orderId,
            orderDate: ord.orderDate,
            slotHour: ord.slotHour,
            riderName: ord.riderName,
            timeDiffMinutes: ord.timeDiffMinutes,
            lmDistanceMeters: ord.lmDistanceMeters ?? null,
            lmDistanceKm: ord.lmDistanceKm ?? null,
            trackingUrl: ord.trackingUrl ?? null,
          }));
          setOrders(rows);
          const rcaMap: Record<string, string> = {};
          const remarksMap: Record<string, string> = {};
          const voiceMap: Record<string, string> = {};
          for (const ord of res.orders) {
            rcaMap[ord.orderId] = ord.otpBreachRca ?? '';
            remarksMap[ord.orderId] = ord.otpBreachRemarks ?? '';
            if (ord.otpBreachVoiceNotePath) {
              voiceMap[ord.orderId] = ord.otpBreachVoiceNotePath;
            }
          }
          setDraftRcas(rcaMap);
          setInitialRcas(rcaMap);
          setDraftRemarks(remarksMap);
          setInitialRemarks(remarksMap);
          setInitialVoicePaths(voiceMap);
        }
      }
      setLoading(false);
    };

    void loadOrders();

    return () => {
      active = false;
    };
  }, [isOpen, storeId, orderDate, startDate, endDate, riderName, slotHour, isDsrMode]);

  const dirtyOrderIds = useMemo(() => {
    const changed: string[] = [];
    for (const ord of orders) {
      const id = ord.orderId;
      const currentVal = draftRcas[id] ?? '';
      const origVal = initialRcas[id] ?? '';
      const currentRemark = (draftRemarks[id] ?? '').trim();
      const origRemark = (initialRemarks[id] ?? '').trim();
      const hasNewAudio = Boolean(draftVoiceNotes[id]);
      const removedSavedAudio = Boolean(removedVoicePaths[id] && initialVoicePaths[id]);

      if (
        currentVal !== origVal ||
        currentRemark !== origRemark ||
        hasNewAudio ||
        removedSavedAudio
      ) {
        changed.push(id);
      }
    }
    return changed;
  }, [
    orders,
    draftRcas,
    initialRcas,
    draftRemarks,
    initialRemarks,
    draftVoiceNotes,
    removedVoicePaths,
    initialVoicePaths,
  ]);

  const filledCount = useMemo(() => {
    return orders.filter((o) => Boolean((draftRcas[o.orderId] ?? '').trim())).length;
  }, [orders, draftRcas]);

  if (!isOpen) return null;

  const handleSelectRca = (orderId: string, val: string) => {
    setSaveMessage(null);
    setError(null);
    setDraftRcas((prev) => ({
      ...prev,
      [orderId]: val,
    }));
  };

  const handleRemarksChange = (orderId: string, val: string) => {
    setSaveMessage(null);
    setError(null);
    setDraftRemarks((prev) => ({
      ...prev,
      [orderId]: val,
    }));
  };

  const handleToggleVoiceSelect = (targetOrderId: string) => {
    setSaveMessage(null);
    setError(null);

    if (listeningOrderId === targetOrderId) {
      speechHandleRef.current?.stop();
      speechHandleRef.current = null;
      setListeningOrderId(null);
      setInterimSpeechText('');
      return;
    }

    stopActiveVoiceSessions();
    setListeningOrderId(targetOrderId);
    setInterimSpeechText('');

    const handle = startOneShotSpeechRecognition({
      lang: 'en-IN',
      onInterim: (txt) => {
        setInterimSpeechText(txt);
      },
      onResult: (alternatives) => {
        const match = matchSpokenTextToRca(alternatives, isDsrMode ? 'dsr' : 'otp');
        if (match.matchedRca) {
          setDraftRcas((prev) => ({
            ...prev,
            [targetOrderId]: match.matchedRca!,
          }));
        }
        if (match.remarksText) {
          setDraftRemarks((prev) => ({
            ...prev,
            [targetOrderId]: match.remarksText,
          }));
        }
        setSpeechFeedback((prev) => ({
          ...prev,
          [targetOrderId]: match.matchedRca
            ? {
                message: `Heard "${match.remarksText}" → ${match.matchedRca}`,
                matched: true,
              }
            : {
                message: `Added "${match.remarksText}" to remarks — select RCA manually`,
                matched: false,
              },
        }));
      },
      onError: (friendlyMsg) => {
        setListeningOrderId(null);
        setInterimSpeechText('');
        setSpeechFeedback((prev) => ({
          ...prev,
          [targetOrderId]: { message: friendlyMsg, matched: false },
        }));
      },
      onEnd: () => {
        speechHandleRef.current = null;
        setListeningOrderId((curr) => (curr === targetOrderId ? null : curr));
        setInterimSpeechText('');
      },
    });

    speechHandleRef.current = handle;
    if (!handle) {
      setListeningOrderId(null);
    }
  };

  const handleStartRecording = async (targetOrderId: string) => {
    setSaveMessage(null);
    setError(null);
    stopActiveVoiceSessions();

    setRecordingOrderId(targetOrderId);
    setRecordingElapsedSec(0);

    const handle = await startVoiceNoteRecording({
      maxSeconds: MAX_VOICE_NOTE_SECONDS,
      onTick: (sec) => {
        setRecordingElapsedSec(sec);
      },
      onComplete: (draft) => {
        recorderHandleRef.current = null;
        setRecordingOrderId(null);
        setRecordingElapsedSec(0);
        setDraftVoiceNotes((prev) => {
          if (prev[targetOrderId]) {
            try {
              URL.revokeObjectURL(prev[targetOrderId].objectUrl);
            } catch {
              // Ignore
            }
          }
          return {
            ...prev,
            [targetOrderId]: draft,
          };
        });
        setRemovedVoicePaths((prev) => {
          if (!prev[targetOrderId]) return prev;
          const next = { ...prev };
          delete next[targetOrderId];
          return next;
        });
      },
      onError: (friendlyMsg) => {
        recorderHandleRef.current = null;
        setRecordingOrderId(null);
        setRecordingElapsedSec(0);
        setError(friendlyMsg);
      },
    });

    recorderHandleRef.current = handle;
    if (!handle) {
      setRecordingOrderId(null);
    }
  };

  const handleStopRecording = () => {
    recorderHandleRef.current?.stop();
  };

  const handleCancelRecording = () => {
    recorderHandleRef.current?.cancel();
    recorderHandleRef.current = null;
    setRecordingOrderId(null);
    setRecordingElapsedSec(0);
  };

  const handleRemoveVoiceNote = (targetOrderId: string) => {
    setSaveMessage(null);
    setError(null);

    if (draftVoiceNotes[targetOrderId]) {
      setDraftVoiceNotes((prev) => {
        const next = { ...prev };
        if (next[targetOrderId]) {
          try {
            URL.revokeObjectURL(next[targetOrderId].objectUrl);
          } catch {
            // Ignore
          }
          delete next[targetOrderId];
        }
        return next;
      });
      return;
    }

    if (initialVoicePaths[targetOrderId]) {
      setRemovedVoicePaths((prev) => ({
        ...prev,
        [targetOrderId]: true,
      }));
    }
  };

  const handleSave = async () => {
    if (dirtyOrderIds.length === 0 || saving || recordingOrderId) return;
    stopActiveVoiceSessions();
    setSaving(true);
    setError(null);
    setSaveMessage(null);

    const orderById = new Map(orders.map((o) => [o.orderId, o]));
    const uploadedNewPaths: Record<string, string> = {};
    const obsoleteStoragePaths: string[] = [];

    try {
      // 1. Upload any staged new voice-note recordings first
      for (const id of dirtyOrderIds) {
        const draftAudio = draftVoiceNotes[id];
        if (!draftAudio) continue;

        const row = orderById.get(id);
        const upRes = await uploadVoiceNoteBlob({
          storeId,
          orderDate: row?.orderDate || orderDate || startDate,
          mode: isDsrMode ? 'dsr' : 'otp',
          orderId: id,
          draft: draftAudio,
        });

        if (!upRes.path) {
          // Clean up any files already uploaded during this batch before aborting
          const partialUploaded = Object.values(uploadedNewPaths);
          if (partialUploaded.length > 0) {
            await deleteVoiceNoteFiles(partialUploaded);
          }
          setError(upRes.error || `Failed to upload voice note for order ${id}.`);
          setSaving(false);
          return;
        }

        uploadedNewPaths[id] = upRes.path;
        if (initialVoicePaths[id] && initialVoicePaths[id] !== upRes.path) {
          obsoleteStoragePaths.push(initialVoicePaths[id]);
        }
      }

      // 2. Build atomic RPC payload
      const updates: OrderRcaUpdateInput[] = dirtyOrderIds.map((id) => {
        const item: OrderRcaUpdateInput = {
          orderId: id,
          rca: (draftRcas[id] ?? '').trim() || null,
          remarks: (draftRemarks[id] ?? '').trim() || null,
        };

        if (uploadedNewPaths[id]) {
          item.voiceNotePath = uploadedNewPaths[id];
        } else if (removedVoicePaths[id] && initialVoicePaths[id]) {
          item.voiceNotePath = null;
          obsoleteStoragePaths.push(initialVoicePaths[id]);
        }

        return item;
      });

      const res = isDsrMode
        ? await saveDsrRcas({ storeId, updates })
        : await saveOtpBreachRcas({ storeId, updates });

      if (!res.ok) {
        const newlyUploaded = Object.values(uploadedNewPaths);
        if (newlyUploaded.length > 0) {
          await deleteVoiceNoteFiles(newlyUploaded);
        }
        setError(res.error || 'Failed to save RCA entries.');
        setSaving(false);
        return;
      }

      // 3. Delete superseded/removed voice note files from Storage to keep Free Tier lean
      if (obsoleteStoragePaths.length > 0) {
        void deleteVoiceNoteFiles(obsoleteStoragePaths);
      }

      // 4. Commit clean state
      setInitialRcas({ ...draftRcas });
      const normalizedRemarks: Record<string, string> = {};
      for (const ord of orders) {
        normalizedRemarks[ord.orderId] = (draftRemarks[ord.orderId] ?? '').trim();
      }
      setDraftRemarks(normalizedRemarks);
      setInitialRemarks(normalizedRemarks);

      setInitialVoicePaths((prev) => {
        const next = { ...prev };
        for (const id of dirtyOrderIds) {
          if (uploadedNewPaths[id]) {
            next[id] = uploadedNewPaths[id];
          } else if (removedVoicePaths[id]) {
            delete next[id];
          }
        }
        return next;
      });

      setDraftVoiceNotes((prev) => {
        revokeAllDraftObjectUrls(prev);
        return {};
      });
      setRemovedVoicePaths({});
      setSpeechFeedback({});

      setSaveMessage(
        `Saved ${updates.length} RCA update${updates.length === 1 ? '' : 's'} to database.`
      );
      setSaving(false);
      onSaved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unexpected error saving RCA entries.');
      setSaving(false);
    }
  };

  const showTrackingCol = !isDsrMode;
  const showDistanceCol = !isDsrMode;
  const slotDescription =
    slotHour !== null ? `Slot ${slotHour} (${formatSlotHourLabel(slotHour)})` : 'All Slots';
  const subtitle = isRangeMode
    ? `${storeCode}${riderName ? ` · ${riderName}` : ''} · ${startDate} → ${endDate}`
    : `${storeCode} · ${formattedDate ?? orderDate} (${orderDate}) · ${slotDescription}`;
  const totalCols =
    6 +
    (isRangeMode ? 1 : 0) +
    (showSlotCol ? 1 : 0) +
    (showTrackingCol ? 1 : 0) +
    (showDistanceCol ? 1 : 0);

  return (
    <div className="modal-backdrop" onClick={onClose} role="dialog" aria-modal="true">
      <div
        className="modal-card otp-breached-modal otp-rca-modal"
        style={{
          maxWidth: isRangeMode ? '1380px' : showTrackingCol ? '1320px' : '1080px',
          width: '96vw',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header flex-row items-center justify-between gap-sm">
          <div>
            <h3 className="modal-title" style={{ margin: 0 }}>
              {isDsrMode
                ? riderName
                  ? `BTO (RTO_DELIVERED) Orders — ${riderName}`
                  : 'Submit DSR RCA (RTO_DELIVERED)'
                : 'Submit OTP Breach RCA'}
            </h3>
            <p className="text-xs text-muted" style={{ margin: '0.2rem 0 0' }}>
              {subtitle}
            </p>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onClose}
            aria-label="Close modal"
          >
            ✕
          </button>
        </div>

        <div className="flex-row items-center justify-between gap-sm flex-wrap mt-sm mb-sm">
          <div className="flex-row items-center gap-sm flex-wrap">
            <span className="badge badge-danger">
              {loading
                ? '...'
                : isDsrMode
                ? `${orders.length} RTO ${orders.length === 1 ? 'Order' : 'Orders'}`
                : `${orders.length} Breached ${orders.length === 1 ? 'Order' : 'Orders'}`}
            </span>
            <span className="badge badge-neutral">
              {loading ? '...' : `${filledCount} / ${orders.length} RCA Tagged`}
            </span>
          </div>
          <span className="text-xs text-muted">
            🎙️ Speak keyword/phrase to auto-select RCA &amp; remarks · Max {MAX_VOICE_NOTE_SECONDS}s voice note (30-day auto-cleanup)
          </span>
        </div>

        {error && (
          <div className="alert alert-error mb-sm" role="alert">
            {error}
          </div>
        )}

        {saveMessage && (
          <div className="alert alert-success mb-sm" role="status">
            {saveMessage}
          </div>
        )}

        <div className="table-wrapper" style={{ maxHeight: '55vh', overflowY: 'auto' }}>
          <table className="data-table">
            <thead>
              <tr>
                <th className="text-center" style={{ width: '40px' }}>#</th>
                {isRangeMode && <th>Order Date</th>}
                <th>Rider Name</th>
                <th>Order ID</th>
                {showTrackingCol && <th className="text-center">Tracking URL</th>}
                {showSlotCol && <th className="text-center">Slot</th>}
                {showDistanceCol && <th className="text-right">LM Distance</th>}
                <th className={isDsrMode ? 'text-center' : 'text-right'}>
                  {isDsrMode ? 'Order Status' : 'Time Diff'}
                </th>
                <th style={{ minWidth: '245px' }}>RCA (Dropdown / 🎙️ Voice)</th>
                <th style={{ minWidth: '275px' }}>Remarks &amp; Voice Note</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={totalCols} className="text-center py-md text-muted">
                    {isDsrMode ? 'Loading RTO_DELIVERED orders...' : 'Loading breached orders...'}
                  </td>
                </tr>
              ) : orders.length === 0 ? (
                <tr>
                  <td colSpan={totalCols} className="text-center py-md text-muted">
                    {isDsrMode
                      ? 'No RTO_DELIVERED orders found for this selection.'
                      : 'No OTP+3 breached orders found for this selection.'}
                  </td>
                </tr>
              ) : (
                orders.map((ord, idx) => {
                  const selectedVal = draftRcas[ord.orderId] ?? '';
                  const isListening = listeningOrderId === ord.orderId;
                  const isRecording = recordingOrderId === ord.orderId;
                  const rowFeedback = speechFeedback[ord.orderId];
                  const draftAudio = draftVoiceNotes[ord.orderId];
                  const savedVoicePath = removedVoicePaths[ord.orderId]
                    ? null
                    : (initialVoicePaths[ord.orderId] ?? null);

                  return (
                    <tr key={`${ord.orderId}-${idx}`}>
                      <td className="text-center text-muted font-mono text-xs">{idx + 1}</td>
                      {isRangeMode && (
                        <td className="font-mono text-xs" style={{ whiteSpace: 'nowrap' }}>
                          {ord.orderDate || '—'}
                        </td>
                      )}
                      <td className="font-semibold">{ord.riderName}</td>
                      <td className="font-mono text-xs">{ord.orderId}</td>
                      {showTrackingCol && (
                        <td className="text-center" style={{ whiteSpace: 'nowrap' }}>
                          {ord.trackingUrl ? (
                            <a
                              href={ord.trackingUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={ord.trackingUrl}
                              style={{
                                color: 'var(--accent-blue, #3b82f6)',
                                textDecoration: 'underline',
                                fontWeight: 500,
                                fontSize: '0.78rem',
                              }}
                            >
                              Track Order ↗
                            </a>
                          ) : (
                            <span className="text-muted text-xs">—</span>
                          )}
                        </td>
                      )}
                      {showSlotCol && <td className="text-center">{ord.slotHour ?? '—'}</td>}
                      {showDistanceCol && (
                        <td
                          className="text-right font-mono"
                          style={{ whiteSpace: 'nowrap' }}
                          title={
                            ord.lmDistanceMeters != null
                              ? `${ord.lmDistanceMeters.toLocaleString()} m`
                              : undefined
                          }
                        >
                          {ord.lmDistanceKm != null ? `${ord.lmDistanceKm.toFixed(2)} km` : '—'}
                        </td>
                      )}
                      {isDsrMode ? (
                        <td className="text-center" style={{ whiteSpace: 'nowrap' }}>
                          <span className="badge badge-warning">{ord.status || 'RTO_DELIVERED'}</span>
                        </td>
                      ) : (
                        <td className="text-right font-mono font-bold text-red" style={{ whiteSpace: 'nowrap' }}>
                          {(ord.timeDiffMinutes ?? 0).toFixed(2)} min
                        </td>
                      )}
                      <td>
                        <div className="rca-voice-select-row">
                          <select
                            aria-label={`RCA for order ${ord.orderId}`}
                            className="select-input otp-rca-select"
                            value={selectedVal}
                            onChange={(e) => handleSelectRca(ord.orderId, e.target.value)}
                            disabled={saving}
                          >
                            <option value="">-- Select RCA --</option>
                            {rcaOptions.map((opt) => (
                              <option key={opt} value={opt}>
                                {opt}
                              </option>
                            ))}
                          </select>
                          {speechSupported && (
                            <button
                              type="button"
                              className={`btn-voice-mic ${isListening ? 'btn-voice-mic-active' : ''}`}
                              onClick={() => handleToggleVoiceSelect(ord.orderId)}
                              disabled={saving || Boolean(recordingOrderId)}
                              title={
                                isListening
                                  ? 'Listening... tap to stop'
                                  : 'Speak keyword/phrase (e.g. "traffic near Wakad") to auto-select RCA and fill Remarks'
                              }
                              aria-label={`Voice input RCA for order ${ord.orderId}`}
                            >
                              {isListening ? '⏹' : '🎙️'}
                            </button>
                          )}
                        </div>
                        {isListening && (
                          <div className="rca-voice-feedback rca-voice-listening">
                            Listening{interimSpeechText ? `: "${interimSpeechText}"` : '... speak now'}
                          </div>
                        )}
                        {!isListening && rowFeedback && (
                          <div
                            className={`rca-voice-feedback ${
                              rowFeedback.matched ? 'rca-voice-matched' : 'rca-voice-unmatched'
                            }`}
                            title={rowFeedback.message}
                          >
                            {rowFeedback.message}
                          </div>
                        )}
                      </td>
                      <td>
                        <div className="rca-remarks-cell-stack">
                          <input
                            type="text"
                            aria-label={`Remarks for order ${ord.orderId}`}
                            className="otp-rca-remarks-input"
                            placeholder="Enter or speak custom remarks..."
                            maxLength={300}
                            value={draftRemarks[ord.orderId] ?? ''}
                            onChange={(e) => handleRemarksChange(ord.orderId, e.target.value)}
                            disabled={saving}
                          />

                          <div className="rca-voice-note-bar">
                            {isRecording ? (
                              <>
                                <button
                                  type="button"
                                  className="btn-voice-recording"
                                  onClick={handleStopRecording}
                                  title="Stop and attach voice note"
                                >
                                  ⏹ Stop ({recordingElapsedSec}s / {MAX_VOICE_NOTE_SECONDS}s)
                                </button>
                                <button
                                  type="button"
                                  className="btn-voice-ghost"
                                  onClick={handleCancelRecording}
                                  title="Cancel recording"
                                >
                                  Cancel
                                </button>
                              </>
                            ) : draftAudio ? (
                              <>
                                <VoiceNotePlayerButton
                                  localUrl={draftAudio.objectUrl}
                                  label={`Draft (${draftAudio.durationSec}s)`}
                                  disabled={saving}
                                />
                                {recordingSupported && (
                                  <button
                                    type="button"
                                    className="btn-voice-ghost"
                                    onClick={() => void handleStartRecording(ord.orderId)}
                                    disabled={saving || Boolean(listeningOrderId)}
                                    title="Re-record voice note"
                                  >
                                    ↻ Re-record
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="btn-voice-remove"
                                  onClick={() => handleRemoveVoiceNote(ord.orderId)}
                                  disabled={saving}
                                  title="Discard draft voice note"
                                  aria-label={`Remove draft voice note for order ${ord.orderId}`}
                                >
                                  ✕
                                </button>
                              </>
                            ) : savedVoicePath ? (
                              <>
                                <VoiceNotePlayerButton
                                  storagePath={savedVoicePath}
                                  label="Voice Note"
                                  disabled={saving}
                                />
                                {recordingSupported && (
                                  <button
                                    type="button"
                                    className="btn-voice-ghost"
                                    onClick={() => void handleStartRecording(ord.orderId)}
                                    disabled={saving || Boolean(listeningOrderId)}
                                    title="Replace voice note"
                                  >
                                    ↻ Replace
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="btn-voice-remove"
                                  onClick={() => handleRemoveVoiceNote(ord.orderId)}
                                  disabled={saving}
                                  title="Delete saved voice note on Save"
                                  aria-label={`Delete voice note for order ${ord.orderId}`}
                                >
                                  ✕
                                </button>
                              </>
                            ) : (
                              recordingSupported && (
                                <button
                                  type="button"
                                  className="btn-voice-record"
                                  onClick={() => void handleStartRecording(ord.orderId)}
                                  disabled={saving || Boolean(listeningOrderId) || Boolean(recordingOrderId)}
                                  title={`Record a voice note (max ${MAX_VOICE_NOTE_SECONDS}s)`}
                                  aria-label={`Record voice note for order ${ord.orderId}`}
                                >
                                  ● Voice Note ({MAX_VOICE_NOTE_SECONDS}s)
                                </button>
                              )
                            )}
                          </div>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <div className="modal-footer flex-row items-center justify-between gap-sm mt-md">
          <span className="text-xs text-muted">
            {recordingOrderId
              ? 'Finish or stop voice recording before saving...'
              : dirtyOrderIds.length > 0
              ? `${dirtyOrderIds.length} unsaved change${dirtyOrderIds.length === 1 ? '' : 's'}`
              : 'All changes saved'}
          </span>
          <div className="flex-row items-center gap-xs">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onClose}
              disabled={saving}
            >
              Close
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void handleSave()}
              disabled={loading || saving || Boolean(recordingOrderId) || dirtyOrderIds.length === 0}
            >
              {saving ? 'Saving...' : 'Save RCA'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
