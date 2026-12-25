// ==============================================================================
// Plan vs Actual Attendance & Turn-Up Audit Service
// Reconciles marked rider attendance & scheduled shifts against authoritative
// actual order delivery data (public.orders) for historical operational dates.
// Identifies No-Shows (False Present), Late Arrivals (missed starting slots),
// Early Departures, and Unplanned Turn-Ups.
// ==============================================================================

import * as XLSX from 'xlsx';
import { supabase } from '../config/supabaseClient';
import { cleanRiderDisplayName, normalizeRiderName } from './activeRiderService';
import {
  type RiderAttendanceRecord,
  type AttendanceStatus,
  fetchStoreAttendanceDates,
  fetchStoreRiderAttendance,
  getStoreTodayIsoDate,
  LOCAL_STORAGE_ATTENDANCE_PREFIX,
} from './riderAttendanceService';
import {
  formatShiftTimings,
  getRiderShiftsForStore,
  type RiderShiftConfig,
} from './riderShiftService';

export const LOCAL_STORAGE_AUDIT_SNAPSHOT_PREFIX = 'urban_connect_audit_snapshot_';
export const LOCAL_STORAGE_AUDIT_REMARKS_PREFIX = 'urban_connect_audit_remarks_';
export const AUDIT_REMARK_RETENTION_DAYS = 30;
export const CURRENT_AUDIT_SNAPSHOT_VERSION = 2;

export type AuditRemarkCategory = 'NO_SHOW' | 'LATE_ARRIVAL' | 'UNPLANNED_TURNUP';

export const NO_SHOW_LATE_REMARK_OPTIONS = [
  'Defaulter- Untagged/Blocked the rider',
  'Health issue',
  'Vehicle Breakdown',
  'Family emergency',
  'Slot not available',
] as const;

export const UNPLANNED_TURNUP_REMARK_OPTIONS = [
  'New Rider',
  'unresponsive while taking attendance',
] as const;

export function getAuditRemarkOptions(category: AuditRemarkCategory): readonly string[] {
  if (category === 'UNPLANNED_TURNUP') {
    return UNPLANNED_TURNUP_REMARK_OPTIONS;
  }
  return NO_SHOW_LATE_REMARK_OPTIONS;
}

export interface PlanVsActualAuditRemark {
  id?: string;
  storeId: string;
  warehouseId: string;
  auditDate: string; // "YYYY-MM-DD"
  normalizedName: string;
  riderName: string;
  category: AuditRemarkCategory;
  remarkReason: string;
  updatedBy?: string | null;
  updatedAt?: string;
}

export type AdherenceCategory =
  | 'NO_SHOW'           // Marked Present, 0 orders delivered
  | 'LATE_ARRIVAL'      // Marked Present, arrived after scheduled start slot
  | 'EARLY_DEPARTURE'   // Marked Present, last order before scheduled end slot
  | 'COMPLIANT'         // Marked Present, started on time, completed shift
  | 'UNPLANNED_TURNUP'  // Marked Absent or Unmarked, but delivered orders
  | 'ABSENT_CONFIRMED'  // Marked Absent, 0 orders delivered
  | 'INACTIVE_UNMARKED';// Unmarked, 0 orders delivered

export interface RiderSlotAdherence {
  riderName: string;
  normalizedName: string;
  phone: string | null;
  onboardedBy: string | null;
  shiftType: string;
  shiftTimingsLabel?: string; // e.g. "8 AM – 2 PM & 5 PM – 11 PM" or "Unassigned"
  scheduledStartHour: number;
  scheduledEndHour: number;
  scheduledSlots: number[]; // e.g. [6, 7, 8, 9, 10, 11, 12, 13, 14]
  attendanceStatus: AttendanceStatus;
  isPresentMarked: boolean;
  actualSlots: number[];    // e.g. [9, 10, 11, 12, 13, 14]
  firstOrderHour: number | null;
  lastOrderHour: number | null;
  totalOrders: number;
  totalHoursClocked: number;
  lateArrivalHours: number; // e.g. 9 - 6 = 3
  earlyDepartureHours: number;
  missedStartingSlots: number[]; // e.g. [6, 7, 8]
  missedEndingSlots: number[];
  allMissedSlots: number[];
  adherenceCategory: AdherenceCategory;
  adherenceBadgeText: string;
  adherenceSeverity: 'danger' | 'warning' | 'success' | 'info' | 'neutral';
}

export interface HourlySlotReconciliation {
  hour: number;
  slotLabel: string; // "6 AM"
  plannedTurnUp: number;
  actualTurnUp: number;
  variance: number; // actualTurnUp - plannedTurnUp
  status: 'deficit' | 'balanced' | 'surplus';
  plannedRiders: string[];
  actualRiders: string[];
  missingRiders: string[]; // planned but did not turn up in this slot
  unplannedRiders: string[]; // active in this slot but not scheduled
}

export interface PlanVsActualAuditSummary {
  storeId: string;
  warehouseId: string;
  auditDate: string; // "YYYY-MM-DD"
  formattedDate: string; // "Mon, 03 Nov 2026"
  hasData: boolean; // true if actual order data or attendance exists
  hasOrderData: boolean; // true if actual delivered orders exist
  hasAttendanceData: boolean; // true if attendance was marked
  totalOrdersCount: number; // total actual orders on this date
  totalRosterCount: number;
  plannedPresentCount: number;
  plannedWorkedCount?: number; // Marked Present riders who delivered >= 1 order
  actualWorkedCount: number;
  turnUpRatePct: number;
  noShowCount: number;
  lateArrivalCount: number;
  avgLateArrivalHours: number;
  earlyDepartureCount: number;
  totalMissedSlotHours: number;
  unplannedTurnUpCount: number;
  compliantCount: number;
  hourlySlots: HourlySlotReconciliation[];
  riders: RiderSlotAdherence[];
  isFromSnapshot?: boolean;
  snapshotCapturedAt?: string;
  snapshotVersion?: number;
}

/**
 * Wraps an async promise or thenable with a timeout so network hangs never block UI or tests.
 */
function withTimeout<T, F = T>(promise: PromiseLike<T>, ms: number, fallback: F): Promise<T | F> {
  const isTest =
    typeof process !== 'undefined' &&
    (Boolean(process.env?.VITEST) || process.env?.NODE_ENV === 'test');
  const timeoutMs = isTest ? Math.min(ms, 600) : Math.max(ms, 12000);
  return Promise.race([
    Promise.resolve(promise),
    new Promise<F>((resolve) => setTimeout(() => resolve(fallback), timeoutMs)),
  ]);
}

/**
 * Formats a slot hour (0-23) to concise 12-hour format string (e.g. "6 AM", "3 PM").
 */
export function formatAuditSlotLabel(hour: number): string {
  const ampm = hour >= 12 ? 'PM' : 'AM';
  const display12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${display12} ${ampm}`;
}

/**
 * Expands a [minDateStr, maxDateStr] range into all calendar dates inclusive,
 * returned descending (newest first).
 */
export function expandDateRange(minDateStr: string, maxDateStr: string): string[] {
  if (!minDateStr || !maxDateStr) return [];
  const minClean = minDateStr.slice(0, 10);
  const maxClean = maxDateStr.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(minClean) || !/^\d{4}-\d{2}-\d{2}$/.test(maxClean)) {
    return [];
  }
  const [minY, minM, minD] = minClean.split('-').map(Number);
  const [maxY, maxM, maxD] = maxClean.split('-').map(Number);
  const minUtc = Date.UTC(minY, minM - 1, minD, 12, 0, 0);
  const maxUtc = Date.UTC(maxY, maxM - 1, maxD, 12, 0, 0);
  if (minUtc > maxUtc) return [];

  const dates: string[] = [];
  const oneDay = 86400000;
  for (let t = maxUtc; t >= minUtc; t -= oneDay) {
    const d = new Date(t);
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    dates.push(`${yyyy}-${mm}-${dd}`);
  }
  return dates;
}

/**
 * Fetches all distinct calendar dates available in orders, batches, and attendance for a store,
 * combined with recent historical dates, sorted descending (newest previous date first).
 */
export async function fetchAvailableAuditDates(
  storeId: string,
  timeZone: string = 'Asia/Kolkata',
  warehouseId?: string
): Promise<string[]> {
  if (storeId && storeId.startsWith('test-')) {
    return getFallbackAuditDates(timeZone);
  }

  const discoveredDates = new Set<string>();

  try {
    // 1. High-speed single-RPC order date lookup (replaces 4 separate batches/orders queries)
    let orderDatesLoadedViaRpc = false;
    try {
      const { data: rpcDates, error: rpcDatesErr } = await withTimeout(
        supabase.rpc('get_store_order_dates', { p_store_id: storeId }),
        10000,
        { data: null, error: { message: 'timeout' } }
      );
      if (!rpcDatesErr && Array.isArray(rpcDates)) {
        orderDatesLoadedViaRpc = true;
        for (const row of rpcDates as Array<{ order_date?: string }>) {
          const d = String(row.order_date ?? '').slice(0, 10);
          if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
            discoveredDates.add(d);
          }
        }
      }
    } catch {
      orderDatesLoadedViaRpc = false;
    }

    // Fallback ONLY if get_store_order_dates RPC is not yet deployed
    if (!orderDatesLoadedViaRpc) {
      const [{ data: latestOrders }, { data: earliestOrders }] = await Promise.all([
        withTimeout(
          supabase
            .from('orders')
            .select('order_date')
            .eq('store_id', storeId)
            .order('order_date', { ascending: false })
            .limit(1),
          12000,
          { data: null, error: null }
        ),
        withTimeout(
          supabase
            .from('orders')
            .select('order_date')
            .eq('store_id', storeId)
            .order('order_date', { ascending: true })
            .limit(1),
          12000,
          { data: null, error: null }
        ),
      ]);

      if (latestOrders?.[0]?.order_date && earliestOrders?.[0]?.order_date) {
        const minD = String(earliestOrders[0].order_date).slice(0, 10);
        const maxD = String(latestOrders[0].order_date).slice(0, 10);
        const expanded = expandDateRange(minD, maxD);
        for (const d of expanded) {
          discoveredDates.add(d);
        }
      }
    }

    // 2. Fetch ALL distinct attendance dates via RPC (avoids PostgREST row-limit truncation)
    const normWh = (warehouseId || '').toUpperCase().trim();
    if (normWh) {
      const attDates = await fetchStoreAttendanceDates(normWh);
      for (const d of attDates) {
        discoveredDates.add(d);
      }
    }

    // 3. Fetch archived >30-day Plan vs Actual Audit snapshot dates
    const { data: snapshotDates } = await withTimeout(
      supabase
        .from('plan_vs_actual_audit_snapshots')
        .select('audit_date')
        .eq('store_id', storeId)
        .order('audit_date', { ascending: false })
        .limit(1000),
      12000,
      { data: null, error: null }
    );

    if (Array.isArray(snapshotDates)) {
      for (const row of snapshotDates) {
        if (row.audit_date) {
          discoveredDates.add(String(row.audit_date).slice(0, 10));
        }
      }
    }

    // 6. Check localStorage keys for cached attendance or audit snapshots for this store
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        for (let i = 0; i < window.localStorage.length; i++) {
          const key = window.localStorage.key(i);
          if (
            key &&
            (key.startsWith(LOCAL_STORAGE_ATTENDANCE_PREFIX) ||
              key.startsWith(LOCAL_STORAGE_AUDIT_SNAPSHOT_PREFIX))
          ) {
            const parts = key.split('_');
            const datePart = parts[parts.length - 1];
            if (/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
              discoveredDates.add(datePart);
            }
          }
        }
      } catch {
        // ignore storage errors
      }
    }
  } catch (err) {
    console.warn('Error fetching available audit dates:', err);
  }

  // 6. Merge recent historical dates (today and past 14 days) so users have a rich list of selectable historical dates
  const fallbackDates = getFallbackAuditDates(timeZone);
  for (const d of fallbackDates) {
    discoveredDates.add(d);
  }

  const sortedDates = Array.from(discoveredDates).sort((a, b) => b.localeCompare(a));
  return sortedDates.length > 0 ? sortedDates : fallbackDates;
}

function getFallbackAuditDates(timeZone: string = 'Asia/Kolkata'): string[] {
  const now = new Date();
  const dtf = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const todayStr = dtf.format(now);
  const [tY, tM, tD] = todayStr.split('-').map(Number);
  const anchorUtc = Date.UTC(tY, tM - 1, tD, 12, 0, 0);

  const dates: string[] = [todayStr];
  // Go back 14 days starting from yesterday
  for (let i = 1; i <= 14; i++) {
    const d = new Date(anchorUtc - i * 86400000);
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    dates.push(`${yyyy}-${mm}-${dd}`);
  }
  return dates;
}

function getAuditSnapshotStorageKey(storeId: string, dateStr: string): string {
  return `${LOCAL_STORAGE_AUDIT_SNAPSHOT_PREFIX}${storeId}_${dateStr}`;
}

/**
 * Pure audit computation engine reconciling saved attendance/shifts against actual order rows.
 * Correctly handles Split Shift break hours (via scheduledSlots membership), UNASSIGNED shifts,
 * and computes Planned Turn-Up Rate strictly as plannedWorkedCount / plannedPresentCount.
 */
export function computePlanVsActualAudit(params: {
  storeId: string;
  warehouseId: string;
  dateStr: string;
  attendanceRecords: RiderAttendanceRecord[];
  shiftsMap?: Map<string, RiderShiftConfig> | null;
  orderRows: Array<{
    rider_name: string | null;
    slot_hour: number;
    order_id?: string;
    order_count?: number;
  }>;
}): PlanVsActualAuditSummary {
  const { storeId, warehouseId, dateStr, attendanceRecords, shiftsMap, orderRows } = params;
  const normWh = (warehouseId || 'TMK7').toUpperCase().trim();

  // 1. Aggregate orders by normalized rider name
  const actualRiderSlots = new Map<string, Set<number>>();
  const actualRiderOrders = new Map<string, number>();
  const canonicalRiderDisplayName = new Map<string, string>();

  for (const row of orderRows) {
    const rawName = row.rider_name;
    if (!rawName || typeof rawName !== 'string') continue;
    const cleanName = cleanRiderDisplayName(rawName);
    if (!cleanName || cleanName === '-' || cleanName.toLowerCase() === 'null') continue;
    const normName = normalizeRiderName(cleanName);
    if (!normName) continue;

    if (!canonicalRiderDisplayName.has(normName) || !rawName.includes('*')) {
      canonicalRiderDisplayName.set(normName, cleanName);
    }

    if (!actualRiderSlots.has(normName)) {
      actualRiderSlots.set(normName, new Set<number>());
    }

    const slot = Number(row.slot_hour);
    if (Number.isFinite(slot) && slot >= 0 && slot <= 23) {
      actualRiderSlots.get(normName)!.add(slot);
    }

    const countIncrement =
      row.order_count != null && Number.isFinite(Number(row.order_count)) && Number(row.order_count) > 0
        ? Number(row.order_count)
        : 1;
    actualRiderOrders.set(normName, (actualRiderOrders.get(normName) ?? 0) + countIncrement);
  }

  // 2. Build unified map of riders across Attendance + Actual Orders
  const attendanceRecordsMap = new Map<string, RiderAttendanceRecord>();
  for (const rec of attendanceRecords) {
    const norm = rec.normalizedName || normalizeRiderName(rec.riderName);
    if (norm) {
      attendanceRecordsMap.set(norm, rec);
    }
  }

  const allRiderNorms = new Set<string>([
    ...attendanceRecordsMap.keys(),
    ...actualRiderSlots.keys(),
  ]);

  const riders: RiderSlotAdherence[] = [];

  let noShowCount = 0;
  let lateArrivalCount = 0;
  let totalLateHoursSum = 0;
  let earlyDepartureCount = 0;
  let totalMissedSlotHoursSum = 0;
  let unplannedTurnUpCount = 0;
  let compliantCount = 0;
  let plannedPresentCount = 0;
  let plannedWorkedCount = 0;
  let actualWorkedCount = 0;

  for (const norm of allRiderNorms) {
    const attRecord = attendanceRecordsMap.get(norm);
    const shiftConfig = shiftsMap?.get(norm);
    const actualSlotsSet = actualRiderSlots.get(norm) ?? new Set<number>();
    const totalOrders = actualRiderOrders.get(norm) ?? 0;
    const hasActualOrders = actualSlotsSet.size > 0 || totalOrders > 0;

    const riderName =
      canonicalRiderDisplayName.get(norm) ||
      attRecord?.riderName ||
      shiftConfig?.riderName ||
      norm;

    const phone = attRecord?.phone || null;
    const onboardedBy = attRecord?.onboardedBy || shiftConfig?.onboardedBy || null;
    const shiftType = attRecord?.shiftType || shiftConfig?.shiftType || 'UNASSIGNED';
    const isUnassigned = shiftType.trim().toUpperCase() === 'UNASSIGNED';

    // Scheduled start and end hours
    const s1Start = Number(attRecord?.slot1StartHour ?? shiftConfig?.slot1StartHour ?? 6);
    const s1End = Number(attRecord?.slot1EndHour ?? shiftConfig?.slot1EndHour ?? 15);
    const s2Start = attRecord?.slot2StartHour ?? shiftConfig?.slot2StartHour ?? null;
    const s2End = attRecord?.slot2EndHour ?? shiftConfig?.slot2EndHour ?? null;

    // Determine exact scheduled slot hours (skipping UNASSIGNED shifts to stay consistent with Forward Plan)
    const scheduledSlots: number[] = [];
    if (!isUnassigned) {
      for (let h = s1Start; h < s1End; h++) {
        scheduledSlots.push(h);
      }
      if (s2Start != null && s2End != null && s2Start < s2End) {
        for (let h = s2Start; h < s2End; h++) {
          if (!scheduledSlots.includes(h)) {
            scheduledSlots.push(h);
          }
        }
      }
      scheduledSlots.sort((a, b) => a - b);
    }

    const scheduledStartHour = scheduledSlots.length > 0 ? scheduledSlots[0] : s1Start;
    const scheduledEndHour =
      scheduledSlots.length > 0 ? scheduledSlots[scheduledSlots.length - 1] + 1 : s1End;
    const shiftTimingsLabel = isUnassigned
      ? 'No shift assigned'
      : formatShiftTimings({
          slot1StartHour: s1Start,
          slot1EndHour: s1End,
          slot2StartHour: s2Start ?? undefined,
          slot2EndHour: s2End ?? undefined,
        });

    const attendanceStatus: AttendanceStatus = attRecord ? attRecord.status : 'unmarked';
    const isPresentMarked = attendanceStatus === 'present';

    if (isPresentMarked) {
      plannedPresentCount++;
    }
    if (hasActualOrders) {
      actualWorkedCount++;
    }

    const actualSlots = Array.from(actualSlotsSet).sort((a, b) => a - b);
    const firstOrderHour = actualSlots.length > 0 ? actualSlots[0] : null;
    const lastOrderHour = actualSlots.length > 0 ? actualSlots[actualSlots.length - 1] : null;
    const totalHoursClocked = actualSlots.length;

    let lateArrivalHours = 0;
    let earlyDepartureHours = 0;
    const missedStartingSlots: number[] = [];
    const missedEndingSlots: number[] = [];
    const allMissedSlots: number[] = [];

    let adherenceCategory: AdherenceCategory = 'INACTIVE_UNMARKED';
    let adherenceBadgeText = '⚪ Unmarked';
    let adherenceSeverity: 'danger' | 'warning' | 'success' | 'info' | 'neutral' = 'neutral';

    if (isPresentMarked) {
      if (!hasActualOrders) {
        adherenceCategory = 'NO_SHOW';
        adherenceBadgeText = '🔴 No-Show';
        adherenceSeverity = 'danger';
        noShowCount++;
        allMissedSlots.push(...scheduledSlots);
        totalMissedSlotHoursSum += scheduledSlots.length;
      } else {
        plannedWorkedCount++;
        if (scheduledSlots.length === 0) {
          adherenceCategory = 'COMPLIANT';
          adherenceBadgeText = '🟢 Worked (Shift Unassigned)';
          adherenceSeverity = 'info';
          compliantCount++;
        } else {
          if (firstOrderHour !== null && firstOrderHour > scheduledStartHour) {
            lateArrivalHours = firstOrderHour - scheduledStartHour;
            lateArrivalCount++;
            totalLateHoursSum += lateArrivalHours;
            for (const h of scheduledSlots) {
              if (h < firstOrderHour) {
                missedStartingSlots.push(h);
                allMissedSlots.push(h);
              }
            }
          }

          const scheduledLastSlot = scheduledSlots[scheduledSlots.length - 1];
          if (lastOrderHour !== null && lastOrderHour < scheduledLastSlot) {
            earlyDepartureHours = scheduledLastSlot - lastOrderHour;
            earlyDepartureCount++;
            for (const h of scheduledSlots) {
              if (h > lastOrderHour && !allMissedSlots.includes(h)) {
                missedEndingSlots.push(h);
                allMissedSlots.push(h);
              }
            }
          }

          for (const h of scheduledSlots) {
            if (!actualSlotsSet.has(h) && !allMissedSlots.includes(h)) {
              allMissedSlots.push(h);
            }
          }
          allMissedSlots.sort((a, b) => a - b);
          totalMissedSlotHoursSum += allMissedSlots.length;

          if (lateArrivalHours > 0 && earlyDepartureHours > 0) {
            adherenceCategory = 'LATE_ARRIVAL';
            adherenceBadgeText = `🟡 Late (${lateArrivalHours}h) & Left Early`;
            adherenceSeverity = 'warning';
          } else if (lateArrivalHours > 0) {
            adherenceCategory = 'LATE_ARRIVAL';
            adherenceBadgeText = `🟡 Late by ${lateArrivalHours}h`;
            adherenceSeverity = 'warning';
          } else if (earlyDepartureHours > 0) {
            adherenceCategory = 'EARLY_DEPARTURE';
            adherenceBadgeText = `🟠 Left Early (${earlyDepartureHours}h)`;
            adherenceSeverity = 'warning';
          } else if (allMissedSlots.length > 0) {
            adherenceCategory = 'EARLY_DEPARTURE';
            adherenceBadgeText = `⚪ Missed ${allMissedSlots.length} Slots`;
            adherenceSeverity = 'neutral';
          } else {
            adherenceCategory = 'COMPLIANT';
            adherenceBadgeText = '🟢 On-Time & Compliant';
            adherenceSeverity = 'success';
            compliantCount++;
          }
        }
      }
    } else {
      if (hasActualOrders) {
        adherenceCategory = 'UNPLANNED_TURNUP';
        adherenceBadgeText = '🟣 Unplanned Turn-Up';
        adherenceSeverity = 'info';
        unplannedTurnUpCount++;
      } else if (attendanceStatus === 'absent') {
        adherenceCategory = 'ABSENT_CONFIRMED';
        adherenceBadgeText = '⚫ Absent (Confirmed)';
        adherenceSeverity = 'neutral';
      } else {
        adherenceCategory = 'INACTIVE_UNMARKED';
        adherenceBadgeText = '⚪ Unmarked';
        adherenceSeverity = 'neutral';
      }
    }

    riders.push({
      riderName,
      normalizedName: norm,
      phone,
      onboardedBy,
      shiftType,
      shiftTimingsLabel,
      scheduledStartHour,
      scheduledEndHour,
      scheduledSlots,
      attendanceStatus,
      isPresentMarked,
      actualSlots,
      firstOrderHour,
      lastOrderHour,
      totalOrders,
      totalHoursClocked,
      lateArrivalHours,
      earlyDepartureHours,
      missedStartingSlots,
      missedEndingSlots,
      allMissedSlots,
      adherenceCategory,
      adherenceBadgeText,
      adherenceSeverity,
    });
  }

  const categorySortRank: Record<AdherenceCategory, number> = {
    NO_SHOW: 1,
    LATE_ARRIVAL: 2,
    EARLY_DEPARTURE: 3,
    UNPLANNED_TURNUP: 4,
    COMPLIANT: 5,
    ABSENT_CONFIRMED: 6,
    INACTIVE_UNMARKED: 7,
  };

  riders.sort((a, b) => {
    const rankDiff = categorySortRank[a.adherenceCategory] - categorySortRank[b.adherenceCategory];
    if (rankDiff !== 0) return rankDiff;
    if (b.lateArrivalHours !== a.lateArrivalHours) {
      return b.lateArrivalHours - a.lateArrivalHours;
    }
    return a.riderName.localeCompare(b.riderName);
  });

  // 3. Hourly Slot Reconciliation (Slots 6 AM to 11 PM) — strictly respects Split Shift scheduledSlots
  const hourlySlots: HourlySlotReconciliation[] = [];
  for (let h = 6; h <= 23; h++) {
    const plannedRiders: string[] = [];
    const actualRiders: string[] = [];

    for (const r of riders) {
      if (r.isPresentMarked && r.scheduledSlots.includes(h)) {
        plannedRiders.push(r.riderName);
      }
      if (r.actualSlots.includes(h)) {
        actualRiders.push(r.riderName);
      }
    }

    const missingRiders = plannedRiders.filter((name) => !actualRiders.includes(name));
    const unplannedRiders = actualRiders.filter((name) => !plannedRiders.includes(name));

    const plannedTurnUp = plannedRiders.length;
    const actualTurnUp = actualRiders.length;
    const variance = actualTurnUp - plannedTurnUp;
    const status: 'deficit' | 'balanced' | 'surplus' =
      variance < 0 ? 'deficit' : variance > 0 ? 'surplus' : 'balanced';

    hourlySlots.push({
      hour: h,
      slotLabel: formatAuditSlotLabel(h),
      plannedTurnUp,
      actualTurnUp,
      variance,
      status,
      plannedRiders,
      actualRiders,
      missingRiders,
      unplannedRiders,
    });
  }

  const dObj = new Date(`${dateStr}T00:00:00`);
  const formattedDate = dObj.toLocaleDateString('en-GB', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });

  const turnUpRatePct =
    plannedPresentCount > 0
      ? Math.round((plannedWorkedCount / plannedPresentCount) * 100)
      : 0;

  const avgLateArrivalHours =
    lateArrivalCount > 0
      ? Math.round((totalLateHoursSum / lateArrivalCount) * 10) / 10
      : 0;

  const totalOrdersCount = orderRows.reduce((acc, row) => {
    const inc =
      row.order_count != null &&
      Number.isFinite(Number(row.order_count)) &&
      Number(row.order_count) > 0
        ? Number(row.order_count)
        : 1;
    return acc + inc;
  }, 0);

  const hasOrderData = totalOrdersCount > 0;
  const hasAttendanceData = attendanceRecords.some(
    (r) => r.status === 'present' || r.status === 'absent'
  );
  const hasData = hasOrderData || hasAttendanceData;

  return {
    storeId,
    warehouseId: normWh,
    auditDate: dateStr,
    formattedDate,
    hasData,
    hasOrderData,
    hasAttendanceData,
    totalOrdersCount,
    totalRosterCount: riders.length,
    plannedPresentCount,
    plannedWorkedCount,
    actualWorkedCount,
    turnUpRatePct,
    noShowCount,
    lateArrivalCount,
    avgLateArrivalHours,
    earlyDepartureCount,
    totalMissedSlotHours: totalMissedSlotHoursSum,
    unplannedTurnUpCount,
    compliantCount,
    hourlySlots,
    riders,
  };
}

/**
 * Persists a computed historical Plan vs Actual Audit summary to Supabase `plan_vs_actual_audit_snapshots`
 * (and localStorage) so audits remain reviewable after 30-day order retention pruning.
 */
export async function savePlanVsActualAuditSnapshot(
  summary: PlanVsActualAuditSummary
): Promise<void> {
  if (!summary.hasOrderData || !summary.storeId || summary.storeId.startsWith('test-')) {
    return;
  }

  const nowIso = new Date().toISOString();

  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(
        getAuditSnapshotStorageKey(summary.storeId, summary.auditDate),
        JSON.stringify({
          ...summary,
          snapshotCapturedAt: nowIso,
          snapshotVersion: CURRENT_AUDIT_SNAPSHOT_VERSION,
        })
      );
    }
  } catch {
    // Ignore storage quota errors
  }

  try {
    const { error } = await withTimeout(
      supabase.from('plan_vs_actual_audit_snapshots').upsert(
        {
          store_id: summary.storeId,
          warehouse_id: summary.warehouseId,
          audit_date: summary.auditDate,
          total_orders_count: summary.totalOrdersCount,
          total_roster_count: summary.totalRosterCount,
          planned_present_count: summary.plannedPresentCount,
          planned_worked_count: summary.plannedWorkedCount ?? Math.max(0, summary.plannedPresentCount - summary.noShowCount),
          actual_worked_count: summary.actualWorkedCount,
          turn_up_rate_pct: summary.turnUpRatePct,
          no_show_count: summary.noShowCount,
          late_arrival_count: summary.lateArrivalCount,
          avg_late_arrival_hours: summary.avgLateArrivalHours,
          early_departure_count: summary.earlyDepartureCount,
          total_missed_slot_hours: summary.totalMissedSlotHours,
          unplanned_turn_up_count: summary.unplannedTurnUpCount,
          compliant_count: summary.compliantCount,
          has_order_data: summary.hasOrderData,
          has_attendance_data: summary.hasAttendanceData,
          hourly_slots: summary.hourlySlots,
          riders: summary.riders,
          snapshot_version: CURRENT_AUDIT_SNAPSHOT_VERSION,
          captured_at: nowIso,
          updated_at: nowIso,
        },
        { onConflict: 'store_id,audit_date' }
      ),
      8000,
      { error: null }
    );
    if (error) {
      console.warn(`Supabase plan_vs_actual_audit_snapshots upsert warning:`, error.message);
    }
  } catch (err) {
    console.warn(`Supabase plan_vs_actual_audit_snapshots save note:`, err);
  }
}

/**
 * Loads a previously persisted Plan vs Actual Audit snapshot from Supabase (or localStorage cache).
 */
export async function fetchPlanVsActualAuditSnapshot(
  storeId: string,
  dateStr: string,
  timeZone: string = 'Asia/Kolkata'
): Promise<PlanVsActualAuditSummary | null> {
  if (!storeId || storeId.startsWith('test-')) {
    return null;
  }

  const retentionCutoff = getAuditRemarkRetentionCutoffDate(timeZone);
  const isWithinRawOrderWindow = dateStr >= retentionCutoff;

  try {
    const { data, error } = await withTimeout(
      supabase
        .from('plan_vs_actual_audit_snapshots')
        .select(
          'store_id, warehouse_id, audit_date, has_order_data, has_attendance_data, total_orders_count, total_roster_count, planned_present_count, planned_worked_count, actual_worked_count, turn_up_rate_pct, no_show_count, late_arrival_count, avg_late_arrival_hours, early_departure_count, total_missed_slot_hours, unplanned_turn_up_count, compliant_count, hourly_slots, riders, snapshot_version, captured_at, updated_at'
        )
        .eq('store_id', storeId)
        .eq('audit_date', dateStr)
        .maybeSingle(),
      8000,
      { data: null, error: null }
    );

    if (!error && data && data.has_order_data) {
      const snapVer = Number(data.snapshot_version ?? 1);
      if (isWithinRawOrderWindow && snapVer < CURRENT_AUDIT_SNAPSHOT_VERSION) {
        // Ignore v1 snapshots within the 30-day order window so they recompute with full RPC pagination
      } else {
        const dObj = new Date(`${dateStr}T00:00:00`);
        const formattedDate = dObj.toLocaleDateString('en-GB', {
          weekday: 'short',
          day: '2-digit',
          month: 'short',
          year: 'numeric',
        });
        const plannedPresent = Number(data.planned_present_count ?? 0);
        const noShows = Number(data.no_show_count ?? 0);
        const snapshot: PlanVsActualAuditSummary = {
          storeId: data.store_id,
          warehouseId: data.warehouse_id,
          auditDate: String(data.audit_date).slice(0, 10),
          formattedDate,
          hasData: Boolean(data.has_order_data || data.has_attendance_data),
          hasOrderData: Boolean(data.has_order_data),
          hasAttendanceData: Boolean(data.has_attendance_data),
          totalOrdersCount: Number(data.total_orders_count ?? 0),
          totalRosterCount: Number(data.total_roster_count ?? 0),
          plannedPresentCount: plannedPresent,
          plannedWorkedCount: Number(data.planned_worked_count ?? Math.max(0, plannedPresent - noShows)),
          actualWorkedCount: Number(data.actual_worked_count ?? 0),
          turnUpRatePct: Number(data.turn_up_rate_pct ?? 0),
          noShowCount: noShows,
          lateArrivalCount: Number(data.late_arrival_count ?? 0),
          avgLateArrivalHours: Number(data.avg_late_arrival_hours ?? 0),
          earlyDepartureCount: Number(data.early_departure_count ?? 0),
          totalMissedSlotHours: Number(data.total_missed_slot_hours ?? 0),
          unplannedTurnUpCount: Number(data.unplanned_turn_up_count ?? 0),
          compliantCount: Number(data.compliant_count ?? 0),
          hourlySlots: Array.isArray(data.hourly_slots) ? (data.hourly_slots as HourlySlotReconciliation[]) : [],
          riders: Array.isArray(data.riders) ? (data.riders as RiderSlotAdherence[]) : [],
          isFromSnapshot: true,
          snapshotCapturedAt: data.captured_at || data.updated_at,
          snapshotVersion: snapVer,
        };
        return snapshot;
      }
    }
  } catch (err) {
    console.warn(`fetchPlanVsActualAuditSnapshot fallback for ${dateStr}:`, err);
  }

  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(getAuditSnapshotStorageKey(storeId, dateStr));
      if (raw) {
        const parsed = JSON.parse(raw) as PlanVsActualAuditSummary;
        const localVer = Number(parsed?.snapshotVersion ?? 1);
        if (parsed && parsed.hasOrderData && (!isWithinRawOrderWindow || localVer >= CURRENT_AUDIT_SNAPSHOT_VERSION)) {
          return { ...parsed, isFromSnapshot: true };
        }
      }
    }
  } catch {
    // Ignore parse errors
  }

  return null;
}

/**
 * Core Reconciliation Engine:
 * Evaluates marked attendance & shifts vs actual order records for a single date.
 * Automatically persists snapshots for completed historical dates and falls back to
 * archived snapshots when raw orders older than 30 days have been pruned.
 */
export async function fetchPlanVsActualAudit(params: {
  storeId: string;
  warehouseId: string;
  dateStr: string;
  timeZone?: string;
}): Promise<{
  data: PlanVsActualAuditSummary | null;
  error?: string;
}> {
  const { storeId, warehouseId, dateStr, timeZone = 'Asia/Kolkata' } = params;
  const normWh = (warehouseId || 'TMK7').toUpperCase().trim();

  // Short-circuit in test environments or dummy store IDs
  if (storeId && storeId.startsWith('test-')) {
    const dObj = new Date(`${dateStr}T00:00:00`);
    const formattedDate = dObj.toLocaleDateString('en-GB', {
      weekday: 'short',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
    return {
      data: {
        storeId,
        warehouseId: normWh,
        auditDate: dateStr,
        formattedDate,
        hasData: false,
        hasOrderData: false,
        hasAttendanceData: false,
        totalOrdersCount: 0,
        totalRosterCount: 0,
        plannedPresentCount: 0,
        plannedWorkedCount: 0,
        actualWorkedCount: 0,
        turnUpRatePct: 0,
        noShowCount: 0,
        lateArrivalCount: 0,
        avgLateArrivalHours: 0,
        earlyDepartureCount: 0,
        totalMissedSlotHours: 0,
        unplannedTurnUpCount: 0,
        compliantCount: 0,
        hourlySlots: [],
        riders: [],
      },
    };
  }

  try {
    const todayStr = getStoreTodayIsoDate(timeZone);

    // 1. Snapshot-first for completed past dates (< today): returns 1 compact row instead of
    //    re-fetching attendance, shifts, active riders, and raw order pages every time.
    if (dateStr < todayStr) {
      const archived = await fetchPlanVsActualAuditSnapshot(storeId, dateStr, timeZone);
      if (archived) {
        return { data: archived };
      }
    }

    // 2. Fetch attendance records (frozen for historical dates) and rider shifts for the store
    const [attendanceSummary, shiftsMap] = await Promise.all([
      fetchStoreRiderAttendance({
        storeId,
        warehouseId: normWh,
        attendanceDate: dateStr,
        timeZone,
      }),
      getRiderShiftsForStore(storeId).catch(() => new Map<string, RiderShiftConfig>()),
    ]);

    // 3. Server-side aggregated rider/slot counts RPC (~8 KB vs ~400 KB raw order pagination)
    //    Must paginate with .range() because PostgREST caps unpaginated RPC responses at 1,000 rows,
    //    which would otherwise drop late-alphabet riders (e.g. T–Z) when active riders * slots > 1,000.
    const orderRows: Array<{
      rider_name: string | null;
      slot_hour: number;
      order_id?: string;
      order_count?: number;
    }> = [];

    let usedAuditRpc = false;
    try {
      const RPC_PAGE_SIZE = 1000;
      let rpcFrom = 0;
      let rpcHasMore = true;

      while (rpcHasMore) {
        const { data: rpcSlotRows, error: rpcErr } = await withTimeout(
          supabase
            .rpc('get_plan_vs_actual_rider_slots', {
              p_store_id: storeId,
              p_order_date: dateStr,
            })
            .range(rpcFrom, rpcFrom + RPC_PAGE_SIZE - 1),
          12000,
          { data: null, error: { code: 'TIMEOUT', message: 'timeout' } }
        );

        if (rpcErr) {
          const code = String((rpcErr as { code?: string }).code ?? '').toUpperCase();
          const msg = String((rpcErr as { message?: string }).message ?? '');
          const isMissingRpc =
            code === 'PGRST202' ||
            code === '42883' ||
            /could not find the function|function .* does not exist/i.test(msg);
          if (!isMissingRpc && code !== 'TIMEOUT') {
            return {
              data: null,
              error: `Failed to load orders for ${dateStr}: ${msg}`,
            };
          }
          usedAuditRpc = false;
          orderRows.length = 0;
          break;
        }

        if (Array.isArray(rpcSlotRows)) {
          usedAuditRpc = true;
          for (const row of rpcSlotRows as Array<{
            rider_name?: string | null;
            slot_hour?: number;
            order_count?: number | string;
          }>) {
            orderRows.push({
              rider_name: row.rider_name ?? null,
              slot_hour: Number(row.slot_hour ?? 0),
              order_count: Number(row.order_count ?? 0),
            });
          }

          if (rpcSlotRows.length < RPC_PAGE_SIZE) {
            rpcHasMore = false;
          } else {
            rpcFrom += RPC_PAGE_SIZE;
          }
        } else {
          usedAuditRpc = false;
          orderRows.length = 0;
          break;
        }
      }
    } catch {
      usedAuditRpc = false;
      orderRows.length = 0;
    }

    // Fallback ONLY if get_plan_vs_actual_rider_slots RPC is not yet deployed
    if (!usedAuditRpc) {
      const PAGE_SIZE = 1000;
      let from = 0;
      let hasMore = true;

      while (hasMore) {
        const { data: pageRows, error: ordersError } = await withTimeout(
          supabase
            .from('orders')
            .select('rider_name, slot_hour, order_id')
            .eq('store_id', storeId)
            .eq('order_date', dateStr)
            .range(from, from + PAGE_SIZE - 1),
          12000,
          { data: null, error: null }
        );

        if (ordersError) {
          return {
            data: null,
            error: `Failed to load orders for ${dateStr}: ${ordersError.message}`,
          };
        }

        if (pageRows && pageRows.length > 0) {
          orderRows.push(...pageRows);
          if (pageRows.length < PAGE_SIZE) {
            hasMore = false;
          } else {
            from += PAGE_SIZE;
          }
        } else {
          hasMore = false;
        }
      }
    }

    // 4. If raw orders are unavailable (e.g., >30 days old & pruned), fall back to archived snapshot
    if (orderRows.length === 0) {
      const archived = await fetchPlanVsActualAuditSnapshot(storeId, dateStr);
      if (archived) {
        return { data: archived };
      }
    }

    // 5. Compute live audit reconciliation
    const summary = computePlanVsActualAudit({
      storeId,
      warehouseId: normWh,
      dateStr,
      attendanceRecords: attendanceSummary.records,
      shiftsMap,
      orderRows,
    });

    // 6. Persist snapshot for completed historical dates so future loads hit snapshot-first (0 raw order egress)
    if (summary.hasOrderData && dateStr < todayStr) {
      void savePlanVsActualAuditSnapshot(summary);
    }

    return { data: summary };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      data: null,
      error: `Failed to generate Plan vs Actual Audit for ${dateStr}: ${msg}`,
    };
  }
}

/**
 * Returns the inclusive 30-day retention cutoff date ("YYYY-MM-DD") for audit remarks.
 */
export function getAuditRemarkRetentionCutoffDate(
  timeZone: string = 'Asia/Kolkata',
  todayOverride?: string
): string {
  const baseDate = todayOverride && /^\d{4}-\d{2}-\d{2}$/.test(todayOverride)
    ? todayOverride
    : getStoreTodayIsoDate(timeZone);
  const [y, m, d] = baseDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  dt.setUTCDate(dt.getUTCDate() - AUDIT_REMARK_RETENTION_DAYS);
  const yyyy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function getAuditRemarkKey(category: AuditRemarkCategory, normalizedName: string): string {
  return `${category}::${normalizeRiderName(normalizedName) || normalizedName.trim().toLowerCase()}`;
}

function getAuditRemarksStorageKey(storeId: string): string {
  return `${LOCAL_STORAGE_AUDIT_REMARKS_PREFIX}${storeId}`;
}

function pruneAndReadLocalAuditRemarks(
  storeId: string,
  cutoffDate: string
): PlanVsActualAuditRemark[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(getAuditRemarksStorageKey(storeId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const kept = (parsed as PlanVsActualAuditRemark[]).filter(
      (r) => r && r.auditDate && r.auditDate >= cutoffDate
    );
    if (kept.length !== parsed.length) {
      window.localStorage.setItem(getAuditRemarksStorageKey(storeId), JSON.stringify(kept));
    }
    return kept;
  } catch {
    return [];
  }
}

/**
 * Loads logged audit remarks for a store and date, pruning entries older than 30 days.
 */
export async function fetchPlanVsActualAuditRemarks(params: {
  storeId: string;
  auditDate: string;
  timeZone?: string;
}): Promise<Map<string, PlanVsActualAuditRemark>> {
  const { storeId, auditDate, timeZone = 'Asia/Kolkata' } = params;
  const result = new Map<string, PlanVsActualAuditRemark>();
  if (!storeId || !auditDate) return result;

  const cutoffDate = getAuditRemarkRetentionCutoffDate(timeZone);
  const localAll = pruneAndReadLocalAuditRemarks(storeId, cutoffDate);
  for (const r of localAll) {
    if (r.auditDate === auditDate) {
      result.set(getAuditRemarkKey(r.category, r.normalizedName), r);
    }
  }

  const isTestStore = storeId.startsWith('test-');
  if (isTestStore || auditDate < cutoffDate) {
    return result;
  }

  try {
    // Best-effort prune of expired (>30 days) rows in Supabase
    void supabase
      .from('plan_vs_actual_audit_remarks')
      .delete()
      .eq('store_id', storeId)
      .lt('audit_date', cutoffDate);

    const { data, error } = await withTimeout(
      supabase
        .from('plan_vs_actual_audit_remarks')
        .select(
          'id, store_id, warehouse_id, audit_date, normalized_name, rider_name, category, remark_reason, updated_by, updated_at'
        )
        .eq('store_id', storeId)
        .eq('audit_date', auditDate),
      10000,
      { data: null, error: null }
    );

    if (!error && Array.isArray(data)) {
      const remoteForDate: PlanVsActualAuditRemark[] = [];
      for (const row of data) {
        const cat = String(row.category || '') as AuditRemarkCategory;
        if (cat !== 'NO_SHOW' && cat !== 'LATE_ARRIVAL' && cat !== 'UNPLANNED_TURNUP') {
          continue;
        }
        const item: PlanVsActualAuditRemark = {
          id: row.id ? String(row.id) : undefined,
          storeId: String(row.store_id || storeId),
          warehouseId: String(row.warehouse_id || ''),
          auditDate: String(row.audit_date || auditDate),
          normalizedName: normalizeRiderName(row.normalized_name || row.rider_name),
          riderName: String(row.rider_name || ''),
          category: cat,
          remarkReason: String(row.remark_reason || ''),
          updatedBy: row.updated_by ? String(row.updated_by) : null,
          updatedAt: row.updated_at ? String(row.updated_at) : undefined,
        };
        if (item.remarkReason) {
          remoteForDate.push(item);
          result.set(getAuditRemarkKey(item.category, item.normalizedName), item);
        }
      }

      // Refresh local cache for this date with authoritative Supabase rows
      if (typeof window !== 'undefined' && window.localStorage) {
        const otherDates = localAll.filter((r) => r.auditDate !== auditDate);
        window.localStorage.setItem(
          getAuditRemarksStorageKey(storeId),
          JSON.stringify([...otherDates, ...remoteForDate])
        );
      }
    }
  } catch (err) {
    console.warn('Supabase fetchPlanVsActualAuditRemarks note (using local cache):', err);
  }

  return result;
}

/**
 * Saves or clears rider audit remarks for a specific store, date, and category.
 * Enforces the 30-day retention window on both localStorage and Supabase.
 */
export async function savePlanVsActualAuditRemarksBatch(params: {
  storeId: string;
  warehouseId: string;
  auditDate: string;
  category: AuditRemarkCategory;
  entries: Array<{
    riderName: string;
    normalizedName: string;
    remarkReason: string;
  }>;
  updatedBy?: string;
  timeZone?: string;
}): Promise<{ ok: boolean; error?: string; savedCount: number }> {
  const {
    storeId,
    warehouseId,
    auditDate,
    category,
    entries,
    updatedBy = 'Admin',
    timeZone = 'Asia/Kolkata',
  } = params;

  const cutoffDate = getAuditRemarkRetentionCutoffDate(timeZone);
  if (auditDate < cutoffDate) {
    return {
      ok: false,
      savedCount: 0,
      error: `Audit remarks are stored only for the last ${AUDIT_REMARK_RETENTION_DAYS} days (since ${cutoffDate}).`,
    };
  }

  const nowIso = new Date().toISOString();
  const toUpsert: PlanVsActualAuditRemark[] = [];
  const toDeleteNorms: string[] = [];

  for (const entry of entries) {
    const norm = normalizeRiderName(entry.normalizedName || entry.riderName);
    if (!norm) continue;
    const reason = (entry.remarkReason || '').trim();
    if (reason) {
      toUpsert.push({
        storeId,
        warehouseId: warehouseId.toUpperCase(),
        auditDate,
        normalizedName: norm,
        riderName: entry.riderName.trim() || norm,
        category,
        remarkReason: reason,
        updatedBy,
        updatedAt: nowIso,
      });
    } else {
      toDeleteNorms.push(norm);
    }
  }

  // 1. Update localStorage immediately with 30-day pruning
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const existing = pruneAndReadLocalAuditRemarks(storeId, cutoffDate);
      const entryNorms = new Set([
        ...toUpsert.map((u) => u.normalizedName),
        ...toDeleteNorms,
      ]);
      const kept = existing.filter(
        (r) =>
          !(
            r.auditDate === auditDate &&
            r.category === category &&
            entryNorms.has(r.normalizedName)
          )
      );
      window.localStorage.setItem(
        getAuditRemarksStorageKey(storeId),
        JSON.stringify([...kept, ...toUpsert])
      );
    }
  } catch (err) {
    console.warn('Could not save audit remarks to localStorage:', err);
  }

  // 2. Persist to Supabase unless offline/test
  if (!storeId.startsWith('test-')) {
    try {
      await supabase
        .from('plan_vs_actual_audit_remarks')
        .delete()
        .eq('store_id', storeId)
        .lt('audit_date', cutoffDate);

      if (toDeleteNorms.length > 0) {
        await supabase
          .from('plan_vs_actual_audit_remarks')
          .delete()
          .eq('store_id', storeId)
          .eq('audit_date', auditDate)
          .eq('category', category)
          .in('normalized_name', toDeleteNorms);
      }

      if (toUpsert.length > 0) {
        const payload = toUpsert.map((u) => ({
          store_id: u.storeId,
          warehouse_id: u.warehouseId,
          audit_date: u.auditDate,
          normalized_name: u.normalizedName,
          rider_name: u.riderName,
          category: u.category,
          remark_reason: u.remarkReason,
          updated_by: u.updatedBy || 'Admin',
          updated_at: nowIso,
        }));

        const { error: upsertErr } = await supabase
          .from('plan_vs_actual_audit_remarks')
          .upsert(payload, {
            onConflict: 'store_id,audit_date,normalized_name,category',
          });

        if (upsertErr) {
          return {
            ok: false,
            savedCount: 0,
            error: `Could not save remarks to Supabase: ${upsertErr.message}`,
          };
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, savedCount: 0, error: msg };
    }
  }

  return { ok: true, savedCount: toUpsert.length };
}

/**
 * Exports the Plan vs Actual Audit to an Excel (.xlsx) workbook.
 */
export function exportPlanVsActualAuditToExcel(
  summary: PlanVsActualAuditSummary,
  storeName: string,
  remarksMap?: Map<string, PlanVsActualAuditRemark>
): void {
  const wb = XLSX.utils.book_new();

  // Sheet 1: Rider Shift Adherence Audit
  const riderHeaders = [
    'Rider Name',
    'Phone',
    'Onboarded By',
    'Shift Type',
    'Shift Timings',
    'Scheduled Start',
    'Scheduled End',
    'Marked Status',
    'First Order Slot',
    'Last Order Slot',
    'Clocked Hours',
    'Total Orders',
    'Late Arrival (Hours)',
    'Early Departure (Hours)',
    'Missed Slots',
    'Adherence Verdict',
    'Audit Remark',
  ];

  const riderRows: Array<Array<string | number>> = [riderHeaders];
  for (const r of summary.riders) {
    const remarkCat: AuditRemarkCategory | null =
      r.adherenceCategory === 'NO_SHOW' ||
      r.adherenceCategory === 'LATE_ARRIVAL' ||
      r.adherenceCategory === 'UNPLANNED_TURNUP'
        ? r.adherenceCategory
        : null;
    const remarkReason =
      remarkCat && remarksMap
        ? remarksMap.get(getAuditRemarkKey(remarkCat, r.normalizedName))?.remarkReason || ''
        : '';

    riderRows.push([
      r.riderName,
      r.phone || '',
      r.onboardedBy || '',
      r.shiftType,
      r.shiftTimingsLabel || `${formatAuditSlotLabel(r.scheduledStartHour)} – ${formatAuditSlotLabel(r.scheduledEndHour)}`,
      r.scheduledSlots.length > 0 ? formatAuditSlotLabel(r.scheduledStartHour) : '—',
      r.scheduledSlots.length > 0 ? formatAuditSlotLabel(r.scheduledEndHour) : '—',
      r.attendanceStatus.toUpperCase(),
      r.firstOrderHour !== null ? formatAuditSlotLabel(r.firstOrderHour) : '—',
      r.lastOrderHour !== null ? formatAuditSlotLabel(r.lastOrderHour) : '—',
      r.totalHoursClocked,
      r.totalOrders,
      r.lateArrivalHours > 0 ? r.lateArrivalHours : 0,
      r.earlyDepartureHours > 0 ? r.earlyDepartureHours : 0,
      r.allMissedSlots.length > 0 ? r.allMissedSlots.map(formatAuditSlotLabel).join(', ') : 'None',
      r.adherenceBadgeText.replace(/[🔴🟡🟠🟢🟣⚫⚪]/gu, '').trim(),
      remarkReason,
    ]);
  }

  const wsRiders = XLSX.utils.aoa_to_sheet(riderRows);
  XLSX.utils.book_append_sheet(wb, wsRiders, 'Rider Adherence Audit');

  // Sheet 2: Hourly Slot Reconciliation
  const slotHeaders = [
    'Slot Hour',
    'Slot Label',
    'Planned Turn-Up',
    'Actual Turn-Up',
    'Variance',
    'Status',
    'Missing Riders Count',
    'Missing Riders Names',
    'Unplanned Riders Count',
    'Unplanned Riders Names',
  ];

  const slotRows: Array<Array<string | number>> = [slotHeaders];
  for (const s of summary.hourlySlots) {
    slotRows.push([
      s.hour,
      s.slotLabel,
      s.plannedTurnUp,
      s.actualTurnUp,
      s.variance,
      s.status.toUpperCase(),
      s.missingRiders.length,
      s.missingRiders.join('; '),
      s.unplannedRiders.length,
      s.unplannedRiders.join('; '),
    ]);
  }

  const wsSlots = XLSX.utils.aoa_to_sheet(slotRows);
  XLSX.utils.book_append_sheet(wb, wsSlots, 'Hourly Slot Reconciliation');

  const safeName = (storeName || summary.warehouseId).replace(/[^a-zA-Z0-9_-]/g, '_');
  const filename = `Plan_vs_Actual_Audit_${safeName}_${summary.auditDate}.xlsx`;
  XLSX.writeFile(wb, filename);
}

export interface AuditCategoryReasonPivotRow {
  reason: string;
  count: number;
  pct: number;
  isPending: boolean;
}

export interface AuditCategoryTrendDay {
  dateStr: string;
  formattedDate: string;
  count: number | null;
  hasData: boolean;
}

export interface AuditCategoryReportRiderRow {
  riderName: string;
  shiftLabel: string;
  detailLabel: string;
  reason: string;
  isPending: boolean;
}

export interface AuditCategoryReportSummary {
  category: AuditRemarkCategory;
  auditDate: string;
  totalRiders: number;
  loggedCount: number;
  byReason: AuditCategoryReasonPivotRow[];
  riderRows: AuditCategoryReportRiderRow[];
  prior3Days: AuditCategoryTrendDay[];
  prior3DayAvg: number | null;
  deltaVs3DayAvg: number | null;
  improvementPctVs3DayAvg: number | null;
  trendDirection: 'improved' | 'worsened' | 'unchanged' | 'no_data';
}

function getCategoryCountFromSummary(
  category: AuditRemarkCategory,
  summary: PlanVsActualAuditSummary | null | undefined
): number | null {
  if (!summary || !summary.hasOrderData) return null;
  if (category === 'NO_SHOW') return summary.noShowCount;
  if (category === 'LATE_ARRIVAL') return summary.lateArrivalCount;
  return summary.unplannedTurnUpCount;
}

function shiftIsoDateStr(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  const yyyy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function formatShortAuditDate(dateStr: string): string {
  const dt = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(dt.getTime())) return dateStr;
  return dt.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
  });
}

/**
 * Fetches Plan vs Actual Audit summaries for the 3 calendar days preceding `auditDate`
 * using snapshot-first loading so the 3-day rider trend adds minimal egress.
 */
export async function fetchAuditCategoryPrior3Days(params: {
  storeId: string;
  warehouseId: string;
  auditDate: string;
  timeZone?: string;
}): Promise<Array<{ dateStr: string; summary: PlanVsActualAuditSummary | null }>> {
  const { storeId, warehouseId, auditDate, timeZone = 'Asia/Kolkata' } = params;
  const targetDates = [-3, -2, -1].map((offset) => shiftIsoDateStr(auditDate, offset));

  const results = await Promise.all(
    targetDates.map(async (dStr) => {
      try {
        const res = await fetchPlanVsActualAudit({
          storeId,
          warehouseId,
          dateStr: dStr,
          timeZone,
        });
        return { dateStr: dStr, summary: res.data ?? null };
      } catch {
        return { dateStr: dStr, summary: null };
      }
    })
  );

  return results;
}

/**
 * Builds the Reason vs Count pivot, rider breakdown, and 3-day improvement trend
 * for No-Shows (False Present), Late Arrivals (Missed Slots), or Unplanned Turn-Up.
 */
export function buildAuditCategoryReportSummary(params: {
  category: AuditRemarkCategory;
  summary: PlanVsActualAuditSummary;
  remarksMap: Map<string, PlanVsActualAuditRemark>;
  priorDays: Array<{ dateStr: string; summary: PlanVsActualAuditSummary | null }>;
}): AuditCategoryReportSummary {
  const { category, summary, remarksMap, priorDays } = params;
  const categoryRiders = summary.riders.filter((r) => r.adherenceCategory === category);
  const totalRiders = categoryRiders.length;

  const reasonCounts = new Map<string, number>();
  let loggedCount = 0;

  const riderRows: AuditCategoryReportRiderRow[] = categoryRiders.map((r) => {
    const saved = remarksMap.get(getAuditRemarkKey(category, r.normalizedName));
    const reason = (saved?.remarkReason || '').trim();
    const isPending = !reason;
    const displayReason = isPending ? 'Pending Remark' : reason;

    if (!isPending) {
      loggedCount += 1;
    }
    reasonCounts.set(displayReason, (reasonCounts.get(displayReason) || 0) + 1);

    const shiftLabel =
      r.shiftType === 'UNASSIGNED' ? 'Unassigned' : r.shiftType.replace(' Shift', '');
    let detailLabel = `${r.totalOrders} ord`;
    if (category === 'NO_SHOW') {
      detailLabel = `${r.allMissedSlots.length} missed slots`;
    } else if (category === 'LATE_ARRIVAL') {
      detailLabel =
        r.lateArrivalHours > 0
          ? `${r.lateArrivalHours}h late (${r.totalOrders} ord)`
          : `${r.allMissedSlots.length} missed slots`;
    } else if (r.firstOrderHour !== null && r.lastOrderHour !== null) {
      detailLabel = `${formatAuditSlotLabel(r.firstOrderHour)}–${formatAuditSlotLabel(r.lastOrderHour)} (${r.totalOrders} ord)`;
    }

    return {
      riderName: r.riderName,
      shiftLabel,
      detailLabel,
      reason: displayReason,
      isPending,
    };
  });

  const byReason: AuditCategoryReasonPivotRow[] = Array.from(reasonCounts.entries())
    .map(([reason, count]) => ({
      reason,
      count,
      pct: totalRiders > 0 ? Math.round((count / totalRiders) * 1000) / 10 : 0,
      isPending: reason === 'Pending Remark',
    }))
    .sort((a, b) => {
      if (a.isPending !== b.isPending) return a.isPending ? 1 : -1;
      if (b.count !== a.count) return b.count - a.count;
      return a.reason.localeCompare(b.reason);
    });

  const prior3Days: AuditCategoryTrendDay[] = priorDays.map((pd) => {
    const cnt = getCategoryCountFromSummary(category, pd.summary);
    return {
      dateStr: pd.dateStr,
      formattedDate: formatShortAuditDate(pd.dateStr),
      count: cnt,
      hasData: cnt !== null,
    };
  });

  const validPriorCounts = prior3Days
    .map((d) => d.count)
    .filter((c): c is number => c !== null);

  let prior3DayAvg: number | null = null;
  let deltaVs3DayAvg: number | null = null;
  let improvementPctVs3DayAvg: number | null = null;
  let trendDirection: 'improved' | 'worsened' | 'unchanged' | 'no_data' = 'no_data';

  if (validPriorCounts.length > 0) {
    const rawAvg = validPriorCounts.reduce((acc, v) => acc + v, 0) / validPriorCounts.length;
    prior3DayAvg = Math.round(rawAvg * 10) / 10;
    deltaVs3DayAvg = Math.round((totalRiders - rawAvg) * 10) / 10;

    if (rawAvg > 0) {
      improvementPctVs3DayAvg = Math.round(((rawAvg - totalRiders) / rawAvg) * 1000) / 10;
    } else {
      improvementPctVs3DayAvg = totalRiders === 0 ? 0 : -100;
    }

    if (Math.abs(deltaVs3DayAvg) < 0.05) {
      deltaVs3DayAvg = 0;
      trendDirection = 'unchanged';
    } else if (deltaVs3DayAvg < 0) {
      trendDirection = 'improved';
    } else {
      trendDirection = 'worsened';
    }
  }

  return {
    category,
    auditDate: summary.auditDate,
    totalRiders,
    loggedCount,
    byReason,
    riderRows,
    prior3Days,
    prior3DayAvg,
    deltaVs3DayAvg,
    improvementPctVs3DayAvg,
    trendDirection,
  };
}
