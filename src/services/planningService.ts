// ==============================================================================
// Store Planning Service
// Handles SNOP Forecast ingestion, rewrite-storage, Target DPH persistence,
// Required Riders calculation [CEIL(orders / DPH)], and Last 1-Week Turn-Up integration.
// ==============================================================================

import * as XLSX from 'xlsx';
import { supabase } from '../config/supabaseClient';
import { getDateRangeForDays } from './analyticsService';
import { fetchS2POtpAnalytics } from './s2pOtpService';
import {
  INITIAL_TMK7_SNOP_RECORDS,
  INITIAL_TPH1_SNOP_RECORDS,
  INITIAL_TPE2_SNOP_RECORDS,
} from './planningDataSeed';
import {
  calculateSlotTurnUpFromAttendance,
  fetchStoreRiderAttendance,
  getRidersForSlot,
  type SlotRiderInfo,
  type RiderAttendanceRecord,
} from './riderAttendanceService';

export interface SnopForecastRecord {
  city: string;
  warehouseId: string; // e.g. "TMK7"
  dateStr: string;     // "YYYY-MM-DD"
  hour: number;        // 0 to 23
  projectedOrders: number;
}

export interface SnopUploadMeta {
  warehouseId: string;
  filename: string;
  totalRows: number;
  startDate: string;
  endDate: string;
  totalProjectedOrders: number;
  uploadedAt: string;
  uploadedBy?: string;
}

export interface SnopParseResult {
  is_valid: boolean;
  filename: string;
  detected_warehouse_id?: string;
  warehouseCodesFound?: string[];
  records: SnopForecastRecord[];
  total_rows: number;
  start_date: string;
  end_date: string;
  total_projected_orders: number;
  errors: string[];
  warnings: string[];
}

export interface SlotPlanningRow {
  hour: number;
  slotLabel: string;
  projectedOrders: number;
  targetDph: number;
  requiredRiders: number;
  plannedTurnUp: number; // expected rider turn-up populated from marked attendance / scheduled roster shifts
  avgTurnUpLastWeek: number; // backward compatibility fallback
  deltaTurnUpVsRequired: number; // plannedTurnUp - requiredRiders
  turnUpCoveragePct: number;
  status: 'surplus' | 'balanced' | 'deficit';
  slotRiders?: SlotRiderInfo[];
}

export interface ShiftPeakMetrics {
  hour: number;
  slotLabel: string;
  projectedOrders: number;
  requiredRiders: number;
}

export interface DayPlanningSummary {
  dateStr: string;
  warehouseId: string;
  targetDph: number;
  totalProjectedOrders: number;
  peakRequiredRiders: number;
  peakHour: number;
  peakMorning: ShiftPeakMetrics;
  peakSecond: ShiftPeakMetrics;
  avgRequiredRiders: number;
  peakTurnUp: number;
  avgTurnUp: number;
  netTurnUpDelta: number;
  slots: SlotPlanningRow[];
  hasSnopData: boolean;
  hasAttendanceData?: boolean;
  attendancePresentCount?: number;
  attendanceTotalRoster?: number;
  isTurnUpFromRoster?: boolean;
}

// Master LocalStorage Keys for instant zero-latency caching
export const LOCAL_STORAGE_SNOP_PREFIX = 'urban_connect_snop_records_';
export const LOCAL_STORAGE_SNOP_META_PREFIX = 'urban_connect_snop_meta_';
export const LOCAL_STORAGE_DPH_PREFIX = 'urban_connect_planning_dph_';
export const LOCAL_STORAGE_DAILY_DPH_PREFIX = 'urban_connect_planning_daily_dph_';

function getStoreTodayIsoDate(timeZone: string = 'Asia/Kolkata'): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

export function getStoreDailyDphStorageKey(siteCode: string, planningDate: string): string {
  const norm = (siteCode || 'TMK7').toUpperCase().trim();
  return `${LOCAL_STORAGE_DAILY_DPH_PREFIX}${norm}_${planningDate}`;
}

export const DEFAULT_STORE_DPH: Record<string, number> = {
  TMK7: 2.1,
  TPH1: 2.1,
  TPE2: 1.8,
};

/**
 * Returns the default DPH requirement for a store (TPE2 = 1.8, others = 2.1).
 */
export function getDefaultStoreDph(siteCode?: string): number {
  const norm = (siteCode || '').toUpperCase().trim();
  return DEFAULT_STORE_DPH[norm] ?? 2.1;
}

/**
 * Calculates Required Riders for a given slot.
 * Formula: CEIL(Orders / DPH).
 * E.g. in 6 AM slot: 50 orders / 2.1 DPH = 23.8 -> 24 riders.
 */
export function calculateRequiredRiders(orders: number, dph: number): number {
  if (!orders || orders <= 0 || !dph || dph <= 0) {
    return 0;
  }
  return Math.ceil(orders / dph);
}

/**
 * Formats a slot hour (0-23) to a concise 12-hour format string (e.g. "6 AM", "12 PM").
 */
export function formatPlanningSlotLabel(hour: number): string {
  const ampm = hour >= 12 ? 'PM' : 'AM';
  const display12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${display12} ${ampm}`;
}

/**
 * Synchronous read of store target DPH from localStorage with fallback.
 */
export function getStoreTargetDphSync(siteCode: string): number {
  const norm = (siteCode || 'TMK7').toUpperCase().trim();
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const cached = window.localStorage.getItem(LOCAL_STORAGE_DPH_PREFIX + norm);
      if (cached) {
        const val = parseFloat(cached);
        if (!isNaN(val) && val > 0) return val;
      }
    }
  } catch {
    // Ignore storage errors in test or SSR
  }
  return DEFAULT_STORE_DPH[norm] ?? 2.1;
}

/**
 * Asynchronously loads store target DPH from Supabase table `store_planning_config`.
 */
export async function fetchStoreTargetDph(siteCode: string): Promise<number> {
  const norm = (siteCode || 'TMK7').toUpperCase().trim();
  const fallback = getStoreTargetDphSync(norm);

  try {
    const { data, error } = await supabase
      .from('store_planning_config')
      .select('target_dph')
      .eq('site_code', norm)
      .maybeSingle();

    if (!error && data && data.target_dph) {
      const val = Number(data.target_dph);
      if (!isNaN(val) && val > 0) {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.setItem(LOCAL_STORAGE_DPH_PREFIX + norm, String(val));
        }
        return val;
      }
    }
  } catch (err) {
    console.warn(`Supabase fetchStoreTargetDph fallback:`, err);
  }

  return fallback;
}

/**
 * Synchronous read of per-date target DPH from localStorage, falling back to store default DPH.
 */
export function getStoreTargetDphForDateSync(siteCode: string, planningDate?: string): number {
  const norm = (siteCode || 'TMK7').toUpperCase().trim();
  if (planningDate && /^\d{4}-\d{2}-\d{2}$/.test(planningDate)) {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const cached = window.localStorage.getItem(getStoreDailyDphStorageKey(norm, planningDate));
        if (cached) {
          const val = parseFloat(cached);
          if (!isNaN(val) && val > 0) return val;
        }
      }
    } catch {
      // Ignore storage errors
    }
  }
  return getStoreTargetDphSync(norm);
}

/**
 * Asynchronously loads per-date Target DPH from Supabase `store_planning_daily_config`,
 * falling back to store-wide `store_planning_config` when no date snapshot exists yet.
 */
export async function fetchStoreTargetDphForDate(
  siteCode: string,
  planningDate: string
): Promise<number> {
  const norm = (siteCode || 'TMK7').toUpperCase().trim();
  const localDailyKey = getStoreDailyDphStorageKey(norm, planningDate);

  if (/^\d{4}-\d{2}-\d{2}$/.test(planningDate)) {
    try {
      const { data, error } = await withTimeout(
        supabase
          .from('store_planning_daily_config')
          .select('target_dph')
          .eq('site_code', norm)
          .eq('planning_date', planningDate)
          .maybeSingle(),
        6000,
        { data: null, error: null }
      );

      if (!error && data && data.target_dph) {
        const val = Number(data.target_dph);
        if (!isNaN(val) && val > 0) {
          try {
            if (typeof window !== 'undefined' && window.localStorage) {
              window.localStorage.setItem(localDailyKey, String(val));
            }
          } catch {
            // Ignore storage errors
          }
          return val;
        }
      }
    } catch (err) {
      console.warn(`Supabase fetchStoreTargetDphForDate fallback:`, err);
    }

    // Check cached per-date DPH before falling back to global store DPH
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const cached = window.localStorage.getItem(localDailyKey);
        if (cached) {
          const val = parseFloat(cached);
          if (!isNaN(val) && val > 0) return val;
        }
      }
    } catch {
      // Ignore storage errors
    }
  }

  return fetchStoreTargetDph(norm);
}

/**
 * Ensures a date-level Target DPH snapshot is persisted (e.g., when attendance is saved),
 * so future store-wide DPH edits never retroactively alter this date's Required Riders.
 */
export async function ensurePlanningDailyDphSnapshot(
  siteCode: string,
  planningDate: string,
  targetDph: number,
  updatedBy: string = 'User'
): Promise<void> {
  const norm = (siteCode || 'TMK7').toUpperCase().trim();
  if (!planningDate || !/^\d{4}-\d{2}-\d{2}$/.test(planningDate) || isNaN(targetDph) || targetDph <= 0) {
    return;
  }

  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(getStoreDailyDphStorageKey(norm, planningDate), String(targetDph));
    }
  } catch {
    // Ignore storage errors
  }

  try {
    await withTimeout(
      supabase.from('store_planning_daily_config').upsert(
        {
          site_code: norm,
          planning_date: planningDate,
          target_dph: targetDph,
          updated_at: new Date().toISOString(),
          updated_by: updatedBy,
        },
        { onConflict: 'site_code,planning_date' }
      ),
      6000,
      { error: null }
    );
  } catch {
    // Best-effort snapshot
  }
}

/**
 * Custom event name used for cross-component in-tab DPH updates
 */
export const STORE_DPH_CHANGE_EVENT = 'store_target_dph_changed';

/**
 * Subscribes to real-time Target DPH updates for a specific store (or all stores).
 * Listens to:
 * 1. Supabase Postgres Realtime changes on `store_planning_config` (cross-user / multi-session / multi-tab)
 * 2. Cross-tab storage events on localStorage (same browser, other tabs)
 * 3. In-tab custom events for immediate reactivity
 * Returns an unsubscribe function for cleanup.
 */
export function subscribeStoreTargetDph(
  siteCode: string,
  onDphChange: (newDph: number, siteCode: string) => void
): () => void {
  const norm = (siteCode || 'TMK7').toUpperCase().trim();

  // 1. In-tab custom event listener
  const handleInTabEvent = (e: Event) => {
    const custom = e as CustomEvent<{ siteCode: string; targetDph: number; planningDate?: string }>;
    if (custom.detail && custom.detail.siteCode.toUpperCase().trim() === norm) {
      const val = Number(custom.detail.targetDph);
      if (!isNaN(val) && val > 0) {
        onDphChange(val, norm);
      }
    }
  };

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener(STORE_DPH_CHANGE_EVENT, handleInTabEvent);
  }

  // 2. Cross-tab localStorage event listener (fires in all OTHER tabs of same origin)
  const handleStorageEvent = (e: StorageEvent) => {
    if (e.key === LOCAL_STORAGE_DPH_PREFIX + norm && e.newValue) {
      const val = parseFloat(e.newValue);
      if (!isNaN(val) && val > 0) {
        onDphChange(val, norm);
      }
    }
  };

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', handleStorageEvent);
  }

  // 3. Supabase Realtime channel subscription (across any user/machine/browser session)
  let channel: ReturnType<typeof supabase.channel> | null = null;
  try {
    const channelName = `realtime:store_planning_config:${norm}`;
    channel = supabase
      .channel(channelName)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'store_planning_config',
          filter: `site_code=eq.${norm}`,
        },
        (payload) => {
          const newRow = payload.new as { site_code?: string; target_dph?: number | string } | null;
          if (newRow && newRow.target_dph !== undefined) {
            const val = Number(newRow.target_dph);
            if (!isNaN(val) && val > 0) {
              // Update local cache as well
              if (typeof window !== 'undefined' && window.localStorage) {
                window.localStorage.setItem(LOCAL_STORAGE_DPH_PREFIX + norm, String(val));
              }
              onDphChange(val, norm);
            }
          }
        }
      )
      .subscribe();
  } catch (err) {
    console.warn('Realtime subscription error for store_planning_config:', err);
  }

  // Return unsubscribe cleanup function
  return () => {
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener(STORE_DPH_CHANGE_EVENT, handleInTabEvent);
      window.removeEventListener('storage', handleStorageEvent);
    }
    if (channel) {
      void supabase.removeChannel(channel);
    }
  };
}

/**
 * Persists store target DPH to Supabase, localStorage, and dispatches in-tab broadcast.
 * When `planningDate` is supplied:
 *  - Always persists a per-date snapshot to `store_planning_daily_config`.
 *  - Only updates the store-wide default (`store_planning_config`) when `planningDate` is today or future
 *    (so editing a past historical date does not overwrite today/tomorrow's default Target DPH).
 */
export async function saveStoreTargetDph(
  siteCode: string,
  targetDph: number,
  updatedBy: string = 'User',
  planningDate?: string,
  timeZone: string = 'Asia/Kolkata'
): Promise<{ ok: boolean; error?: string }> {
  const norm = (siteCode || 'TMK7').toUpperCase().trim();
  if (isNaN(targetDph) || targetDph <= 0) {
    return { ok: false, error: 'DPH must be a positive number greater than 0.' };
  }

  const hasValidDate = Boolean(planningDate && /^\d{4}-\d{2}-\d{2}$/.test(planningDate));
  const todayStr = getStoreTodayIsoDate(timeZone);
  const shouldUpdateGlobalDefault = !hasValidDate || (planningDate as string) >= todayStr;
  const nowIso = new Date().toISOString();

  // 1. Instant local cache update & in-tab broadcast
  try {
    if (typeof window !== 'undefined') {
      if (window.localStorage) {
        if (hasValidDate) {
          window.localStorage.setItem(
            getStoreDailyDphStorageKey(norm, planningDate as string),
            String(targetDph)
          );
        }
        if (shouldUpdateGlobalDefault) {
          window.localStorage.setItem(LOCAL_STORAGE_DPH_PREFIX + norm, String(targetDph));
        }
      }
      if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        window.dispatchEvent(
          new CustomEvent(STORE_DPH_CHANGE_EVENT, {
            detail: { siteCode: norm, targetDph, planningDate: hasValidDate ? planningDate : undefined },
          })
        );
      }
    }
  } catch {
    // Ignore
  }

  // 2. Persist to Supabase tables
  try {
    if (hasValidDate) {
      const { error: dailyErr } = await withTimeout(
        supabase.from('store_planning_daily_config').upsert(
          {
            site_code: norm,
            planning_date: planningDate,
            target_dph: targetDph,
            updated_at: nowIso,
            updated_by: updatedBy,
          },
          { onConflict: 'site_code,planning_date' }
        ),
        6000,
        { error: null }
      );
      if (dailyErr) {
        console.warn('Supabase store_planning_daily_config upsert warning:', dailyErr.message);
      }
    }

    if (shouldUpdateGlobalDefault) {
      const { error } = await withTimeout(
        supabase.from('store_planning_config').upsert(
          {
            site_code: norm,
            target_dph: targetDph,
            updated_at: nowIso,
            updated_by: updatedBy,
          },
          { onConflict: 'site_code' }
        ),
        6000,
        { error: null }
      );

      if (error) {
        console.warn('Supabase store_planning_config upsert warning:', error.message);
        return { ok: true };
      }
    }
    return { ok: true };
  } catch (err) {
    console.warn('Supabase store_planning_config save error:', err);
    return { ok: true };
  }
}

/**
 * Parses raw Date field from Excel or CSV.
 */
export function parseSnopDateField(raw: unknown): string {
  if (raw === null || raw === undefined) return '';

  if (typeof raw === 'number') {
    // Excel date code (e.g. 46320)
    try {
      const d = XLSX.SSF.parse_date_code(raw);
      if (d && d.y && d.m && d.d) {
        return `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
      }
    } catch {
      // Fallback
    }
  }

  const str = String(raw).trim();
  if (!str) return '';

  // Direct match YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return str;
  }

  // ISO string 2026-10-24T18:30:00...
  if (str.includes('T')) {
    const dateObj = new Date(str);
    if (!isNaN(dateObj.getTime())) {
      // Format in IST (Asia/Kolkata) as Indian operations run on IST
      const dtf = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      });
      return dtf.format(dateObj);
    }
  }

  // DD-MM-YYYY or DD/MM/YYYY
  const parts = str.split(/[-/]/);
  if (parts.length === 3) {
    if (parts[0].length === 4) {
      return `${parts[0]}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}`;
    }
    if (parts[2].length === 4) {
      return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
    }
  }

  return str;
}

/**
 * Normalizes column keys to standard naming.
 */
function normalizeColumnKey(raw: string): string {
  return raw.toLowerCase().replace(/[\s_-]/g, '');
}

/**
 * Parses SNOP Forecast file (.xlsx or .csv) containing:
 * City, Warehouse Id, Date, Hour, Order
 */
export async function parseSnopFile(params: {
  fileBytes: ArrayBuffer;
  filename: string;
  targetSiteCode?: string;
}): Promise<SnopParseResult> {
  const { fileBytes, filename, targetSiteCode } = params;
  const errors: string[] = [];
  const warnings: string[] = [];

  try {
    const workbook = XLSX.read(fileBytes, {
      type: 'array',
      cellDates: false,
      raw: true,
    });

    if (!workbook.SheetNames || workbook.SheetNames.length === 0) {
      return {
        is_valid: false,
        filename,
        records: [],
        total_rows: 0,
        start_date: '',
        end_date: '',
        total_projected_orders: 0,
        errors: ['Workbook does not contain any readable sheets.'],
        warnings: [],
      };
    }

    const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
    const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(firstSheet, {
      defval: null,
      raw: true,
    });

    if (!rawRows || rawRows.length === 0) {
      return {
        is_valid: false,
        filename,
        records: [],
        total_rows: 0,
        start_date: '',
        end_date: '',
        total_projected_orders: 0,
        errors: ['Uploaded sheet contains no data rows.'],
        warnings: [],
      };
    }

    // Inspect first row headers
    const sample = rawRows[0];
    const headerMap: Record<string, string> = {};
    for (const rawCol of Object.keys(sample)) {
      headerMap[normalizeColumnKey(rawCol)] = rawCol;
    }

    const cityCol = headerMap['city'];
    const whCol =
      headerMap['warehouseid'] ||
      headerMap['warehouse'] ||
      headerMap['sitecode'] ||
      headerMap['storecode'] ||
      headerMap['site'];
    const dateCol = headerMap['date'] || headerMap['forecastdate'] || headerMap['orderdate'];
    const hourCol = headerMap['hour'] || headerMap['slot'] || headerMap['slothour'];
    const orderCol =
      headerMap['order'] ||
      headerMap['orders'] ||
      headerMap['projectedorders'] ||
      headerMap['volume'];

    if (!whCol || !dateCol || !hourCol || !orderCol) {
      const missing: string[] = [];
      if (!whCol) missing.push('Warehouse Id (or Site Code)');
      if (!dateCol) missing.push('Date');
      if (!hourCol) missing.push('Hour');
      if (!orderCol) missing.push('Order');
      return {
        is_valid: false,
        filename,
        records: [],
        total_rows: 0,
        start_date: '',
        end_date: '',
        total_projected_orders: 0,
        errors: [
          `Missing required columns: ${missing.join(', ')}. Expected header format: City, Warehouse Id, Date, Hour, Order.`,
        ],
        warnings: [],
      };
    }

    const validRecords: SnopForecastRecord[] = [];
    const warehouseCodes = new Set<string>();
    let totalProjected = 0;

    for (let i = 0; i < rawRows.length; i++) {
      const row = rawRows[i];
      const city = cityCol && row[cityCol] ? String(row[cityCol]).trim() : 'Pune';
      const whRaw = row[whCol] ? String(row[whCol]).trim().toUpperCase() : '';
      const dateStr = parseSnopDateField(row[dateCol]);
      const hourRaw = row[hourCol];
      const orderRaw = row[orderCol];

      if (!whRaw || !dateStr) {
        continue;
      }

      const hour = Number(hourRaw);
      if (isNaN(hour) || hour < 0 || hour > 23) {
        continue;
      }

      const orders = Number(orderRaw);
      if (isNaN(orders) || orders < 0) {
        continue;
      }

      warehouseCodes.add(whRaw);
      totalProjected += orders;

      validRecords.push({
        city,
        warehouseId: whRaw,
        dateStr,
        hour,
        projectedOrders: Math.round(orders * 10) / 10,
      });
    }

    if (validRecords.length === 0) {
      return {
        is_valid: false,
        filename,
        records: [],
        total_rows: 0,
        start_date: '',
        end_date: '',
        total_projected_orders: 0,
        errors: ['No valid forecast rows could be extracted. Please check date and hour formatting.'],
        warnings: [],
      };
    }

    const uniqueDates = Array.from(new Set(validRecords.map((r) => r.dateStr))).sort();
    const startDate = uniqueDates[0];
    const endDate = uniqueDates[uniqueDates.length - 1];
    const warehouseCodesFound = Array.from(warehouseCodes).sort();
    const detectedWarehouse = warehouseCodesFound[0];

    if (targetSiteCode && warehouseCodes.size > 0 && !warehouseCodes.has(targetSiteCode.toUpperCase())) {
      warnings.push(
        `File warehouse ID "${detectedWarehouse}" does not match active store selection "${targetSiteCode}". Records will be saved to ${detectedWarehouse}.`
      );
    } else if (warehouseCodesFound.length > 1) {
      warnings.push(
        `Bulk multi-store forecast detected: contains data for ${warehouseCodesFound.length} stores (${warehouseCodesFound.join(', ')}). Each store's forecast will be updated independently.`
      );
    }

    return {
      is_valid: true,
      filename,
      detected_warehouse_id: detectedWarehouse,
      warehouseCodesFound,
      records: validRecords,
      total_rows: validRecords.length,
      start_date: startDate,
      end_date: endDate,
      total_projected_orders: Math.round(totalProjected),
      errors,
      warnings,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      is_valid: false,
      filename,
      records: [],
      total_rows: 0,
      start_date: '',
      end_date: '',
      total_projected_orders: 0,
      errors: [`Failed to parse workbook: ${msg}`],
      warnings: [],
    };
  }
}

/**
 * Retrieves stored SNOP records for a warehouse from localStorage,
 * falling back to pre-seeded TMK7 baseline.
 */
export function getStoredSnopRecords(warehouseId: string): SnopForecastRecord[] {
  const norm = (warehouseId || 'TMK7').toUpperCase().trim();
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(LOCAL_STORAGE_SNOP_PREFIX + norm);
      if (raw) {
        const parsed = JSON.parse(raw) as SnopForecastRecord[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      }
    }
  } catch {
    // Fallback
  }

  // Pre-seed defaults for active stores if nothing stored yet
  if (norm === 'TMK7') {
    return INITIAL_TMK7_SNOP_RECORDS.map((r) => ({ ...r }));
  }
  if (norm === 'TPH1') {
    return INITIAL_TPH1_SNOP_RECORDS.map((r) => ({ ...r }));
  }
  if (norm === 'TPE2') {
    return INITIAL_TPE2_SNOP_RECORDS.map((r) => ({ ...r }));
  }

  return [];
}

/**
 * Retrieves SNOP upload metadata for a warehouse.
 */
export function getSnopUploadMeta(warehouseId: string): SnopUploadMeta | null {
  const norm = (warehouseId || 'TMK7').toUpperCase().trim();
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(LOCAL_STORAGE_SNOP_META_PREFIX + norm);
      if (raw) {
        return JSON.parse(raw) as SnopUploadMeta;
      }
    }
  } catch {
    // Fallback
  }

  // Pre-seeded TMK7 baseline metadata
  if (norm === 'TMK7') {
    const records = INITIAL_TMK7_SNOP_RECORDS;
    const totalOrders = Math.round(records.reduce((acc, r) => acc + r.projectedOrders, 0));
    return {
      warehouseId: 'TMK7',
      filename: 'TMK7_SNOP_Forecast_20261025_20261121.xlsx',
      totalRows: records.length,
      startDate: '2026-10-25',
      endDate: '2026-11-21',
      totalProjectedOrders: totalOrders,
      uploadedAt: '2026-10-25T06:00:00.000Z',
      uploadedBy: 'System Baseline',
    };
  }

  // Pre-seeded TPH1 baseline metadata
  if (norm === 'TPH1') {
    const records = INITIAL_TPH1_SNOP_RECORDS;
    const totalOrders = Math.round(records.reduce((acc, r) => acc + r.projectedOrders, 0));
    return {
      warehouseId: 'TPH1',
      filename: 'TPH1_SNOP_Forecast_20261025_20261121.xlsx',
      totalRows: records.length,
      startDate: '2026-10-25',
      endDate: '2026-11-21',
      totalProjectedOrders: totalOrders,
      uploadedAt: '2026-10-25T06:00:00.000Z',
      uploadedBy: 'System Baseline',
    };
  }

  // Pre-seeded TPE2 baseline metadata
  if (norm === 'TPE2') {
    const records = INITIAL_TPE2_SNOP_RECORDS;
    const totalOrders = Math.round(records.reduce((acc, r) => acc + r.projectedOrders, 0));
    return {
      warehouseId: 'TPE2',
      filename: 'TPE2_SNOP_Forecast_20261025_20261121.xlsx',
      totalRows: records.length,
      startDate: '2026-10-25',
      endDate: '2026-11-21',
      totalProjectedOrders: totalOrders,
      uploadedAt: '2026-10-25T06:00:00.000Z',
      uploadedBy: 'System Baseline',
    };
  }

  return null;
}

/**
 * Wraps an async promise or thenable with a fast timeout so network hangs never block UI or tests.
 */
function withTimeout<T, F = T>(promise: PromiseLike<T>, ms: number, fallback: F): Promise<T | F> {
  const isTest = typeof process !== 'undefined' && process.env?.NODE_ENV === 'test';
  const timeoutMs = isTest ? Math.min(ms, 1200) : Math.max(ms, 8000);
  return Promise.race([
    Promise.resolve(promise),
    new Promise<F>((resolve) => setTimeout(() => resolve(fallback), timeoutMs)),
  ]);
}

/**
 * Pure merge helper implementing Historical SNOP Lock:
 * - Future dates (> today): always overwrite with incoming SNOP forecast.
 * - Past & today dates (<= today) that ALREADY exist: frozen / never overwritten.
 * - Past & today dates (<= today) that are MISSING: inserted cleanly (backfill).
 */
export function mergeSnopRecordsWithHistoricalLock(params: {
  existingRecords: SnopForecastRecord[];
  incomingRecords: SnopForecastRecord[];
  todayStr?: string;
  timeZone?: string;
}): {
  mergedRecords: SnopForecastRecord[];
  futureDatesToReplace: string[];
  futureRecordsToWrite: SnopForecastRecord[];
  backfillRecordsToWrite: SnopForecastRecord[];
  lockedPastDates: string[];
} {
  const { existingRecords, incomingRecords, timeZone = 'Asia/Kolkata' } = params;
  const cutoffToday =
    params.todayStr && /^\d{4}-\d{2}-\d{2}$/.test(params.todayStr)
      ? params.todayStr
      : getStoreTodayIsoDate(timeZone);

  const existingDateSet = new Set(existingRecords.map((r) => r.dateStr));
  const futureDateSet = new Set<string>();
  const lockedDateSet = new Set<string>();
  const futureRecordsToWrite: SnopForecastRecord[] = [];
  const backfillRecordsToWrite: SnopForecastRecord[] = [];

  for (const rec of incomingRecords) {
    if (rec.dateStr > cutoffToday) {
      futureDateSet.add(rec.dateStr);
      futureRecordsToWrite.push(rec);
    } else if (existingDateSet.has(rec.dateStr)) {
      lockedDateSet.add(rec.dateStr);
    } else {
      backfillRecordsToWrite.push(rec);
    }
  }

  const writableDateSet = new Set<string>([
    ...futureDateSet,
    ...backfillRecordsToWrite.map((r) => r.dateStr),
  ]);

  const preservedExisting = existingRecords.filter((r) => !writableDateSet.has(r.dateStr));
  const mergedRecords = [...preservedExisting, ...futureRecordsToWrite, ...backfillRecordsToWrite].sort(
    (a, b) => {
      const dateCmp = a.dateStr.localeCompare(b.dateStr);
      return dateCmp !== 0 ? dateCmp : a.hour - b.hour;
    }
  );

  return {
    mergedRecords,
    futureDatesToReplace: Array.from(futureDateSet).sort(),
    futureRecordsToWrite,
    backfillRecordsToWrite,
    lockedPastDates: Array.from(lockedDateSet).sort(),
  };
}

/**
 * Pushes SNOP forecast records and metadata to Supabase tables `store_snop_forecast` and `store_snop_uploads`.
 * Enforces Historical SNOP Lock:
 *  - Future dates (> today): delete existing slots for those dates and upsert latest forecast.
 *  - Past & today dates (<= today): never delete or overwrite existing rows in DB; only insert
 *    dates that are currently missing (with ON CONFLICT DO NOTHING protection).
 */
const SNOP_FORECAST_CACHE_TTL_MS = 5 * 60 * 1000; // 5-minute remote SNOP cache
const snopForecastRemoteCache = new Map<
  string,
  { timestamp: number; records: SnopForecastRecord[] }
>();

export function invalidateSnopForecastCache(warehouseId?: string): void {
  if (!warehouseId) {
    snopForecastRemoteCache.clear();
    return;
  }
  snopForecastRemoteCache.delete(warehouseId.toUpperCase().trim());
}

export async function pushSnopRecordsToSupabase(
  warehouseId: string,
  records: SnopForecastRecord[],
  meta?: Partial<SnopUploadMeta>,
  options?: { referenceDate?: string; timeZone?: string }
): Promise<{ ok: boolean; error?: string; lockedPastDates?: string[] }> {
  const norm = (warehouseId || 'TMK7').toUpperCase().trim();
  snopForecastRemoteCache.delete(norm);
  if (!records || records.length === 0) return { ok: true, lockedPastDates: [] };

  try {
    const cutoffToday =
      options?.referenceDate && /^\d{4}-\d{2}-\d{2}$/.test(options.referenceDate)
        ? options.referenceDate
        : getStoreTodayIsoDate(options?.timeZone || 'Asia/Kolkata');

    const sortedDates = Array.from(new Set(records.map((r) => r.dateStr))).sort();
    const futureDates = sortedDates.filter((d) => d > cutoffToday);
    const pastOrTodayDates = sortedDates.filter((d) => d <= cutoffToday);

    // 1. Check which past/today dates ALREADY exist in Supabase (chunk <= 40 dates so 40*24=960 < PostgREST 1,000-row cap)
    const existingPastDates = new Set<string>();
    const lookupChunkSize = 40;
    for (let i = 0; i < pastOrTodayDates.length; i += lookupChunkSize) {
      const dateChunk = pastOrTodayDates.slice(i, i + lookupChunkSize);
      const { data, error } = await supabase
        .from('store_snop_forecast')
        .select('forecast_date')
        .eq('warehouse_id', norm)
        .in('forecast_date', dateChunk);

      if (error) {
        console.warn(`Supabase existing past SNOP check warning for ${norm}:`, error.message);
        return { ok: false, error: error.message };
      } else if (Array.isArray(data)) {
        for (const row of data) {
          if (row.forecast_date) {
            existingPastDates.add(String(row.forecast_date).slice(0, 10));
          }
        }
      }
    }

    const futureRecords = records.filter((r) => r.dateStr > cutoffToday);
    const backfillPastRecords = records.filter(
      (r) => r.dateStr <= cutoffToday && !existingPastDates.has(r.dateStr)
    );
    const lockedPastDates = pastOrTodayDates.filter((d) => existingPastDates.has(d));

    // 2. Delete ONLY existing rows for FUTURE dates (> today) present in this upload
    const dateChunkSize = 100;
    for (let i = 0; i < futureDates.length; i += dateChunkSize) {
      const dateChunk = futureDates.slice(i, i + dateChunkSize);
      const { error: delErr } = await supabase
        .from('store_snop_forecast')
        .delete()
        .eq('warehouse_id', norm)
        .in('forecast_date', dateChunk);

      if (delErr) {
        console.warn(`Supabase delete old forecast warning for ${norm}:`, delErr.message);
        return { ok: false, error: delErr.message, lockedPastDates };
      }
    }

    const toDbRow = (r: SnopForecastRecord) => ({
      city: r.city || '',
      warehouse_id: norm,
      forecast_date: r.dateStr,
      slot_hour: r.hour,
      projected_orders: r.projectedOrders,
    });

    // 3. Upsert FUTURE records (> today) with latest forecast values
    const chunkSize = 200;
    for (let i = 0; i < futureRecords.length; i += chunkSize) {
      const chunk = futureRecords.slice(i, i + chunkSize).map(toDbRow);
      const { error: insErr } = await supabase
        .from('store_snop_forecast')
        .upsert(chunk, { onConflict: 'warehouse_id,forecast_date,slot_hour' });

      if (insErr) {
        console.warn(`Supabase store_snop_forecast upsert warning for ${norm}:`, insErr.message);
        return { ok: false, error: insErr.message, lockedPastDates };
      }
    }

    // 4. Insert MISSING past/today backfill records (<= today) with ignoreDuplicates so DB never overwrites existing rows
    for (let i = 0; i < backfillPastRecords.length; i += chunkSize) {
      const chunk = backfillPastRecords.slice(i, i + chunkSize).map(toDbRow);
      const { error: insErr } = await supabase
        .from('store_snop_forecast')
        .upsert(chunk, {
          onConflict: 'warehouse_id,forecast_date,slot_hour',
          ignoreDuplicates: true,
        });

      if (insErr) {
        console.warn(`Supabase store_snop_forecast backfill warning for ${norm}:`, insErr.message);
        return { ok: false, error: insErr.message, lockedPastDates };
      }
    }

    // 5. Insert upload history
    await supabase.from('store_snop_uploads').insert({
      warehouse_id: norm,
      filename: meta?.filename || 'Forecast Import',
      total_rows: records.length,
      start_date: meta?.startDate || sortedDates[0] || null,
      end_date: meta?.endDate || sortedDates[sortedDates.length - 1] || null,
      uploaded_by: meta?.uploadedBy || 'User',
    });

    return { ok: true, lockedPastDates };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`Supabase pushSnopRecordsToSupabase note for ${norm}:`, err);
    return { ok: false, error: msg };
  }
}

/**
 * Asynchronously loads ALL SNOP forecast records for a warehouse from Supabase `store_snop_forecast`
 * using 1,000-row pagination (avoiding PostgREST's 1,000-row cap) and updating localStorage cache.
 */
export async function fetchStoreSnopForecast(
  warehouseId: string,
  options?: { forceRefresh?: boolean }
): Promise<SnopForecastRecord[]> {
  const norm = (warehouseId || 'TMK7').toUpperCase().trim();

  if (!options?.forceRefresh) {
    const cached = snopForecastRemoteCache.get(norm);
    if (cached && Date.now() - cached.timestamp < SNOP_FORECAST_CACHE_TTL_MS) {
      return cached.records;
    }
  }

  try {
    const PAGE_SIZE = 1000;
    let from = 0;
    let hasMore = true;
    let queryError: { message: string } | null = null;
    const allRows: Array<{
      city: string;
      warehouse_id: string;
      forecast_date: string;
      slot_hour: number;
      projected_orders: number;
    }> = [];

    while (hasMore) {
      const query = supabase
        .from('store_snop_forecast')
        .select('city, warehouse_id, forecast_date, slot_hour, projected_orders')
        .eq('warehouse_id', norm)
        .order('forecast_date', { ascending: true })
        .order('slot_hour', { ascending: true })
        .range(from, from + PAGE_SIZE - 1);

      const { data, error } = await withTimeout(
        query,
        8000,
        { data: null, error: { message: 'Timeout loading from Supabase' } } as unknown as {
          data: typeof allRows | null;
          error: { message: string } | null;
        }
      );

      if (error) {
        queryError = error;
        break;
      }

      if (data && data.length > 0) {
        allRows.push(...data);
        if (data.length < PAGE_SIZE) {
          hasMore = false;
        } else {
          from += PAGE_SIZE;
        }
      } else {
        hasMore = false;
      }
    }

    if (!queryError && allRows.length > 0) {
      const records: SnopForecastRecord[] = allRows.map((r) => ({
        city: r.city || '',
        warehouseId: (r.warehouse_id || norm).toUpperCase().trim(),
        dateStr: String(r.forecast_date),
        hour: Number(r.slot_hour),
        projectedOrders: Number(r.projected_orders),
      }));

      // Cache into localStorage
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.setItem(
            LOCAL_STORAGE_SNOP_PREFIX + norm,
            JSON.stringify(records)
          );

          // Also populate metadata if missing
          if (!window.localStorage.getItem(LOCAL_STORAGE_SNOP_META_PREFIX + norm)) {
            const sortedDates = Array.from(new Set(records.map((r) => r.dateStr))).sort();
            const totalProjected = Math.round(records.reduce((sum, r) => sum + r.projectedOrders, 0));
            const meta: SnopUploadMeta = {
              warehouseId: norm,
              filename: 'Supabase Cloud Sync',
              totalRows: records.length,
              startDate: sortedDates[0] || '',
              endDate: sortedDates[sortedDates.length - 1] || '',
              totalProjectedOrders: totalProjected,
              uploadedAt: new Date().toISOString(),
              uploadedBy: 'Cloud Sync',
            };
            window.localStorage.setItem(LOCAL_STORAGE_SNOP_META_PREFIX + norm, JSON.stringify(meta));
          }
        }
      } catch (storageErr) {
        console.warn(`LocalStorage caching warning for ${norm}:`, storageErr);
      }

      snopForecastRemoteCache.set(norm, {
        timestamp: Date.now(),
        records,
      });

      return records;
    }

    // Self-heal: If Supabase returned 0 rows (no error), but localStorage has valid records for this store,
    // push local cached records to Supabase in the background so other devices and GitHub Pages can see it!
    const cached = getStoredSnopRecords(norm);
    if (cached.length > 0 && !queryError) {
      const meta = getSnopUploadMeta(norm);
      void pushSnopRecordsToSupabase(norm, cached, meta || undefined);
    }
  } catch (err) {
    console.warn(`fetchStoreSnopForecast Supabase query warning for ${norm}:`, err);
  }

  // Fallback to localStorage or pre-seeded TMK7 baseline
  return getStoredSnopRecords(norm);
}

/**
 * Asynchronously loads SNOP upload audit metadata from Supabase `store_snop_uploads`
 * with localStorage fallback.
 */
export async function fetchSnopUploadMeta(
  warehouseId: string
): Promise<SnopUploadMeta | null> {
  const norm = (warehouseId || 'TMK7').toUpperCase().trim();

  try {
    const query = supabase
      .from('store_snop_uploads')
      .select('warehouse_id, filename, total_rows, start_date, end_date, uploaded_at, uploaded_by')
      .eq('warehouse_id', norm)
      .order('uploaded_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    const { data, error } = await withTimeout(
      query,
      1500,
      { data: null, error: { message: 'Timeout loading from Supabase' } } as unknown as {
        data: {
          warehouse_id: string;
          filename: string;
          total_rows: number;
          start_date: string;
          end_date: string;
          uploaded_at: string;
          uploaded_by: string;
        } | null;
        error: { message: string } | null;
      }
    );

    if (!error && data) {
      const cached = getStoredSnopRecords(norm);
      const totalProjected = cached.length > 0
        ? Math.round(cached.reduce((acc, r) => acc + r.projectedOrders, 0))
        : 0;

      const meta: SnopUploadMeta = {
        warehouseId: data.warehouse_id || norm,
        filename: data.filename || 'forecast.xlsx',
        totalRows: Number(data.total_rows || cached.length || 0),
        startDate: data.start_date || '',
        endDate: data.end_date || '',
        totalProjectedOrders: totalProjected,
        uploadedAt: data.uploaded_at || new Date().toISOString(),
        uploadedBy: data.uploaded_by || 'Admin',
      };

      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.setItem(
            LOCAL_STORAGE_SNOP_META_PREFIX + norm,
            JSON.stringify(meta)
          );
        }
      } catch {
        // Ignore storage errors
      }

      return meta;
    }
  } catch (err) {
    console.warn(`fetchSnopUploadMeta Supabase query warning for ${norm}:`, err);
  }

  return getSnopUploadMeta(norm);
}

/**
 * Saves SNOP records with strict rewrite/overwrite semantics:
 * "new upload should rewrite any old existing data"
 *
 * Supports both single-store uploads and multi-store bulk uploads.
 * If the records contain multiple warehouses (or if warehouseId === 'ALL'),
 * each warehouse's records are grouped, stored in localStorage,
 * and persisted to Supabase per warehouse.
 */
export async function saveSnopRecords(params: {
  warehouseId?: string;
  records: SnopForecastRecord[];
  filename: string;
  uploadedBy?: string;
  referenceDate?: string;
  timeZone?: string;
}): Promise<{ ok: boolean; count: number; warehousesUpdated?: string[]; error?: string }> {
  const { warehouseId, records, filename, uploadedBy = 'User', referenceDate, timeZone } = params;

  if (!records || records.length === 0) {
    return { ok: false, count: 0, error: 'Cannot save empty forecast.' };
  }

  // Group records by warehouse_id
  const byWarehouse = new Map<string, SnopForecastRecord[]>();
  for (const r of records) {
    const wh = (r.warehouseId || warehouseId || 'TMK7').toUpperCase().trim();
    let list = byWarehouse.get(wh);
    if (!list) {
      list = [];
      byWarehouse.set(wh, list);
    }
    list.push({ ...r, warehouseId: wh });
  }

  // If a single warehouseId was explicitly targeted and file only has 1 warehouse without code,
  // ensure it falls into that warehouse.
  if (warehouseId && warehouseId.toUpperCase() !== 'ALL' && byWarehouse.size === 0) {
    const normWh = warehouseId.toUpperCase().trim();
    byWarehouse.set(normWh, records.map((r) => ({ ...r, warehouseId: normWh })));
  }

  const nowIso = new Date().toISOString();
  const warehousesUpdated: string[] = [];
  const supabasePushPromises: Array<Promise<{ ok: boolean; error?: string; lockedPastDates?: string[] }>> = [];

  for (const [wh, whRecords] of byWarehouse.entries()) {
    warehousesUpdated.push(wh);
    const sortedDates = Array.from(new Set(whRecords.map((r) => r.dateStr))).sort();
    const startDate = sortedDates[0] || '';
    const endDate = sortedDates[sortedDates.length - 1] || '';
    const totalProjected = Math.round(whRecords.reduce((sum, r) => sum + r.projectedOrders, 0));

    const meta: SnopUploadMeta = {
      warehouseId: wh,
      filename,
      totalRows: whRecords.length,
      startDate,
      endDate,
      totalProjectedOrders: totalProjected,
      uploadedAt: nowIso,
      uploadedBy,
    };

    // 1. Historical-locked localStorage merge:
    //    - Future dates (> today): always overwrite
    //    - Past & today dates (<= today): freeze if already stored, backfill if missing
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        let existingLocal: SnopForecastRecord[] = [];
        const existingRaw = window.localStorage.getItem(LOCAL_STORAGE_SNOP_PREFIX + wh);
        if (existingRaw) {
          const parsed = JSON.parse(existingRaw) as SnopForecastRecord[];
          if (Array.isArray(parsed)) {
            existingLocal = parsed;
          }
        }
        const { mergedRecords } = mergeSnopRecordsWithHistoricalLock({
          existingRecords: existingLocal,
          incomingRecords: whRecords,
          todayStr: referenceDate,
          timeZone,
        });
        window.localStorage.setItem(LOCAL_STORAGE_SNOP_PREFIX + wh, JSON.stringify(mergedRecords));
        window.localStorage.setItem(LOCAL_STORAGE_SNOP_META_PREFIX + wh, JSON.stringify(meta));
        window.dispatchEvent(
          new CustomEvent('snop_forecast_saved', { detail: { warehouseId: wh } })
        );
      }
    } catch (err) {
      console.warn(`LocalStorage saveSnopRecords error for ${wh}:`, err);
    }

    // 2. Queue Supabase database persistence with Historical SNOP Lock (pushed in parallel across stores)
    supabasePushPromises.push(
      pushSnopRecordsToSupabase(wh, whRecords, meta, { referenceDate, timeZone })
    );
  }

  await Promise.all(supabasePushPromises);

  return { ok: true, count: records.length, warehousesUpdated };
}

/**
 * Returns all available forecast dates for a given store/warehouse from local cache.
 */
export function getAvailableForecastDates(warehouseId: string): string[] {
  const records = getStoredSnopRecords(warehouseId);
  const set = new Set(records.map((r) => r.dateStr));
  return Array.from(set).sort();
}

/**
 * Asynchronously returns all available forecast dates for a given store/warehouse from Supabase.
 */
export async function fetchAvailableForecastDates(warehouseId: string): Promise<string[]> {
  const records = await fetchStoreSnopForecast(warehouseId);
  const set = new Set(records.map((r) => r.dateStr));
  return Array.from(set).sort();
}

/**
 * Resolves the default planning date for a store.
 * By default, planning displays the next date (tomorrow or the closest upcoming future date)
 * from the current date.
 */
export function getDefaultPlanningDate(
  availableDates: string[],
  timeZone: string = 'Asia/Kolkata',
  baseDate: Date = new Date()
): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });

  if (availableDates.length === 0) {
    const tmrw = new Date(baseDate.getTime() + 24 * 60 * 60 * 1000);
    return formatter.format(tmrw);
  }

  const todayStr = formatter.format(baseDate);
  const tomorrow = new Date(baseDate.getTime() + 24 * 60 * 60 * 1000);
  const tomorrowStr = formatter.format(tomorrow);

  // 1. If tomorrow exists in available dates, default to tomorrow
  if (availableDates.includes(tomorrowStr)) {
    return tomorrowStr;
  }

  // 2. Otherwise pick the next upcoming future date strictly after today
  const futureDates = availableDates.filter((d) => d > todayStr).sort();
  if (futureDates.length > 0) {
    return futureDates[0];
  }

  // 3. If all forecast dates are in the past, fallback to the most recent available date
  return availableDates[availableDates.length - 1];
}

/**
 * Baseline historical turn-up for TMK7 when no operational order history is recorded yet.
 * Sourced directly from historical TMK7 operating turn-up (e.g., Image 3 pivot).
 */
export const TMK7_BASELINE_TURN_UP: Record<number, number> = {
  6: 7,
  7: 12,
  8: 19,
  9: 24,
  10: 21,
  11: 22,
  12: 21,
  13: 20,
  14: 19,
  15: 19,
  16: 20,
  17: 20,
  18: 27,
  19: 27,
  20: 22,
  21: 20,
  22: 17,
  23: 12,
};

/**
 * Calculates the last 1 week's average rider turn-up for each slot hour (0 to 23).
 * Sourced directly from S2P and OTP analytics (`COUNTUNIQUE rider_number` as `ridersCount`).
 */
export async function fetchAvgTurnUpBySlot(params: {
  storeId: string;
  timeZone?: string;
  planningDate?: string;
  warehouseId?: string;
}): Promise<Record<number, number>> {
  const { storeId, timeZone = 'Asia/Kolkata', planningDate, warehouseId } = params;
  const normWh = (warehouseId || '').toUpperCase().trim();
  const slotSum: Record<number, number> = {};
  const slotCount: Record<number, number> = {};

  // Short-circuit in test environments or dummy store IDs
  if (!storeId || storeId.startsWith('test-')) {
    const result: Record<number, number> = {};
    for (let h = 0; h < 24; h++) {
      result[h] = normWh === 'TMK7' && TMK7_BASELINE_TURN_UP[h] !== undefined ? TMK7_BASELINE_TURN_UP[h] : 0;
    }
    return result;
  }

  try {
    let res: Awaited<ReturnType<typeof fetchS2POtpAnalytics>> | null = null;

    // 1. If planningDate is provided, query the 7-day operational window prior to planningDate
    if (planningDate) {
      const [y, m, d] = planningDate.split('-').map(Number);
      if (!isNaN(y) && !isNaN(m) && !isNaN(d)) {
        const targetUtc = Date.UTC(y, m - 1, d, 12, 0, 0);
        const endUtc = targetUtc - 86400000;
        const startUtc = targetUtc - 7 * 86400000;
        const sD = new Date(startUtc);
        const eD = new Date(endUtc);
        const fmt = (dt: Date) =>
          `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;

        res = await withTimeout(
          fetchS2POtpAnalytics({
            storeId,
            startDate: fmt(sD),
            endDate: fmt(eD),
          }),
          1500,
          { data: null, source: 'cache' as const }
        );
      }
    }

    // 2. Query last 7 completed days relative to today if no data yet
    if (!res?.data?.days || res.data.days.length === 0) {
      const range7 = getDateRangeForDays(7, timeZone);
      res = await withTimeout(
        fetchS2POtpAnalytics({
          storeId,
          startDate: range7.startDate,
          endDate: range7.endDate,
        }),
        1500,
        { data: null, source: 'cache' as const }
      );
    }

    // 3. If still no data in recent calendar windows, find the latest available order date in the store
    if (!res?.data?.days || res.data.days.length === 0) {
      try {
        const { data: latestOrder } = await supabase
          .from('orders')
          .select('order_date')
          .eq('store_id', storeId)
          .order('order_date', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (latestOrder?.order_date) {
          const maxDateStr = String(latestOrder.order_date).slice(0, 10);
          const [mY, mM, mD] = maxDateStr.split('-').map(Number);
          const maxUtc = Date.UTC(mY, mM - 1, mD, 12, 0, 0);
          const startUtc = maxUtc - 6 * 86400000;
          const sD = new Date(startUtc);
          const fmt = (dt: Date) =>
            `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;

          res = await withTimeout(
            fetchS2POtpAnalytics({
              storeId,
              startDate: fmt(sD),
              endDate: maxDateStr,
            }),
            1500,
            { data: null, source: 'cache' as const }
          );
        }
      } catch {
        // Continue to fallback
      }
    }

    // 4. Broader 30-day window fallback if still empty
    if (!res?.data?.days || res.data.days.length === 0) {
      const range30 = getDateRangeForDays(30, timeZone);
      res = await withTimeout(
        fetchS2POtpAnalytics({
          storeId,
          startDate: range30.startDate,
          endDate: range30.endDate,
        }),
        1500,
        { data: null, source: 'cache' as const }
      );
    }

    // 5. Aggregate available days
    if (res?.data?.days && res.data.days.length > 0) {
      // Days are sorted descending (most recent first); take the up to 7 most recent days
      const availableDays = res.data.days.slice(0, 7);
      for (const day of availableDays) {
        for (const slot of day.slots) {
          const h = slot.slotHour;
          if (slot.ridersCount > 0 || slot.ordersCount > 0) {
            slotSum[h] = (slotSum[h] || 0) + (slot.ridersCount || 0);
            slotCount[h] = (slotCount[h] || 0) + 1;
          }
        }
      }
    }
  } catch (err) {
    console.warn('Failed to fetch S2P & OTP turn-up for planning:', err);
  }

  const result: Record<number, number> = {};
  for (let h = 0; h < 24; h++) {
    const total = slotSum[h] || 0;
    const cnt = slotCount[h] || 0;
    if (cnt > 0) {
      result[h] = Math.floor(total / cnt);
    } else if (normWh === 'TMK7' && TMK7_BASELINE_TURN_UP[h] !== undefined) {
      // Fallback baseline for TMK7 if no operational orders recorded yet
      result[h] = TMK7_BASELINE_TURN_UP[h];
    } else {
      result[h] = 0;
    }
  }

  return result;
}

/**
 * Assembles the full Day Planning Summary for a given store, date, and DPH.
 */
export async function fetchPlanningForDate(params: {
  storeId: string;
  warehouseId: string;
  dateStr: string;
  targetDph?: number;
  timeZone?: string;
  avgTurnUpMap?: Record<number, number>;
  plannedTurnUpMap?: Record<number, number>;
}): Promise<DayPlanningSummary> {
  const {
    storeId,
    warehouseId,
    dateStr,
    avgTurnUpMap: overrideTurnUp,
    plannedTurnUpMap: overridePlannedTurnUp,
  } = params;
  const normWh = (warehouseId || 'TMK7').toUpperCase().trim();

  // 1. Resolve Target DPH (per-date snapshot first, falling back to store default)
  const dph =
    params.targetDph !== undefined && params.targetDph > 0
      ? params.targetDph
      : await fetchStoreTargetDphForDate(normWh, dateStr);

  // 2. Resolve Planned Turn-Up Map from marked attendance (or test override if supplied)
  let plannedTurnUpMap: Record<number, number> | null =
    overridePlannedTurnUp ?? overrideTurnUp ?? null;
  let attendancePresentCount = 0;
  let attendanceTotalRoster = 0;
  let hasAttendanceData = false;
  let attendanceRecords: RiderAttendanceRecord[] = [];
  let isTurnUpFromRoster = false;

  if (!plannedTurnUpMap) {
    try {
      const attendance = await fetchStoreRiderAttendance({
        storeId,
        warehouseId: normWh,
        attendanceDate: dateStr,
        timeZone: params.timeZone || 'Asia/Kolkata',
      });
      attendanceRecords = attendance.records;
      attendancePresentCount = attendance.presentCount;
      attendanceTotalRoster = attendance.totalRiders;
      hasAttendanceData = attendance.presentCount > 0 || attendance.records.some((r) => r.status !== 'unmarked');
      isTurnUpFromRoster = false;

      // Strictly count riders marked Present; unmarked dates always have 0 planned turn-up
      plannedTurnUpMap = calculateSlotTurnUpFromAttendance(attendance.records);
    } catch (err) {
      console.warn('Could not load attendance for planning:', err);
    }
  }

  if (!plannedTurnUpMap) {
    plannedTurnUpMap = {};
  }

  // 3. Load SNOP forecast records for this warehouse (with targeted DB lookup if date missing locally)
  let allRecords = getStoredSnopRecords(normWh);
  if (allRecords.length === 0) {
    allRecords = await fetchStoreSnopForecast(normWh);
  }
  let dayRecords = allRecords.filter((r) => r.dateStr === dateStr);
  if (dayRecords.length === 0 && storeId && !storeId.startsWith('test-')) {
    try {
      const { data: dateRows, error: dateErr } = await withTimeout(
        supabase
          .from('store_snop_forecast')
          .select('city, warehouse_id, forecast_date, slot_hour, projected_orders')
          .eq('warehouse_id', normWh)
          .eq('forecast_date', dateStr)
          .order('slot_hour', { ascending: true }),
        6000,
        { data: null, error: null }
      );
      if (!dateErr && Array.isArray(dateRows) && dateRows.length > 0) {
        dayRecords = dateRows.map((r) => ({
          city: r.city || '',
          warehouseId: (r.warehouse_id || normWh).toUpperCase().trim(),
          dateStr: String(r.forecast_date),
          hour: Number(r.slot_hour),
          projectedOrders: Number(r.projected_orders),
        }));
      }
    } catch {
      // Fall back gracefully if offline
    }
  }
  const hasSnopData = dayRecords.length > 0;

  // Build a map of projected orders by hour
  const orderMap = new Map<number, number>();
  for (const r of dayRecords) {
    orderMap.set(r.hour, (orderMap.get(r.hour) || 0) + r.projectedOrders);
  }

  // Operating slot hours: 6 AM to 11 PM (hours 6 to 23)
  const slotRows: SlotPlanningRow[] = [];
  let totalOrders = 0;
  let peakRequired = 0;
  let peakHour = 6;
  let sumRequired = 0;
  let sumTurnUp = 0;
  let peakTurnUp = 0;
  let activeSlotCount = 0;

  for (let h = 6; h <= 23; h++) {
    const projectedOrders = orderMap.get(h) ?? 0;
    const requiredRiders = calculateRequiredRiders(projectedOrders, dph);
    const rawTurnUp = plannedTurnUpMap[h] ?? 0;
    // Round down to nearest whole number (integer riders)
    const plannedTurnUp = Math.floor(rawTurnUp);
    const delta = plannedTurnUp - requiredRiders;
    const turnUpCoveragePct =
      requiredRiders > 0 ? Math.round((plannedTurnUp / requiredRiders) * 100) : 100;

    let status: 'surplus' | 'balanced' | 'deficit' = 'balanced';
    if (plannedTurnUp < requiredRiders) {
      status = 'deficit';
    } else if (plannedTurnUp > requiredRiders) {
      status = 'surplus';
    }

    const slotRiders = attendanceRecords.length > 0
      ? getRidersForSlot(attendanceRecords, h)
      : [];

    slotRows.push({
      hour: h,
      slotLabel: formatPlanningSlotLabel(h),
      projectedOrders,
      targetDph: dph,
      requiredRiders,
      plannedTurnUp,
      avgTurnUpLastWeek: plannedTurnUp,
      deltaTurnUpVsRequired: delta,
      turnUpCoveragePct,
      status,
      slotRiders,
    });

    totalOrders += projectedOrders;
    sumRequired += requiredRiders;
    sumTurnUp += plannedTurnUp;
    if (plannedTurnUp > peakTurnUp) {
      peakTurnUp = plannedTurnUp;
    }
    if (requiredRiders > peakRequired) {
      peakRequired = requiredRiders;
      peakHour = h;
    }
    if (projectedOrders > 0 || requiredRiders > 0 || plannedTurnUp > 0) {
      activeSlotCount += 1;
    }
  }

  const denominator = activeSlotCount > 0 ? activeSlotCount : 18;
  const avgRequiredRiders = Math.round((sumRequired / denominator) * 10) / 10;
  // Round down average turn-up to nearest whole number
  const avgTurnUp = Math.floor(sumTurnUp / denominator);
  const netTurnUpDelta = sumTurnUp - sumRequired;

  // Peak for Morning Shift (6 AM to 3 PM: hours 6 to 14)
  const morningSlots = slotRows.filter((s) => s.hour >= 6 && s.hour < 15);
  let peakMorning: ShiftPeakMetrics = morningSlots[0]
    ? {
        hour: morningSlots[0].hour,
        slotLabel: morningSlots[0].slotLabel,
        projectedOrders: morningSlots[0].projectedOrders,
        requiredRiders: morningSlots[0].requiredRiders,
      }
    : {
        hour: 6,
        slotLabel: '6 AM',
        projectedOrders: 0,
        requiredRiders: 0,
      };

  for (const s of morningSlots) {
    if (s.projectedOrders > peakMorning.projectedOrders) {
      peakMorning = {
        hour: s.hour,
        slotLabel: s.slotLabel,
        projectedOrders: s.projectedOrders,
        requiredRiders: s.requiredRiders,
      };
    }
  }

  // Peak for 2nd Shift (3 PM to 12 AM: hours 15 to 23)
  const secondSlots = slotRows.filter((s) => s.hour >= 15 && s.hour < 24);
  let peakSecond: ShiftPeakMetrics = secondSlots[0]
    ? {
        hour: secondSlots[0].hour,
        slotLabel: secondSlots[0].slotLabel,
        projectedOrders: secondSlots[0].projectedOrders,
        requiredRiders: secondSlots[0].requiredRiders,
      }
    : {
        hour: 15,
        slotLabel: '3 PM',
        projectedOrders: 0,
        requiredRiders: 0,
      };

  for (const s of secondSlots) {
    if (s.projectedOrders > peakSecond.projectedOrders) {
      peakSecond = {
        hour: s.hour,
        slotLabel: s.slotLabel,
        projectedOrders: s.projectedOrders,
        requiredRiders: s.requiredRiders,
      };
    }
  }

  return {
    dateStr,
    warehouseId: normWh,
    targetDph: dph,
    totalProjectedOrders: Math.round(totalOrders * 10) / 10,
    peakRequiredRiders: peakRequired,
    peakHour,
    peakMorning,
    peakSecond,
    avgRequiredRiders,
    peakTurnUp: Math.round(peakTurnUp * 10) / 10,
    avgTurnUp,
    netTurnUpDelta,
    slots: slotRows,
    hasSnopData,
    hasAttendanceData,
    attendancePresentCount,
    attendanceTotalRoster,
    isTurnUpFromRoster,
  };
}

/**
 * Synchronously recalculates an existing DayPlanningSummary in-memory with a new Target DPH.
 * Updates Required Riders [CEIL(Orders / DPH)], Turn-Up Deltas, Shift Peaks, and Status
 * with zero network latency.
 */
export function recalculatePlanningWithDph(
  summary: DayPlanningSummary,
  newDph: number
): DayPlanningSummary {
  if (!summary || isNaN(newDph) || newDph <= 0) return summary;

  let totalOrders = 0;
  let peakRequired = 0;
  let peakHour = 6;
  let sumRequired = 0;
  let sumTurnUp = 0;
  let peakTurnUp = 0;
  let activeSlotCount = 0;

  const updatedSlots: SlotPlanningRow[] = summary.slots.map((s) => {
    const requiredRiders = calculateRequiredRiders(s.projectedOrders, newDph);
    const plannedTurnUp = s.plannedTurnUp ?? s.avgTurnUpLastWeek ?? 0;
    const delta = plannedTurnUp - requiredRiders;
    const turnUpCoveragePct =
      requiredRiders > 0 ? Math.round((plannedTurnUp / requiredRiders) * 100) : 100;

    let status: 'surplus' | 'balanced' | 'deficit' = 'balanced';
    if (plannedTurnUp < requiredRiders) {
      status = 'deficit';
    } else if (plannedTurnUp > requiredRiders) {
      status = 'surplus';
    }

    totalOrders += s.projectedOrders;
    sumRequired += requiredRiders;
    sumTurnUp += plannedTurnUp;
    if (plannedTurnUp > peakTurnUp) {
      peakTurnUp = plannedTurnUp;
    }
    if (requiredRiders > peakRequired) {
      peakRequired = requiredRiders;
      peakHour = s.hour;
    }
    if (s.projectedOrders > 0 || requiredRiders > 0 || plannedTurnUp > 0) {
      activeSlotCount += 1;
    }

    return {
      ...s,
      targetDph: newDph,
      requiredRiders,
      plannedTurnUp,
      avgTurnUpLastWeek: plannedTurnUp,
      deltaTurnUpVsRequired: delta,
      turnUpCoveragePct,
      status,
    };
  });

  const denominator = activeSlotCount > 0 ? activeSlotCount : 18;
  const avgRequiredRiders = Math.round((sumRequired / denominator) * 10) / 10;
  const avgTurnUp = Math.floor(sumTurnUp / denominator);
  const netTurnUpDelta = sumTurnUp - sumRequired;

  // Peak for Morning Shift (6 AM to 3 PM: hours 6 to 14)
  const morningSlots = updatedSlots.filter((s) => s.hour >= 6 && s.hour < 15);
  let peakMorning: ShiftPeakMetrics = morningSlots[0]
    ? {
        hour: morningSlots[0].hour,
        slotLabel: morningSlots[0].slotLabel,
        projectedOrders: morningSlots[0].projectedOrders,
        requiredRiders: morningSlots[0].requiredRiders,
      }
    : {
        hour: 6,
        slotLabel: '6 AM',
        projectedOrders: 0,
        requiredRiders: 0,
      };

  for (const s of morningSlots) {
    if (s.projectedOrders > peakMorning.projectedOrders) {
      peakMorning = {
        hour: s.hour,
        slotLabel: s.slotLabel,
        projectedOrders: s.projectedOrders,
        requiredRiders: s.requiredRiders,
      };
    }
  }

  // Peak for 2nd Shift (3 PM to 12 AM: hours 15 to 23)
  const secondSlots = updatedSlots.filter((s) => s.hour >= 15 && s.hour < 24);
  let peakSecond: ShiftPeakMetrics = secondSlots[0]
    ? {
        hour: secondSlots[0].hour,
        slotLabel: secondSlots[0].slotLabel,
        projectedOrders: secondSlots[0].projectedOrders,
        requiredRiders: secondSlots[0].requiredRiders,
      }
    : {
        hour: 15,
        slotLabel: '3 PM',
        projectedOrders: 0,
        requiredRiders: 0,
      };

  for (const s of secondSlots) {
    if (s.projectedOrders > peakSecond.projectedOrders) {
      peakSecond = {
        hour: s.hour,
        slotLabel: s.slotLabel,
        projectedOrders: s.projectedOrders,
        requiredRiders: s.requiredRiders,
      };
    }
  }

  return {
    ...summary,
    targetDph: newDph,
    totalProjectedOrders: Math.round(totalOrders * 10) / 10,
    peakRequiredRiders: peakRequired,
    peakHour,
    peakMorning,
    peakSecond,
    avgRequiredRiders,
    peakTurnUp: Math.round(peakTurnUp * 10) / 10,
    avgTurnUp,
    netTurnUpDelta,
    slots: updatedSlots,
  };
}

/**
 * Exports daily planning sheet to Excel (.xlsx) workbook.
 */
export function exportPlanningToExcel(summary: DayPlanningSummary, storeName: string): void {
  const rows: Array<Array<string | number>> = [
    ['Urban Connect — Operations Slot Planning Sheet'],
    ['Store', `${summary.warehouseId} — ${storeName}`],
    ['Planning Date', summary.dateStr],
    ['Target DPH', summary.targetDph],
    ['Total Projected Orders', summary.totalProjectedOrders],
    ['Peak Required Riders', summary.peakRequiredRiders],
    ['Average Required Riders', summary.avgRequiredRiders],
    ['Average Planned Turn-Up', summary.avgTurnUp],
    ['Net Status', summary.netTurnUpDelta < 0 ? `${summary.netTurnUpDelta} Short` : summary.netTurnUpDelta > 0 ? `+${summary.netTurnUpDelta} Surplus` : 'Balanced'],
    [''],
    [
      'Slot Hour',
      'Slot Window',
      'Projected Orders',
      'Required Riders [CEIL(Orders/DPH)]',
      'Planned Turn-Up',
      'Status',
    ],
  ];

  for (const s of summary.slots) {
    const turnUp = s.plannedTurnUp ?? s.avgTurnUpLastWeek ?? 0;
    const statusText =
      s.requiredRiders === 0 && turnUp === 0
        ? '—'
        : s.deltaTurnUpVsRequired < 0
        ? `${s.deltaTurnUpVsRequired} Short`
        : s.deltaTurnUpVsRequired > 0
        ? `+${s.deltaTurnUpVsRequired} Surplus`
        : 'Balanced';

    rows.push([
      s.hour,
      s.slotLabel,
      s.projectedOrders,
      s.requiredRiders,
      turnUp,
      statusText,
    ]);
  }

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, 'Planning Summary');

  const outFilename = `${summary.warehouseId}_Planning_${summary.dateStr}.xlsx`;
  XLSX.writeFile(wb, outFilename);
}
