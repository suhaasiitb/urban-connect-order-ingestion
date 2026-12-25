// ==============================================================================
// Planning Section Component
// Replicated layout & UI matching Rider Analytics:
// Top section card, KPI Metric Cards grid, Controls bar, Callout banner,
// and Modern Pivot Table wrapper.
// ==============================================================================

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StoreMaster } from '../domain/types';
import { type UserProfile, isSingleStoreLockedUser } from '../services/authService';
import {
  type DayPlanningSummary,
  type SlotPlanningRow,
  ensurePlanningDailyDphSnapshot,
  exportPlanningToExcel,
  fetchPlanningForDate,
  fetchStoreSnopForecast,
  fetchStoreTargetDphForDate,
  getAvailableForecastDates,
  getDefaultPlanningDate,
  getStoreTargetDphForDateSync,
  getStoreTargetDphSync,
  recalculatePlanningWithDph,
  saveStoreTargetDph,
  subscribeStoreTargetDph,
} from '../services/planningService';
import {
  type RiderAttendanceRecord,
  type StoreAttendanceSummary,
  buildAttendanceSummary,
  fetchStoreAttendanceDates,
  fetchStoreRiderAttendance,
  getStoreTodayIsoDate,
  subscribeStoreRiderAttendance,
} from '../services/riderAttendanceService';
import { STORE_RIDER_SHIFTS_CHANGED_EVENT } from '../services/riderShiftService';
import {
  createSnapshotEnvironment,
  renderAndDownloadSnapshot,
} from '../utils/snapshotExport';
import { RiderAttendanceModal } from './RiderAttendanceModal';
import { PlannedTurnUpRidersModal } from './PlannedTurnUpRidersModal';
import { PlanVsActualAuditView } from './PlanVsActualAuditView';
import { SnapshotButton, type SnapshotStatus } from './SnapshotButton';

export interface PlanningSectionProps {
  stores: StoreMaster[];
  selectedStoreId: string;
  onSelectStoreId: (storeId: string) => void;
  currentUser?: UserProfile | null;
  onNavigateToUploadSnop?: () => void;
  planningMode?: 'FORWARD_PLAN' | 'PLAN_VS_ACTUAL_AUDIT';
  onChangePlanningMode?: (mode: 'FORWARD_PLAN' | 'PLAN_VS_ACTUAL_AUDIT') => void;
}

export const PlanningSection: React.FC<PlanningSectionProps> = ({
  stores,
  selectedStoreId,
  onSelectStoreId,
  currentUser,
  onNavigateToUploadSnop,
  planningMode: controlledMode,
  onChangePlanningMode,
}) => {
  const selectedStore =
    stores.find((s) => s.id === selectedStoreId) ?? stores[0] ?? null;
  const isStoreUser = isSingleStoreLockedUser(currentUser);

  // Available SNOP forecast + saved historical attendance dates for this store
  const [availableDates, setAvailableDates] = useState<string[]>([]);
  const [savedAttendanceDates, setSavedAttendanceDates] = useState<Set<string>>(new Set());
  const [selectedDate, setSelectedDate] = useState<string>('');
  const selectedDateRef = useRef<string>('');
  selectedDateRef.current = selectedDate;

  const storeTimeZone = selectedStore?.timezone || 'Asia/Kolkata';
  const todayStr = useMemo(() => getStoreTodayIsoDate(storeTimeZone), [storeTimeZone]);
  const isHistoricalDate = Boolean(selectedDate && selectedDate < todayStr);

  // Target DPH state
  const [targetDph, setTargetDph] = useState<number>(() =>
    getStoreTargetDphSync(selectedStore?.store_code || 'TMK7')
  );
  const [dphInput, setDphInput] = useState<string>(() =>
    String(getStoreTargetDphSync(selectedStore?.store_code || 'TMK7'))
  );
  const [isEditingDph, setIsEditingDph] = useState(false);
  const [isSavingDph, setIsSavingDph] = useState(false);
  const [dphSaveNotice, setDphSaveNotice] = useState<string | null>(null);

  // Planning summary and slot metrics
  const [summary, setSummary] = useState<DayPlanningSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Rider attendance state for tomorrow / selected date
  const [attendanceSummary, setAttendanceSummary] = useState<StoreAttendanceSummary | null>(null);
  const [isAttendanceModalOpen, setIsAttendanceModalOpen] = useState(false);
  const [forecastRevision, setForecastRevision] = useState(0);

  // Turn-Up Riders popup modal state
  const [selectedTurnUpSlot, setSelectedTurnUpSlot] = useState<SlotPlanningRow | null>(null);
  const [isTurnUpModalOpen, setIsTurnUpModalOpen] = useState(false);

  // Screenshot capture state for Hourly Slot Planning Table
  const planningSnapshotRef = useRef<HTMLDivElement | null>(null);
  const [takingScreenshot, setTakingScreenshot] = useState(false);
  const [screenshotStatus, setScreenshotStatus] = useState<SnapshotStatus>('idle');

  const handleTakeScreenshot = async () => {
    const targetEl = planningSnapshotRef.current;
    if (!targetEl || !summary || summary.slots.length === 0 || takingScreenshot) {
      return;
    }

    setTakingScreenshot(true);
    setScreenshotStatus('idle');

    const minWidth = Math.max(1120, targetEl.scrollWidth || 1120);
    const { offscreenHost, captureTarget, bgColor } = createSnapshotEnvironment(
      minWidth,
      'analytics-container planning-container'
    );
    captureTarget.style.padding = '16px';

    try {
      if (document.fonts?.ready) {
        await document.fonts.ready;
      }

      const cloned = targetEl.cloneNode(true) as HTMLElement;
      cloned.querySelectorAll('[data-snapshot-exclude="true"]').forEach((el) => el.remove());

      // Ensure full table is expanded without scrollbars or height clipping
      const clonedWrapper = cloned.querySelector('.planning-table-wrapper') as HTMLElement | null;
      if (clonedWrapper) {
        clonedWrapper.style.overflow = 'visible';
        clonedWrapper.style.maxHeight = 'none';
      }

      captureTarget.appendChild(cloned);

      await renderAndDownloadSnapshot({
        rootContainer: targetEl,
        offscreenHost,
        captureTarget,
        bgColor,
        minWidth,
        fileName: `Hourly-Slot-Plan-${selectedStore?.store_code || 'Store'}-${selectedDate || 'plan'}.png`,
      });

      setScreenshotStatus('saved');
      window.setTimeout(() => setScreenshotStatus('idle'), 2200);
    } catch (err) {
      console.error('Failed to capture Hourly Slot Planning screenshot:', err);
      setScreenshotStatus('error');
      window.setTimeout(() => setScreenshotStatus('idle'), 3000);
    } finally {
      offscreenHost.remove();
      setTakingScreenshot(false);
    }
  };

  // Tab mode: Forward Slot Plan vs Plan vs Actual Audit
  const [internalPlanningMode, setInternalPlanningMode] = useState<'FORWARD_PLAN' | 'PLAN_VS_ACTUAL_AUDIT'>('FORWARD_PLAN');
  const planningMode = controlledMode ?? internalPlanningMode;
  const setPlanningMode = (mode: 'FORWARD_PLAN' | 'PLAN_VS_ACTUAL_AUDIT') => {
    setInternalPlanningMode(mode);
    onChangePlanningMode?.(mode);
  };

  // Load available forecast + historical attendance dates whenever store changes
  useEffect(() => {
    if (!selectedStore) return;
    const storeCode = selectedStore.store_code;
    const tz = selectedStore.timezone || 'Asia/Kolkata';

    // 1. Instant local read from cache / seed
    const localDates = getAvailableForecastDates(storeCode);
    setAvailableDates(localDates);

    const initialDph = getStoreTargetDphSync(storeCode);
    setTargetDph(initialDph);
    setDphInput(String(initialDph));

    // Display next dates data from current date by default (e.g. tomorrow or nearest upcoming forecast date)
    setSelectedDate((prev) => {
      if (prev && localDates.includes(prev)) return prev;
      return getDefaultPlanningDate(localDates, tz);
    });

    // 2. Asynchronously fetch SNOP forecast + ALL saved historical attendance dates in parallel
    let isCancelled = false;
    void Promise.all([
      fetchStoreSnopForecast(storeCode),
      fetchStoreAttendanceDates(storeCode),
    ]).then(([records, attDates]) => {
      if (isCancelled) return;
      const snopDates = Array.from(new Set(records.map((r) => r.dateStr))).sort();
      const mergedDates = Array.from(new Set([...snopDates, ...attDates])).sort();
      setSavedAttendanceDates(new Set(attDates));
      if (mergedDates.length > 0) {
        setAvailableDates(mergedDates);
        setSelectedDate((prev) => {
          if (prev && mergedDates.includes(prev)) return prev;
          return getDefaultPlanningDate(snopDates.length > 0 ? snopDates : mergedDates, tz);
        });
        setForecastRevision((v) => v + 1);
      }
    });

    // Realtime subscription for cross-session / multi-tab global DPH updates
    const unsubscribe = subscribeStoreTargetDph(storeCode, (newDph) => {
      const currDate = selectedDateRef.current;
      // Do not let global store DPH updates overwrite a past historical date's snapshotted DPH
      if (!currDate || currDate >= getStoreTodayIsoDate(tz)) {
        setTargetDph(newDph);
        setDphInput(String(newDph));
        setSummary((prev) => (prev ? recalculatePlanningWithDph(prev, newDph) : null));
      }
    });

    // In-tab event listener for new SNOP uploads
    const handleSnopSaved = (e: Event) => {
      const custom = e as CustomEvent<{ warehouseId?: string }>;
      if (
        !custom.detail?.warehouseId ||
        custom.detail.warehouseId.toUpperCase().trim() === storeCode.toUpperCase().trim()
      ) {
        const freshDates = getAvailableForecastDates(storeCode);
        setAvailableDates((prev) => Array.from(new Set([...prev, ...freshDates])).sort());
        setForecastRevision((v) => v + 1);
      }
    };
    window.addEventListener('snop_forecast_saved', handleSnopSaved);

    return () => {
      isCancelled = true;
      unsubscribe();
      window.removeEventListener('snop_forecast_saved', handleSnopSaved);
    };
  }, [selectedStore]);

  // Sync per-date Target DPH whenever store or selectedDate changes
  useEffect(() => {
    if (!selectedStore || !selectedDate) return;
    const storeCode = selectedStore.store_code;

    const syncDph = getStoreTargetDphForDateSync(storeCode, selectedDate);
    setTargetDph(syncDph);
    setDphInput(String(syncDph));

    let isCancelled = false;
    void fetchStoreTargetDphForDate(storeCode, selectedDate).then((val) => {
      if (isCancelled) return;
      setTargetDph(val);
      setDphInput(String(val));
      setSummary((prev) =>
        prev && prev.dateStr === selectedDate ? recalculatePlanningWithDph(prev, val) : prev
      );
    });

    return () => {
      isCancelled = true;
    };
  }, [selectedStore, selectedDate]);

  // Load planning calculation for selected date and target DPH
  const loadPlanningData = useCallback(async () => {
    if (!selectedStore || !selectedDate) return;
    setLoading(true);
    setError(null);

    try {
      const res = await fetchPlanningForDate({
        storeId: selectedStore.id,
        warehouseId: selectedStore.store_code,
        dateStr: selectedDate,
        targetDph,
        timeZone: selectedStore.timezone || 'Asia/Kolkata',
      });
      setSummary(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(`Failed to calculate planning data: ${msg}`);
    } finally {
      setLoading(false);
    }
  }, [selectedStore, selectedDate, targetDph]);

  useEffect(() => {
    void loadPlanningData();
  }, [loadPlanningData]);

  // Re-load planning calculations when remote forecast sync finishes
  useEffect(() => {
    if (forecastRevision > 0) {
      void loadPlanningData();
    }
  }, [forecastRevision, loadPlanningData]);

  // Load Attendance Summary and subscribe to real-time attendance changes
  useEffect(() => {
    if (!selectedStore || !selectedDate) return;
    const storeCode = selectedStore.store_code;

    void fetchStoreRiderAttendance({
      storeId: selectedStore.id,
      warehouseId: storeCode,
      attendanceDate: selectedDate,
      timeZone: storeTimeZone,
    }).then((att) => {
      setAttendanceSummary(att);
    });

    const unsubAttendance = subscribeStoreRiderAttendance(
      storeCode,
      selectedDate,
      (newSummary) => {
        setAttendanceSummary(newSummary);
        void loadPlanningData();
      },
      selectedStore.id
    );

    // In-tab event listener for rider shifts updates (recalibrates PLANNED TURN-UP instantly for today/future dates)
    const handleShiftsUpdated = (e: Event) => {
      const custom = e as CustomEvent<{ storeId?: string }>;
      if (!custom.detail?.storeId || custom.detail.storeId === selectedStore.id) {
        void fetchStoreRiderAttendance({
          storeId: selectedStore.id,
          warehouseId: storeCode,
          attendanceDate: selectedDate,
          timeZone: storeTimeZone,
        }).then((att) => {
          setAttendanceSummary(att);
        });
        void loadPlanningData();
      }
    };
    window.addEventListener(STORE_RIDER_SHIFTS_CHANGED_EVENT, handleShiftsUpdated);

    return () => {
      unsubAttendance();
      window.removeEventListener(STORE_RIDER_SHIFTS_CHANGED_EVENT, handleShiftsUpdated);
    };
  }, [selectedStore, selectedDate, storeTimeZone, loadPlanningData]);

  // Keep open turn-up modal in sync when summary is recalibrated
  useEffect(() => {
    if (isTurnUpModalOpen && selectedTurnUpSlot && summary) {
      const freshSlot = summary.slots.find((s) => s.hour === selectedTurnUpSlot.hour);
      if (freshSlot && freshSlot !== selectedTurnUpSlot) {
        setSelectedTurnUpSlot(freshSlot);
      }
    }
  }, [summary, isTurnUpModalOpen, selectedTurnUpSlot]);

  const handleAttendanceSaved = (updatedRecords: RiderAttendanceRecord[]) => {
    const storeCode = selectedStore?.store_code || 'TMK7';
    const newSummary = buildAttendanceSummary(
      storeCode,
      selectedDate,
      updatedRecords,
      selectedStore?.id
    );
    setAttendanceSummary(newSummary);
    setSavedAttendanceDates((prev) => {
      const next = new Set(prev);
      next.add(selectedDate);
      return next;
    });
    setAvailableDates((prev) =>
      prev.includes(selectedDate) ? prev : [...prev, selectedDate].sort()
    );
    // Freeze this date's Target DPH snapshot alongside the saved attendance
    void ensurePlanningDailyDphSnapshot(
      storeCode,
      selectedDate,
      targetDph,
      currentUser?.email || 'User'
    );
    void loadPlanningData();
  };

  // Handle changing DPH input with live recalculation of Required Riders, Turn-Up & Status
  const handleDphInputChange = (valStr: string) => {
    setDphInput(valStr);
    const parsed = parseFloat(valStr);
    if (!isNaN(parsed) && parsed > 0) {
      setTargetDph(parsed);
      setSummary((prev) => (prev ? recalculatePlanningWithDph(prev, parsed) : null));
    }
  };

  // Quick increment/decrement stepper for Target DPH (+0.1 / -0.1)
  const handleStepDph = (delta: number) => {
    const nextVal = Math.max(0.5, Math.min(10, Math.round((targetDph + delta) * 10) / 10));
    setDphInput(nextVal.toFixed(1));
    setTargetDph(nextVal);
    setSummary((prev) => (prev ? recalculatePlanningWithDph(prev, nextVal) : null));
    void saveStoreTargetDph(
      selectedStore?.store_code || 'TMK7',
      nextVal,
      currentUser?.email || 'User',
      selectedDate,
      storeTimeZone
    );
  };

  // Save updated DPH to Supabase and persist (per-date snapshot + global default for today/future)
  const handleSaveDph = async () => {
    const parsed = parseFloat(dphInput);
    if (isNaN(parsed) || parsed <= 0) {
      setDphSaveNotice('Invalid DPH: Must be a positive number greater than 0.');
      return;
    }

    // Immediately recalculate summary
    setTargetDph(parsed);
    setSummary((prev) => (prev ? recalculatePlanningWithDph(prev, parsed) : null));

    setIsSavingDph(true);
    setDphSaveNotice(null);

    const storeCode = selectedStore?.store_code || 'TMK7';
    const res = await saveStoreTargetDph(
      storeCode,
      parsed,
      currentUser?.email || 'User',
      selectedDate,
      storeTimeZone
    );

    setIsSavingDph(false);
    if (res.ok) {
      setIsEditingDph(false);
      setDphSaveNotice(
        isHistoricalDate
          ? `✓ Saved ${parsed.toFixed(2)} DPH for ${selectedDate}`
          : `✓ Target DPH saved (${parsed.toFixed(2)})`
      );
      setTimeout(() => setDphSaveNotice(null), 3000);
    } else {
      setDphSaveNotice(res.error || 'Failed to save DPH.');
    }
  };

  const handleCancelDphEdit = () => {
    setDphInput(String(targetDph));
    setIsEditingDph(false);
    setDphSaveNotice(null);
  };

  // Date navigation helpers (supports stepping across all available dates or any calendar day)
  const shiftIsoDateByDays = (dateStr: string, delta: number): string => {
    if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr;
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
    dt.setUTCDate(dt.getUTCDate() + delta);
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
  };

  const currentIndex = useMemo(
    () => availableDates.indexOf(selectedDate),
    [availableDates, selectedDate]
  );

  const handlePrevDate = () => {
    if (currentIndex > 0) {
      setSelectedDate(availableDates[currentIndex - 1]);
    } else if (selectedDate) {
      setSelectedDate(shiftIsoDateByDays(selectedDate, -1));
    }
  };

  const handleNextDate = () => {
    if (currentIndex >= 0 && currentIndex < availableDates.length - 1) {
      setSelectedDate(availableDates[currentIndex + 1]);
    } else if (selectedDate) {
      setSelectedDate(shiftIsoDateByDays(selectedDate, 1));
    }
  };

  // Format date display for selector
  const formattedSelectedDate = useMemo(() => {
    if (!selectedDate) return '';
    try {
      const d = new Date(`${selectedDate}T00:00:00`);
      return d.toLocaleDateString('en-GB', {
        weekday: 'short',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      });
    } catch {
      return selectedDate;
    }
  }, [selectedDate]);

  return (
    <div className="analytics-container">
      {/* 1. Above Section: Store Selector Card */}
      <div className="section-card">
        <div className="flex-row items-center justify-between gap-md flex-wrap">
          <div className="store-selector-group">
            <span className="field-label">Store:</span>
            {isStoreUser ? (
              <div className="store-badge-locked flex-row items-center gap-xs">
                <span className="badge badge-primary">{selectedStore?.store_code}</span>
                <strong>{selectedStore?.store_name}</strong>
              </div>
            ) : (
              <select
                id="planning-store-select"
                className="select-input"
                value={selectedStoreId}
                onChange={(e) => onSelectStoreId(e.target.value)}
                disabled={loading}
              >
                {stores.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.store_code} — {s.store_name}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>
      </div>

      {/* Conditional View: Plan vs Actual Audit vs Forward Slot Plan */}
      {planningMode === 'PLAN_VS_ACTUAL_AUDIT' && selectedStore ? (
        <PlanVsActualAuditView
          selectedStore={selectedStore}
          currentUserName={currentUser?.full_name || currentUser?.phone || 'Admin'}
          onNavigateToForwardPlan={() => setPlanningMode('FORWARD_PLAN')}
        />
      ) : (
        <>
          {/* 2. Top Quick KPI Metric Cards (Replicating Rider Analytics kpi-grid & kpi-card) */}
          <div className="kpi-grid planning-compact-kpi">
        {/* Card 1: Total Projected Orders */}
        <div className="kpi-card">
          <div className="kpi-header-row">
            <span className="kpi-label">Total Projected Orders</span>
          </div>
          <strong className="kpi-value text-blue">
            {loading ? '...' : summary?.totalProjectedOrders.toLocaleString() ?? 0}
          </strong>
          <span className="kpi-sub">
            Slots 6 AM – 11 PM ({summary?.slots.length ?? 18} operational slots)
          </span>
        </div>

        {/* Card 2: Peak Required Riders - Morning (6 AM – 3 PM) */}
        <div className="kpi-card">
          <div className="kpi-header-row">
            <span className="kpi-label">PEAK REQUIRED RIDERS - Morning</span>
            {summary && (
              <span
                className="badge badge-secondary"
                style={{ fontSize: '0.68rem', padding: '1px 6px' }}
                title={`Morning Shift Peak Slot: Hour ${summary.peakMorning?.hour ?? 6} (${summary.peakMorning?.slotLabel ?? '6 AM'})`}
              >
                Slot {summary.peakMorning?.hour ?? 6} ({summary.peakMorning?.slotLabel ?? '6 AM'})
              </span>
            )}
          </div>
          <strong className="kpi-value text-amber">
            {loading ? '...' : summary?.peakMorning?.requiredRiders ?? 0}
          </strong>
          <span className="kpi-sub">
            Peak Demand: <strong>{summary?.peakMorning?.projectedOrders.toLocaleString() ?? 0} orders</strong> (6 AM – 3 PM)
          </span>
        </div>

        {/* Card 3: Peak Required Riders - 2nd (3 PM – 12 AM) */}
        <div className="kpi-card">
          <div className="kpi-header-row">
            <span className="kpi-label">PEAK REQUIRED RIDERS - 2nd</span>
            {summary && (
              <span
                className="badge badge-secondary"
                style={{ fontSize: '0.68rem', padding: '1px 6px' }}
                title={`2nd Shift Peak Slot: Hour ${summary.peakSecond?.hour ?? 15} (${summary.peakSecond?.slotLabel ?? '3 PM'})`}
              >
                Slot {summary.peakSecond?.hour ?? 15} ({summary.peakSecond?.slotLabel ?? '3 PM'})
              </span>
            )}
          </div>
          <strong className="kpi-value text-amber">
            {loading ? '...' : summary?.peakSecond?.requiredRiders ?? 0}
          </strong>
          <span className="kpi-sub">
            Peak Demand: <strong>{summary?.peakSecond?.projectedOrders.toLocaleString() ?? 0} orders</strong> (3 PM – 12 AM)
          </span>
        </div>

        {/* Card 4: Planned Workforce Balance */}
        <div className="kpi-card">
          <div className="kpi-header-row">
            <span className="kpi-label">PLANNED WORKFORCE BALANCE</span>
            {summary && (
              <span
                className={`badge ${
                  summary.netTurnUpDelta < 0
                    ? 'badge-danger'
                    : summary.netTurnUpDelta > 0
                    ? 'badge-success'
                    : 'badge-secondary'
                }`}
                style={{ fontSize: '0.68rem', padding: '1px 6px' }}
              >
                {summary.netTurnUpDelta > 0
                  ? `+${summary.netTurnUpDelta} Surplus`
                  : summary.netTurnUpDelta < 0
                  ? `${summary.netTurnUpDelta} Short`
                  : 'Balanced'}
              </span>
            )}
          </div>
          <strong
            className={`kpi-value ${
              (summary?.netTurnUpDelta ?? 0) < 0
                ? 'text-red'
                : (summary?.netTurnUpDelta ?? 0) > 0
                ? 'text-green'
                : 'text-slate'
            }`}
          >
            {loading
              ? '...'
              : `${attendanceSummary?.presentCount ?? summary?.attendancePresentCount ?? 0} Present`}
          </strong>
          <span className="kpi-sub">
            {attendanceSummary ? (
              <>
                Active: <strong>{attendanceSummary.totalRiders}</strong> | Peak Slot: <strong>{summary?.peakTurnUp ?? 0} riders</strong>
              </>
            ) : (
              'Attendance unmarked'
            )}
          </span>
        </div>
      </div>

      {/* Error Alert */}
      {error && (
        <div className="alert-box alert-box-warning my-sm" role="alert">
          <strong>Planning Error:</strong> {error}
        </div>
      )}

      {/* SNOP Data Notice if missing */}
      {summary && !summary.hasSnopData && (
        <div className="alert-box alert-box-warning my-sm" role="alert">
          {isHistoricalDate && summary.hasAttendanceData ? (
            <>
              <strong>Historical Attendance Loaded for {formattedSelectedDate}</strong>{' '}
              ({summary.attendancePresentCount ?? 0} Present riders preserved). SNOP forecast rows for this earlier date were overwritten prior to history retention; future SNOP uploads preserve all historical dates automatically.
            </>
          ) : (
            <>
              <strong>No SNOP Forecast data for {formattedSelectedDate}.</strong>{' '}
              Upload a forecast file for this date in Data Ingestion, or choose another date from the dropdown or calendar.
            </>
          )}
        </div>
      )}

      {/* 3. Primary Table Section Card (Replicating Rider Analytics perf-card) */}
      <div className="section-card perf-card planning-perf-card">
        {/* Section Header */}
        <div className="perf-section-header">
          <div className="flex-row items-center justify-between gap-md flex-wrap">
            <div>
              <h3 className="section-title editorial-serif-heading">Hourly Slot Planning Table</h3>
              <p className="section-subtitle">
                Slot-wise projected demand and required rider workforce against historical turn-up for{' '}
                <strong>{selectedStore?.store_code} — {selectedStore?.store_name}</strong>.
              </p>
            </div>

            {onNavigateToUploadSnop && (
              <button
                type="button"
                className="btn btn-secondary btn-manage-shifts"
                onClick={onNavigateToUploadSnop}
                title="Upload or rewrite SNOP Forecast in Data Ingestion"
              >
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="17 8 12 3 7 8" />
                  <line x1="12" y1="3" x2="12" y2="15" />
                </svg>
                <span>Ingest SNOP</span>
              </button>
            )}
          </div>
        </div>

        {/* Controls Toolbar (Replicating Rider Analytics perf-controls-bar) */}
        <div className="perf-controls-bar">
          <div className="perf-controls-left">
            {/* Planning Date Dropdown */}
            <div className="perf-filter-group">
              <label htmlFor="planning-date-select" className="perf-control-label">
                Planning Date:
              </label>
              <div className="custom-select-wrapper">
                <select
                  id="planning-date-select"
                  className="perf-dropdown-select"
                  value={selectedDate}
                  onChange={(e) => setSelectedDate(e.target.value)}
                  disabled={loading}
                >
                  {availableDates.map((dStr) => {
                    const dObj = new Date(`${dStr}T00:00:00`);
                    const label = dObj.toLocaleDateString('en-GB', {
                      weekday: 'short',
                      day: '2-digit',
                      month: 'short',
                      year: 'numeric',
                    });
                    const hasSavedAtt = savedAttendanceDates.has(dStr);
                    return (
                      <option key={dStr} value={dStr}>
                        {hasSavedAtt ? `${label} ✓` : label}
                      </option>
                    );
                  })}
                  {!availableDates.includes(selectedDate) && selectedDate && (
                    <option value={selectedDate}>{formattedSelectedDate || selectedDate}</option>
                  )}
                </select>
                <span className="select-chevron" aria-hidden="true">
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 20 20"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                  >
                    <path
                      d="M6 8l4 4 4-4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </span>
              </div>
            </div>

            {/* Calendar Picker for Any Historical or Future Planning Date */}
            <div className="perf-filter-group">
              <label htmlFor="planning-date-picker" className="perf-control-label">
                Calendar:
              </label>
              <input
                type="date"
                id="planning-date-picker"
                className="perf-dropdown-select perf-date-picker-input"
                value={selectedDate}
                onChange={(e) => {
                  if (e.target.value) {
                    setSelectedDate(e.target.value);
                  }
                }}
                disabled={loading}
                title="Pick any historical or upcoming planning date"
                aria-label="Pick any planning date"
              />
            </div>

            {/* Prev / Next Day navigation */}
            <div className="segmented-control">
              <button
                type="button"
                className="segmented-btn"
                onClick={handlePrevDate}
                disabled={!selectedDate || loading}
                title="Previous Day"
              >
                ‹ Prev
              </button>
              <button
                type="button"
                className="segmented-btn"
                onClick={handleNextDate}
                disabled={!selectedDate || loading}
                title="Next Day"
              >
                Next ›
              </button>
            </div>

            {/* Target DPH Segmented Control & Inline Editor */}
            <div className="perf-filter-group">
              <span className="perf-control-label">Target DPH:</span>
              {!isEditingDph ? (
                <div className="segmented-control">
                  <button
                    type="button"
                    className="segmented-btn"
                    onClick={() => handleStepDph(-0.1)}
                    title="Decrease DPH by 0.1 (recalculates immediately)"
                  >
                    −
                  </button>
                  <span
                    className="segmented-btn segmented-btn-active dph-active-pill font-mono font-bold"
                  >
                    {targetDph.toFixed(2)} DPH
                  </span>
                  <button
                    type="button"
                    className="segmented-btn"
                    onClick={() => handleStepDph(0.1)}
                    title="Increase DPH by 0.1 (recalculates immediately)"
                  >
                    +
                  </button>
                  <button
                    type="button"
                    className="segmented-btn"
                    onClick={() => {
                      setDphInput(String(targetDph));
                      setIsEditingDph(true);
                    }}
                    title="Edit Target DPH value"
                  >
                    ✏️ Edit
                  </button>
                </div>
              ) : (
                <div className="custom-range-inline-picker">
                  <input
                    type="number"
                    step="0.05"
                    min="0.5"
                    max="10"
                    className="custom-range-date-input"
                    style={{ width: '75px', fontWeight: 'bold', textAlign: 'center' }}
                    value={dphInput}
                    onChange={(e) => handleDphInputChange(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleSaveDph();
                      if (e.key === 'Escape') handleCancelDphEdit();
                    }}
                    disabled={isSavingDph}
                    autoFocus
                  />
                  <button
                    type="button"
                    className="btn-apply-custom"
                    onClick={() => void handleSaveDph()}
                    disabled={isSavingDph}
                  >
                    {isSavingDph ? 'Saving...' : 'Save'}
                  </button>
                  <button
                    type="button"
                    className="segmented-btn"
                    onClick={handleCancelDphEdit}
                    disabled={isSavingDph}
                  >
                    Cancel
                  </button>
                </div>
              )}
              {dphSaveNotice && (
                <span className="text-xs text-green font-semibold ml-xs">
                  {dphSaveNotice}
                </span>
              )}
            </div>
          </div>

          {/* Right Actions: Mark Attendance, Refresh, and Export Excel */}
          <div className="perf-actions-right">
            <button
              type="button"
              className={`btn-mark-attendance ${attendanceSummary && attendanceSummary.presentCount > 0 ? 'has-attendance' : ''}`}
              onClick={() => setIsAttendanceModalOpen(true)}
              title="Mark next day's rider attendance and populate expected slot turn-up"
            >
              <span style={{ fontSize: '1rem', lineHeight: 1 }}>📋</span>
              <span>
                {attendanceSummary && attendanceSummary.presentCount > 0
                  ? `Attendance: ${attendanceSummary.presentCount} Present`
                  : 'Mark Attendance'}
              </span>
              {(!attendanceSummary || attendanceSummary.presentCount === 0) ? (
                <span className="attendance-unmarked-badge">Unmarked</span>
              ) : (
                <span className="attendance-badge-present">
                  {attendanceSummary.presentCount}/{attendanceSummary.totalRiders}
                </span>
              )}
            </button>

            <button
              type="button"
              className="btn btn-secondary btn-sm perf-btn-refresh"
              onClick={() => void loadPlanningData()}
              disabled={loading}
              title="Refresh planning calculations"
            >
              <svg
                className={`btn-icon ${loading ? 'spin-icon' : ''}`}
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
              >
                <path
                  d="M23 4v6h-6M1 20v-6h6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <path
                  d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <span>{loading ? 'Refreshing...' : 'Refresh'}</span>
            </button>

            <button
              type="button"
              className="btn-export-excel"
              onClick={() =>
                summary && exportPlanningToExcel(summary, selectedStore?.store_name || '')
              }
              disabled={!summary || summary.slots.length === 0}
              title="Download Planning Sheet as Excel"
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
              >
                <path
                  d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <polyline
                  points="7 10 12 15 17 10"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <line
                  x1="12"
                  y1="15"
                  x2="12"
                  y2="3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <span>Export Excel</span>
            </button>

            <SnapshotButton
              loading={takingScreenshot}
              status={screenshotStatus}
              disabled={!summary || summary.slots.length === 0 || loading}
              title="Download Hourly Slot Planning Table as PNG image"
              labels={{
                idle: 'Take Screenshot',
                loading: 'Capturing...',
                saved: 'Saved PNG',
                error: 'Retry Screenshot',
              }}
              onClick={() => void handleTakeScreenshot()}
            />
          </div>
        </div>

        {/* Snapshot Target: Callout Banner + Hourly Slot Planning Table */}
        <div ref={planningSnapshotRef}>
        {/* Callout Banner (Replicating Rider Analytics .perf-view-callout) */}
        {summary && (
          <div className="perf-view-callout callout-summary">
            <div className="callout-left">
              <span className="callout-badge">
                {isHistoricalDate ? 'Historical Snapshot' : 'Operations Plan'}
              </span>
              <span className="callout-text">
                Displaying hourly order projections for <strong>{formattedSelectedDate}</strong> with required workforce sizing computed at <strong>{targetDph.toFixed(2)} DPH</strong> [<code>CEIL(Orders ÷ DPH)</code>] and turn-up from marked attendance ({attendanceSummary?.presentCount ?? summary?.attendancePresentCount ?? 0} Present).
              </span>
            </div>
            <span className="text-secondary text-xs">
              Store: <strong>{selectedStore?.store_code}</strong> ({availableDates.length} dates available)
            </span>
          </div>
        )}

        {/* Table Wrapper (Replicating Rider Analytics .perf-table-wrapper & .perf-pivot-table) */}
        <div className="perf-table-wrapper planning-table-wrapper">
          <table
            className="perf-pivot-table"
            aria-label="Hourly Slot Planning Table"
          >
            <thead>
              <tr className="tier1-header-row modern-summary-header">
                <th
                  className="th-rider-name sticky-col text-center"
                  style={{ minWidth: '85px', width: '95px', textAlign: 'center' }}
                >
                  <div className="th-content th-content-center" style={{ justifyContent: 'center', textAlign: 'center' }}>
                    <span>Slot Window</span>
                  </div>
                </th>

                <th className="th-avg-group text-center">
                  <div className="th-content th-content-center">
                    <span>Projected Orders</span>
                  </div>
                </th>

                <th
                  className="th-avg-group th-required-riders text-center"
                >
                  <div className="th-content th-content-center">
                    <span>Required Riders</span>
                  </div>
                </th>

                <th className="th-avg-group text-center">
                  <div className="th-content th-content-center">
                    <span>Planned Turn-Up</span>
                  </div>
                </th>

                <th className="th-avg-group text-center">
                  <div className="th-content th-content-center">
                    <span>Status</span>
                  </div>
                </th>
              </tr>
            </thead>
            <tbody>
              {summary?.slots.map((s) => {
                const isDeficit = s.status === 'deficit';
                const isSurplus = s.status === 'surplus';

                return (
                  <tr key={s.hour} className="perf-data-row">
                    {/* Slot Window (strictly hour number, e.g. 6) */}
                    <td
                      className="td-rider-name sticky-col text-center font-bold"
                      style={{ textAlign: 'center' }}
                    >
                      {s.hour}
                    </td>

                    {/* Projected Orders */}
                    <td className="td-active text-center font-semibold text-blue">
                      {s.projectedOrders > 0 ? s.projectedOrders.toLocaleString() : '0'}
                    </td>

                    {/* Required Riders */}
                    <td
                      className="td-active td-required-riders text-center"
                    >
                      <strong className="text-blue font-extrabold text-base">
                        {s.requiredRiders}
                      </strong>
                    </td>

                    {/* Planned Turn-Up (populated from marked attendance / scheduled shift timings) */}
                    <td className="td-active text-center font-medium td-turnup-interactive">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedTurnUpSlot(s);
                          setIsTurnUpModalOpen(true);
                        }}
                        className={`btn-slot-turnup-trigger ${s.plannedTurnUp > 0 ? 'turnup-active' : 'turnup-zero'}`}
                        title={`Click to view riders planned for Slot ${s.hour} (${s.slotLabel})`}
                      >
                        <span className="turnup-number">
                          {s.plannedTurnUp}
                        </span>
                        <span className="turnup-icon-indicator" aria-hidden="true">
                          👥
                        </span>
                      </button>
                    </td>

                    {/* Status Column with Coloured Gradient Font for Short vs Surplus */}
                    <td className="td-active text-center">
                      {s.requiredRiders === 0 && s.plannedTurnUp === 0 ? (
                        <span className="text-muted">—</span>
                      ) : isDeficit ? (
                        <span className="status-pill status-pill-short">
                          <span className="status-symbol">⚠</span>
                          <span className="status-gradient-short">
                            {s.deltaTurnUpVsRequired} Short
                          </span>
                        </span>
                      ) : isSurplus ? (
                        <span className="status-pill status-pill-surplus">
                          <span className="status-symbol">✓</span>
                          <span className="status-gradient-surplus">
                            +{s.deltaTurnUpVsRequired} Surplus
                          </span>
                        </span>
                      ) : (
                        <span className="status-pill status-pill-balanced">
                          <span className="status-symbol">✓</span>
                          <span className="status-gradient-balanced">
                            Balanced
                          </span>
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>

            {/* Totals & Operational Rollup Footer */}
            {summary && summary.slots.length > 0 && (
              <tfoot>
                <tr className="tier1-header-row modern-summary-header font-bold">
                  <td
                    className="th-rider-name sticky-col text-center font-bold"
                    style={{ textAlign: 'center' }}
                  >
                    TOTALS
                  </td>

                  <td className="th-avg-group text-center font-bold text-blue">
                    {summary.totalProjectedOrders.toLocaleString()}
                  </td>

                  <td
                    className="th-avg-group th-required-riders text-center font-bold"
                  >
                    Peak: {summary.peakRequiredRiders} | Avg: {summary.avgRequiredRiders.toFixed(1)}
                  </td>

                  <td className="th-avg-group text-center font-bold">
                    Peak: {summary.peakTurnUp} | Avg: {summary.avgTurnUp}
                  </td>

                  <td className="th-avg-group text-center font-bold">
                    <span
                      className={`status-pill ${
                        summary.netTurnUpDelta < 0
                          ? 'status-pill-short'
                          : summary.netTurnUpDelta > 0
                          ? 'status-pill-surplus'
                          : 'status-pill-balanced'
                      }`}
                    >
                      <span className="status-symbol">
                        {summary.netTurnUpDelta < 0 ? '⚠' : '✓'}
                      </span>
                      <span
                        className={
                          summary.netTurnUpDelta < 0
                            ? 'status-gradient-short'
                            : summary.netTurnUpDelta > 0
                            ? 'status-gradient-surplus'
                            : 'status-gradient-balanced'
                        }
                      >
                        Net: {summary.netTurnUpDelta > 0 ? `+${summary.netTurnUpDelta} Surplus` : summary.netTurnUpDelta < 0 ? `${summary.netTurnUpDelta} Short` : 'Balanced'}
                      </span>
                    </span>
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
        </div>
      </div>

      {/* Rider Attendance Modal */}
      {selectedStore && (
        <RiderAttendanceModal
          isOpen={isAttendanceModalOpen}
          onClose={() => setIsAttendanceModalOpen(false)}
          storeId={selectedStore.id}
          warehouseId={selectedStore.store_code}
          storeName={selectedStore.store_name}
          attendanceDate={selectedDate}
          initialRecords={attendanceSummary?.records ?? []}
          currentUser={currentUser}
          onSaved={handleAttendanceSaved}
        />
      )}

      {/* Planned Turn-Up Riders Modal */}
      {isTurnUpModalOpen && selectedTurnUpSlot && (
        <PlannedTurnUpRidersModal
          isOpen={isTurnUpModalOpen}
          onClose={() => {
            setIsTurnUpModalOpen(false);
            setSelectedTurnUpSlot(null);
          }}
          slotHour={selectedTurnUpSlot.hour}
          slotLabel={selectedTurnUpSlot.slotLabel}
          storeName={selectedStore?.store_name}
          warehouseId={selectedStore?.store_code}
          planningDate={selectedDate}
          requiredRiders={selectedTurnUpSlot.requiredRiders}
          plannedTurnUp={selectedTurnUpSlot.plannedTurnUp}
          riders={selectedTurnUpSlot.slotRiders || []}
          isTurnUpFromRoster={summary?.isTurnUpFromRoster}
        />
      )}
        </>
      )}
    </div>
  );
};
