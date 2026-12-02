import { describe, expect, it } from 'vitest';
import { getTodayDateString } from '../../src/services/analyticsService';
import {
  DSR_RCA_OPTIONS,
  OTP_BREACH_RCA_OPTIONS,
  buildBtoRcaSummary,
  calculateDaySnopBreachMetrics,
  computeLmDistanceKm,
  getCurrentHourInTimeZone,
  buildOtpBreachRcaPivots,
  buildSummaryFromRawOrders,
  buildSummaryFromRpcRows,
  formatDateToHeader,
  formatSlotHourLabel,
  getDayOfWeekName,
  getDphImpactedSlots,
  invalidateS2POtpCache,
  isMissingRpcError,
  normalizeTrackingUrl,
} from '../../src/services/s2pOtpService';
import {
  MAX_VOICE_NOTE_SECONDS,
  buildVoiceNoteStoragePath,
  matchSpokenTextToRca,
} from '../../src/services/voiceInputService';

describe('S2P, OTP & DPH Analytics Calculations & Formatting', () => {
  it('formats slot hours and dates accurately', () => {
    expect(formatSlotHourLabel(6)).toBe('06:00 – 07:00');
    expect(formatSlotHourLabel(18)).toBe('18:00 – 19:00');
    expect(formatSlotHourLabel(23)).toBe('23:00 – 00:00');

    expect(formatDateToHeader('2026-10-19')).toBe('19-Oct');
    expect(formatDateToHeader('2026-10-06')).toBe('06-Oct');

    expect(getDayOfWeekName('2026-10-19')).toBe('Mon');
    expect(getDayOfWeekName('2026-10-25')).toBe('Sun');
  });

  it('accurately computes DPH, S2P and OTP+3 matching the user reference pivots', () => {
    // Reference numbers from the user screenshot pivots (Image 1, 2, 3)
    const slotMetrics = [
      { slotHour: 0, orders: 1, riders: 1, s2pMinutesSum: 0.04, otpAch: 1, otpBr: 0 },
      { slotHour: 6, orders: 16, riders: 7, s2pMinutesSum: 12.0, otpAch: 16, otpBr: 0 },
      { slotHour: 7, orders: 33, riders: 12, s2pMinutesSum: 31.02, otpAch: 33, otpBr: 0 },
      { slotHour: 8, orders: 44, riders: 19, s2pMinutesSum: 29.04, otpAch: 44, otpBr: 0 },
      { slotHour: 9, orders: 53, riders: 24, s2pMinutesSum: 23.85, otpAch: 51, otpBr: 2 },
      { slotHour: 10, orders: 42, riders: 21, s2pMinutesSum: 8.82, otpAch: 42, otpBr: 0 },
      { slotHour: 17, orders: 51, riders: 20, s2pMinutesSum: 258.06, otpAch: 50, otpBr: 1 },
      { slotHour: 18, orders: 62, riders: 27, s2pMinutesSum: 319.3, otpAch: 44, otpBr: 18 },
      { slotHour: 19, orders: 60, riders: 27, s2pMinutesSum: 931.8, otpAch: 59, otpBr: 1 },
      { slotHour: 22, orders: 37, riders: 17, s2pMinutesSum: 31.82, otpAch: 35, otpBr: 2 },
      { slotHour: 23, orders: 27, riders: 12, s2pMinutesSum: 21.06, otpAch: 26, otpBr: 1 },
    ];

    for (const s of slotMetrics) {
      // 1. DPH = Orders / Actual Riders Turn-up
      const dph = Math.round((s.orders / s.riders) * 10) / 10;
      if (s.slotHour === 6) expect(dph).toBe(2.3);
      if (s.slotHour === 7) expect(dph).toBe(2.8);
      if (s.slotHour === 8) expect(dph).toBe(2.3);
      if (s.slotHour === 9) expect(dph).toBe(2.2);
      if (s.slotHour === 10) expect(dph).toBe(2.0);
      if (s.slotHour === 18) expect(dph).toBe(2.3);
      if (s.slotHour === 19) expect(dph).toBe(2.2);

      // 2. S2P = sum(s2p) / orders
      const avgS2p = Math.round((s.s2pMinutesSum / s.orders) * 100) / 100;
      if (s.slotHour === 6) expect(avgS2p).toBe(0.75);
      if (s.slotHour === 7) expect(avgS2p).toBe(0.94);
      if (s.slotHour === 8) expect(avgS2p).toBe(0.66);
      if (s.slotHour === 9) expect(avgS2p).toBe(0.45);
      if (s.slotHour === 10) expect(avgS2p).toBe(0.21);
      if (s.slotHour === 17) expect(avgS2p).toBe(5.06);
      if (s.slotHour === 18) expect(avgS2p).toBe(5.15);
      if (s.slotHour === 19) expect(avgS2p).toBe(15.53);

      // 3. OTP+3 = % of Row (Achieved / (Achieved + Breached))
      const totalOtp = s.otpAch + s.otpBr;
      const otpAchPct = Math.round((s.otpAch / totalOtp) * 10000) / 100;
      const otpBrPct = Math.round((s.otpBr / totalOtp) * 10000) / 100;

      if (s.slotHour === 6) {
        expect(otpAchPct).toBe(100.0);
        expect(otpBrPct).toBe(0.0);
      }
      if (s.slotHour === 9) {
        expect(otpAchPct).toBe(96.23);
        expect(otpBrPct).toBe(3.77);
      }
      if (s.slotHour === 18) {
        expect(otpAchPct).toBe(70.97);
        expect(otpBrPct).toBe(29.03);
      }
      if (s.slotHour === 19) {
        expect(otpAchPct).toBe(98.33);
        expect(otpBrPct).toBe(1.67);
      }
    }
  });

  it('buildSummaryFromRpcRows builds complete performance structure from server aggregated RPC rows', () => {
    const mockRpcRows = [
      {
        order_date: '2026-10-19',
        slot_hour: 7,
        orders_count: 33,
        riders_count: 12,
        s2p_sum: 31.02,
        s2p_count: 33,
        otp_achieved_count: 33,
        otp_breached_count: 0,
        day_distinct_riders: 12,
        period_distinct_riders: 15,
      },
      {
        order_date: '2026-10-19',
        slot_hour: 18,
        orders_count: 62,
        riders_count: 27,
        s2p_sum: 319.3,
        s2p_count: 62,
        otp_achieved_count: 44,
        otp_breached_count: 18,
        day_distinct_riders: 12,
        period_distinct_riders: 15,
      },
    ];

    const result = buildSummaryFromRpcRows(mockRpcRows, {
      storeId: '00000000-0000-0000-0000-000000000001',
      startDate: '2026-10-19',
      endDate: '2026-10-19',
    });

    expect(result.days).toHaveLength(1);
    expect(result.overallTotalOrders).toBe(95);
    expect(result.overallDistinctRiders).toBe(15);
    expect(result.days[0].slots).toHaveLength(2);

    const slot7 = result.days[0].slots[0];
    expect(slot7.ordersCount).toBe(33);
    expect(slot7.ridersCount).toBe(12);
    expect(slot7.dph).toBe(2.8);
    expect(slot7.avgS2p).toBe(0.94);
    expect(slot7.otpAchievedPct).toBe(100.0);

    const slot18 = result.days[0].slots[1];
    expect(slot18.ordersCount).toBe(62);
    expect(slot18.ridersCount).toBe(27);
    expect(slot18.dph).toBe(2.3);
    expect(slot18.avgS2p).toBe(5.15);
    expect(slot18.otpAchievedPct).toBe(70.97);
  });

  it('buildSummaryFromRawOrders produces identical aggregated metrics for fallback client path', () => {
    const rawOrders = [
      {
        rider_number: 'R1',
        slot_hour: 7,
        order_date: '2026-10-19',
        s2p_minutes: 1.0,
        otp_plus_3_performance: 'OTP Achieved',
      },
      {
        rider_number: 'R2',
        slot_hour: 7,
        order_date: '2026-10-19',
        s2p_minutes: 2.0,
        otp_plus_3_performance: 'OTP Achieved',
      },
      {
        rider_number: 'R1',
        slot_hour: 18,
        order_date: '2026-10-19',
        s2p_minutes: 5.0,
        otp_plus_3_performance: 'OTP Breached',
      },
    ];

    const result = buildSummaryFromRawOrders(rawOrders, {
      storeId: '00000000-0000-0000-0000-000000000001',
      startDate: '2026-10-19',
      endDate: '2026-10-19',
    });

    expect(result.overallTotalOrders).toBe(3);
    expect(result.overallDistinctRiders).toBe(2);
    expect(result.days[0].slots).toHaveLength(2);
    expect(result.days[0].slots[0].dph).toBe(1); // 2 orders / 2 riders
    expect(result.days[0].slots[0].avgS2p).toBe(1.5); // (1+2)/2
    expect(result.days[0].slots[0].otpAchievedPct).toBe(100.0);

    // Invalidate cache without error
    expect(() => invalidateS2POtpCache()).not.toThrow();
    expect(() => invalidateS2POtpCache('store-123')).not.toThrow();
  });

  it('getDphImpactedSlots detects slots where DPH went beyond 2.1 and returns empty array if none', () => {
    const slots = [
      {
        slotHour: 7,
        slotLabel: '07:00 – 08:00',
        ordersCount: 33,
        ridersCount: 12,
        dph: 2.8, // > 2.1 -> IMPACTED
        avgS2p: 0.94,
        otpAchievedCount: 33,
        otpBreachedCount: 0,
        otpApplicableCount: 33,
        otpAchievedPct: 100,
        otpBreachedPct: 0,
      },
      {
        slotHour: 8,
        slotLabel: '08:00 – 09:00',
        ordersCount: 44,
        ridersCount: 19,
        dph: 2.3, // > 2.1 -> IMPACTED
        avgS2p: 0.66,
        otpAchievedCount: 44,
        otpBreachedCount: 0,
        otpApplicableCount: 44,
        otpAchievedPct: 100,
        otpBreachedPct: 0,
      },
      {
        slotHour: 9,
        slotLabel: '09:00 – 10:00',
        ordersCount: 53,
        ridersCount: 24,
        dph: 2.2, // > 2.1 -> IMPACTED
        avgS2p: 0.45,
        otpAchievedCount: 51,
        otpBreachedCount: 2,
        otpApplicableCount: 53,
        otpAchievedPct: 96.23,
        otpBreachedPct: 3.77,
      },
      {
        slotHour: 10,
        slotLabel: '10:00 – 11:00',
        ordersCount: 42,
        ridersCount: 21,
        dph: 2.0, // <= 2.1 -> NOT impacted
        avgS2p: 0.21,
        otpAchievedCount: 42,
        otpBreachedCount: 0,
        otpApplicableCount: 42,
        otpAchievedPct: 100,
        otpBreachedPct: 0,
      },
      {
        slotHour: 18,
        slotLabel: '18:00 – 19:00',
        ordersCount: 62,
        ridersCount: 27,
        dph: 2.3, // > 2.1 -> IMPACTED
        avgS2p: 5.15,
        otpAchievedCount: 44,
        otpBreachedCount: 18,
        otpApplicableCount: 62,
        otpAchievedPct: 70.97,
        otpBreachedPct: 29.03,
      },
      {
        slotHour: 19,
        slotLabel: '19:00 – 20:00',
        ordersCount: 60,
        ridersCount: 27,
        dph: 2.2, // > 2.1 -> IMPACTED
        avgS2p: 15.53,
        otpAchievedCount: 59,
        otpBreachedCount: 1,
        otpApplicableCount: 60,
        otpAchievedPct: 98.33,
        otpBreachedPct: 1.67,
      },
    ];

    const impacted = getDphImpactedSlots(slots, 2.1);
    expect(impacted).toEqual([7, 8, 9, 18, 19]);

    // Test with only low-DPH slots (all <= 2.1)
    const lowDphSlots = [
      {
        slotHour: 11,
        slotLabel: '11:00 – 12:00',
        ordersCount: 20,
        ridersCount: 10,
        dph: 2.0,
        avgS2p: 0.5,
        otpAchievedCount: 20,
        otpBreachedCount: 0,
        otpApplicableCount: 20,
        otpAchievedPct: 100,
        otpBreachedPct: 0,
      },
      {
        slotHour: 12,
        slotLabel: '12:00 – 13:00',
        ordersCount: 21,
        ridersCount: 10,
        dph: 2.1,
        avgS2p: 0.5,
        otpAchievedCount: 21,
        otpBreachedCount: 0,
        otpApplicableCount: 21,
        otpAchievedPct: 100,
        otpBreachedPct: 0,
      },
    ];

    const noImpact = getDphImpactedSlots(lowDphSlots, 2.1);
    expect(noImpact).toEqual([]);
  });

  it('accurately computes DSR (Delivery Success Rate) for Completed orders vs Total Orders', () => {
    // 1. Test buildSummaryFromRpcRows with completed_orders_count
    const rpcRows = [
      {
        order_date: '2026-10-19',
        slot_hour: 7,
        orders_count: 100,
        riders_count: 20,
        s2p_sum: 50,
        s2p_count: 100,
        otp_achieved_count: 99,
        otp_breached_count: 1,
        completed_orders_count: 99, // 99/100 = 99.00%
      },
      {
        order_date: '2026-10-19',
        slot_hour: 8,
        orders_count: 100,
        riders_count: 20,
        s2p_sum: 50,
        s2p_count: 100,
        otp_achieved_count: 100,
        otp_breached_count: 0,
        completed_orders_count: 100, // 100/100 = 100.00%
      },
    ];

    const rpcSummary = buildSummaryFromRpcRows(rpcRows, {
      storeId: 'test-store',
      startDate: '2026-10-19',
      endDate: '2026-10-19',
    });

    expect(rpcSummary.overallTotalOrders).toBe(200);
    expect(rpcSummary.overallCompletedOrders).toBe(199);
    // (199 / 200) * 100 = 99.5% (> 99 target)
    expect(rpcSummary.overallDsrPct).toBe(99.5);
    expect(rpcSummary.days[0].slots[0].dsrPct).toBe(99.0);
    expect(rpcSummary.days[0].slots[1].dsrPct).toBe(100.0);

    // 2. Test buildSummaryFromRawOrders with past-day order statuses (CANCELLED excluded from past DSR)
    const rawOrders = [
      {
        rider_number: 'R1',
        slot_hour: 9,
        order_date: '2026-10-20',
        s2p_minutes: 0.5,
        otp_plus_3_performance: 'OTP Achieved',
        status: 'Completed',
      },
      {
        rider_number: 'R2',
        slot_hour: 9,
        order_date: '2026-10-20',
        s2p_minutes: 0.4,
        otp_plus_3_performance: 'OTP Achieved',
        status: 'completed ', // Case & whitespace tolerance
      },
      {
        rider_number: 'R3',
        slot_hour: 9,
        order_date: '2026-10-20',
        s2p_minutes: 0.6,
        otp_plus_3_performance: 'Not Applicable',
        status: 'RTO_DELIVERED',
      },
      {
        rider_number: 'R4',
        slot_hour: 9,
        order_date: '2026-10-20',
        s2p_minutes: 0.6,
        otp_plus_3_performance: 'Not Applicable',
        status: 'Cancelled', // Excluded from past-day DSR
      },
    ];

    const rawSummary = buildSummaryFromRawOrders(rawOrders, {
      storeId: 'test-store',
      startDate: '2026-10-20',
      endDate: '2026-10-20',
    });

    expect(rawSummary.overallTotalOrders).toBe(4);
    expect(rawSummary.overallCompletedOrders).toBe(2);
    expect(rawSummary.overallDsrEligibleOrders).toBe(3);
    // 2 / 3 (excluding Cancelled) = 66.67%
    expect(rawSummary.overallDsrPct).toBe(66.67);
    expect(rawSummary.days[0].completedOrdersCount).toBe(2);
    expect(rawSummary.days[0].dsrPct).toBe(66.67);

    // 3. Test current-day DSR: only COMPLETED and RTO_DELIVERED count; IN STORE, TO CX, CX HANDOVER, CANCELLED excluded
    const todayStr = getTodayDateString('Asia/Kolkata');
    const todayOrders = [
      { rider_number: 'R1', slot_hour: 9, order_date: todayStr, s2p_minutes: 0.4, otp_plus_3_performance: 'OTP Achieved', status: 'COMPLETED' },
      { rider_number: 'R2', slot_hour: 9, order_date: todayStr, s2p_minutes: 0.5, otp_plus_3_performance: 'OTP Achieved', status: 'COMPLETED' },
      { rider_number: 'R3', slot_hour: 9, order_date: todayStr, s2p_minutes: 0.5, otp_plus_3_performance: 'Not Applicable', status: 'RTO_DELIVERED' },
      { rider_number: 'R4', slot_hour: 9, order_date: todayStr, s2p_minutes: null, otp_plus_3_performance: 'Not Applicable', status: 'IN STORE' },
      { rider_number: 'R5', slot_hour: 9, order_date: todayStr, s2p_minutes: 0.3, otp_plus_3_performance: 'Not Applicable', status: 'TO CX' },
      { rider_number: 'R6', slot_hour: 9, order_date: todayStr, s2p_minutes: 0.3, otp_plus_3_performance: 'Not Applicable', status: 'CX HANDOVER' },
      { rider_number: 'R7', slot_hour: 9, order_date: todayStr, s2p_minutes: null, otp_plus_3_performance: 'Not Applicable', status: 'CANCELLED' },
    ];

    const todaySummary = buildSummaryFromRawOrders(todayOrders, {
      storeId: 'test-store',
      startDate: todayStr,
      endDate: todayStr,
    });

    expect(todaySummary.overallTotalOrders).toBe(7);
    expect(todaySummary.overallCompletedOrders).toBe(2);
    expect(todaySummary.overallDsrEligibleOrders).toBe(3);
    expect(todaySummary.overallDsrPct).toBe(66.67);
  });

  it('correctly aggregates partial/ongoing day metrics (e.g. slots 6-10 uploaded so far)', () => {
    // Simulate ongoing day with partial slot upload (slots 6 to 10)
    const partialRpcRows = [
      {
        order_date: '2026-10-31',
        slot_hour: 6,
        orders_count: 15,
        riders_count: 7,
        s2p_sum: 2.31,
        s2p_count: 15,
        otp_achieved_count: 15,
        otp_breached_count: 0,
        completed_orders_count: 15,
        day_distinct_riders: 22,
        period_distinct_riders: 22,
      },
      {
        order_date: '2026-10-31',
        slot_hour: 7,
        orders_count: 46,
        riders_count: 20,
        s2p_sum: 19.32,
        s2p_count: 46,
        otp_achieved_count: 46,
        otp_breached_count: 0,
        completed_orders_count: 46,
        day_distinct_riders: 22,
        period_distinct_riders: 22,
      },
      {
        order_date: '2026-10-31',
        slot_hour: 8,
        orders_count: 56,
        riders_count: 26,
        s2p_sum: 26.32,
        s2p_count: 56,
        otp_achieved_count: 55,
        otp_breached_count: 1,
        completed_orders_count: 55,
        day_distinct_riders: 22,
        period_distinct_riders: 22,
      },
    ];

    const summary = buildSummaryFromRpcRows(partialRpcRows, {
      storeId: 'tmk7-store',
      startDate: '2026-10-31',
      endDate: '2026-10-31',
    });

    expect(summary.days).toHaveLength(1);
    const day = summary.days[0];
    expect(day.dateStr).toBe('2026-10-31');
    expect(day.slots).toHaveLength(3);
    expect(day.totalOrders).toBe(117);
    expect(day.distinctRidersCount).toBe(22);
    expect(day.completedOrdersCount).toBe(116);
    // DSR: 116 / 117 = 99.15%
    expect(day.dsrPct).toBe(99.15);
    // DPH: 117 / (7 + 20 + 26) = 117 / 53 = 2.2
    expect(day.avgDph).toBe(2.2);
    // S2P: (2.31 + 19.32 + 26.32) / 117 = 47.95 / 117 = 0.41 min
    expect(day.avgS2p).toBe(0.41);
    // OTP achieved: (116 / 117) * 100 = 99.15%
    expect(day.avgOtpAchievedPct).toBe(99.15);
    expect(day.avgOtpBreachedPct).toBe(0.85);
  });

  it('safely handles empty RPC rows (e.g. today before any orders) without errors or NaN', () => {
    const summary = buildSummaryFromRpcRows([], {
      storeId: 'tpe2-store',
      startDate: '2026-11-06',
      endDate: '2026-11-06',
    });

    expect(summary.days).toHaveLength(0);
    expect(summary.overallTotalOrders).toBe(0);
    expect(summary.overallDistinctRiders).toBe(0);
    expect(summary.overallTotalRiderSlotHours).toBe(0);
    expect(summary.overallAvgDph).toBe(0);
    expect(summary.overallAvgS2p).toBe(0);
    expect(summary.overallDsrPct).toBe(0);
    expect(summary.periodDays).toBe(1);
  });

  it('correctly aggregates live ongoing orders missing delivery ETA in fallback client path', () => {
    const liveRawOrders = [
      {
        rider_number: 'RIDER_001',
        slot_hour: 10,
        order_date: '2026-11-06',
        s2p_minutes: null,
        otp_plus_3_performance: null,
        status: 'LIVE',
      },
      {
        rider_number: 'RIDER_002',
        slot_hour: 10,
        order_date: '2026-11-06',
        s2p_minutes: null,
        otp_plus_3_performance: null,
        status: 'LIVE',
      },
      {
        rider_number: 'RIDER_001',
        slot_hour: 11,
        order_date: '2026-11-06',
        s2p_minutes: 0.45,
        otp_plus_3_performance: 'OTP Achieved',
        status: 'COMPLETED',
      },
    ];

    const summary = buildSummaryFromRawOrders(liveRawOrders, {
      storeId: 'tpe2-store',
      startDate: '2026-11-06',
      endDate: '2026-11-06',
    });

    expect(summary.days).toHaveLength(1);
    const day = summary.days[0];
    expect(day.dateStr).toBe('2026-11-06');
    expect(day.totalOrders).toBe(3);
    expect(day.distinctRidersCount).toBe(2);
    expect(day.completedOrdersCount).toBe(1);
    // 1 completed of 3 orders = 33.33% DSR
    expect(day.dsrPct).toBe(33.33);

    // Slot 10 (2 live orders, 2 riders)
    const slot10 = day.slots.find((s) => s.slotHour === 10);
    expect(slot10).toBeDefined();
    expect(slot10?.ordersCount).toBe(2);
    expect(slot10?.ridersCount).toBe(2);
    expect(slot10?.dph).toBe(1.0);
    expect(slot10?.completedOrdersCount).toBe(0);
    expect(slot10?.dsrPct).toBe(0.0);

    // Slot 11 (1 completed order, 1 rider)
    const slot11 = day.slots.find((s) => s.slotHour === 11);
    expect(slot11).toBeDefined();
    expect(slot11?.ordersCount).toBe(1);
    expect(slot11?.completedOrdersCount).toBe(1);
    expect(slot11?.dsrPct).toBe(100.0);
    expect(slot11?.avgS2p).toBe(0.45);
  });

  it('strictly filters out any prior-day rows when querying Today (Ongoing) single-day window', () => {
    const mixedRpcRows = [
      {
        order_date: '2026-11-08',
        slot_hour: 9,
        orders_count: 40,
        riders_count: 15,
        s2p_sum: 20,
        s2p_count: 40,
        otp_achieved_count: 38,
        otp_breached_count: 2,
        completed_orders_count: 40,
        day_distinct_riders: 18,
        period_distinct_riders: 212,
      },
      {
        order_date: '2026-11-07',
        slot_hour: 9,
        orders_count: 1864,
        riders_count: 109,
        s2p_sum: 13830,
        s2p_count: 1864,
        otp_achieved_count: 1644,
        otp_breached_count: 220,
        completed_orders_count: 1840,
        day_distinct_riders: 109,
        period_distinct_riders: 212,
      },
    ];

    const rpcSummary = buildSummaryFromRpcRows(mixedRpcRows, {
      storeId: 'tpe2-store',
      startDate: '2026-11-08',
      endDate: '2026-11-08',
    });

    expect(rpcSummary.periodDays).toBe(1);
    expect(rpcSummary.days).toHaveLength(1);
    expect(rpcSummary.days[0].dateStr).toBe('2026-11-08');
    expect(rpcSummary.overallTotalOrders).toBe(40);
    expect(rpcSummary.overallDistinctRiders).toBe(18);

    const mixedRawOrders = [
      {
        rider_number: 'R1',
        slot_hour: 9,
        order_date: '2026-11-08',
        s2p_minutes: 0.5,
        otp_plus_3_performance: 'OTP Achieved',
        status: 'Completed',
      },
      {
        rider_number: 'R2',
        slot_hour: 9,
        order_date: '2026-11-07',
        s2p_minutes: 7.42,
        otp_plus_3_performance: 'OTP Breached',
        status: 'Completed',
      },
    ];

    const rawSummary = buildSummaryFromRawOrders(mixedRawOrders, {
      storeId: 'tpe2-store',
      startDate: '2026-11-08',
      endDate: '2026-11-08',
    });

    expect(rawSummary.periodDays).toBe(1);
    expect(rawSummary.days).toHaveLength(1);
    expect(rawSummary.days[0].dateStr).toBe('2026-11-08');
    expect(rawSummary.overallTotalOrders).toBe(1);
    expect(rawSummary.overallDistinctRiders).toBe(1);
  });

  it('exposes the exact 6 OTP Breach RCA dropdown categories', () => {
    expect(OTP_BREACH_RCA_OPTIONS).toEqual([
      'New Rider- Under Training',
      'Traffic Issue',
      'Bike Issue',
      'FC Delay',
      'Mobile/App Issue',
      'Behavioural Issue - Warned the Rider',
    ]);
  });

  it('aggregates breached orders into Rider, RCA, and Slot pivot tables', () => {
    const pivots = buildOtpBreachRcaPivots([
      {
        orderId: 'ORD-1',
        riderName: 'Ajit Kumar',
        riderNumber: '1111',
        slotHour: 9,
        arrivalEtaMinutes: 10,
        actualArrivalMinutes: 15,
        timeDiffMinutes: -5,
        otpBreachRca: 'Traffic Issue',
      },
      {
        orderId: 'ORD-2',
        riderName: 'ajit kumar*',
        riderNumber: '1111',
        slotHour: 11,
        arrivalEtaMinutes: 9,
        actualArrivalMinutes: 14,
        timeDiffMinutes: -5,
        otpBreachRca: 'Traffic Issue',
      },
      {
        orderId: 'ORD-3',
        riderName: 'Ajit Kumar',
        riderNumber: '1111',
        slotHour: 9,
        arrivalEtaMinutes: 8,
        actualArrivalMinutes: 12,
        timeDiffMinutes: -4,
        otpBreachRca: 'FC Delay',
      },
      {
        orderId: 'ORD-4',
        riderName: 'Avinash Bansode',
        riderNumber: '2222',
        slotHour: 7,
        arrivalEtaMinutes: 10,
        actualArrivalMinutes: 16,
        timeDiffMinutes: -6,
        otpBreachRca: null,
      },
    ]);

    expect(pivots.totalBreaches).toBe(4);
    expect(pivots.rcaTaggedCount).toBe(3);
    expect(pivots.distinctRiders).toBe(2);

    expect(pivots.byRider).toEqual([
      { riderName: 'Ajit Kumar', breachCount: 3, pct: 75 },
      { riderName: 'Avinash Bansode', breachCount: 1, pct: 25 },
    ]);

    expect(pivots.byRca).toEqual([
      { rca: 'Traffic Issue', breachCount: 2, pct: 50, isPending: false },
      { rca: 'FC Delay', breachCount: 1, pct: 25, isPending: false },
      { rca: 'Pending / Unassigned RCA', breachCount: 1, pct: 25, isPending: true },
    ]);

    expect(pivots.bySlot).toEqual([
      { slotHour: 7, slotLabel: '07:00 – 08:00', breachCount: 1, pct: 25 },
      { slotHour: 9, slotLabel: '09:00 – 10:00', breachCount: 2, pct: 50 },
      { slotHour: 11, slotLabel: '11:00 – 12:00', breachCount: 1, pct: 25 },
    ]);
  });

  it('exposes the exact 7 DSR RCA dropdown categories', () => {
    expect(DSR_RCA_OPTIONS).toEqual([
      'Wrong Location',
      'Customer Unavailable',
      'Customer Rejected',
      'Vehicle Issue',
      'Product Missing',
      'Customer Unreachable/Not Responding',
      'Incorrect/Incomplete Address',
    ]);
  });

  it('builds BTO RCA summary with Rider vs Count of BTO pivot and sorted Rider/Order/RCA list', () => {
    const summary = buildBtoRcaSummary([
      {
        orderId: 'ORD-BTO-2',
        orderDate: '2026-11-17',
        riderName: 'Rohan Shinde*',
        riderNumber: 'R1',
        slotHour: 11,
        status: 'RTO_DELIVERED',
        dsrRca: 'Customer Unavailable',
      },
      {
        orderId: 'ORD-BTO-3',
        orderDate: '2026-11-17',
        riderName: 'Ajit Kumar',
        riderNumber: 'R2',
        slotHour: 8,
        status: 'RTO_DELIVERED',
        dsrRca: null,
      },
      {
        orderId: 'ORD-BTO-1',
        orderDate: '2026-11-16',
        riderName: 'rohan shinde',
        riderNumber: 'R1',
        slotHour: 9,
        status: 'RTO_DELIVERED',
        dsrRca: 'Wrong Location',
      },
      {
        orderId: 'ORD-BTO-4',
        orderDate: '2026-11-17',
        riderName: 'Rohan Shinde',
        riderNumber: 'R1',
        slotHour: 11,
        status: 'RTO_DELIVERED',
        dsrRca: 'Customer Unavailable',
      },
    ]);

    expect(summary.totalBtoOrders).toBe(4);
    expect(summary.rcaTaggedCount).toBe(3);
    expect(summary.distinctRiders).toBe(2);

    expect(summary.byRider).toEqual([
      { riderName: 'Rohan Shinde', btoCount: 3, pct: 75 },
      { riderName: 'Ajit Kumar', btoCount: 1, pct: 25 },
    ]);

    expect(summary.byRca).toEqual([
      { rca: 'Customer Unavailable', btoCount: 2, pct: 50, isPending: false },
      { rca: 'Wrong Location', btoCount: 1, pct: 25, isPending: false },
      { rca: 'Pending / Unassigned RCA', btoCount: 1, pct: 25, isPending: true },
    ]);

    expect(summary.orders).toEqual([
      {
        riderName: 'Ajit Kumar',
        orderId: 'ORD-BTO-3',
        orderDate: '2026-11-17',
        slotHour: 8,
        slotLabel: '08:00 – 09:00',
        dsrRca: null,
      },
      {
        riderName: 'Rohan Shinde',
        orderId: 'ORD-BTO-1',
        orderDate: '2026-11-16',
        slotHour: 9,
        slotLabel: '09:00 – 10:00',
        dsrRca: 'Wrong Location',
      },
      {
        riderName: 'Rohan Shinde',
        orderId: 'ORD-BTO-2',
        orderDate: '2026-11-17',
        slotHour: 11,
        slotLabel: '11:00 – 12:00',
        dsrRca: 'Customer Unavailable',
      },
      {
        riderName: 'Rohan Shinde',
        orderId: 'ORD-BTO-4',
        orderDate: '2026-11-17',
        slotHour: 11,
        slotLabel: '11:00 – 12:00',
        dsrRca: 'Customer Unavailable',
      },
    ]);

    const empty = buildBtoRcaSummary([]);
    expect(empty).toEqual({
      totalBtoOrders: 0,
      rcaTaggedCount: 0,
      distinctRiders: 0,
      byRider: [],
      byRca: [],
      orders: [],
    });
  });

  it('resolves current hour 0-23 in store timezone including midnight h23 rollover', () => {
    // 2026-11-22 10:45 UTC = 16:15 IST
    expect(getCurrentHourInTimeZone('Asia/Kolkata', new Date('2026-11-22T10:45:00.000Z'))).toBe(16);
    // 2026-11-22 18:30 UTC = 00:00 IST (must be 0, not 24)
    expect(getCurrentHourInTimeZone('Asia/Kolkata', new Date('2026-11-22T18:30:00.000Z'))).toBe(0);
  });

  it('excludes ongoing slot from day-level SNOP breach totals while keeping full visible SNOP plan sum', () => {
    const slotData: Array<{ slotHour: number; snopPlan: number; ordersCount: number }> = [
      { slotHour: 6, snopPlan: 9, ordersCount: 11 },
      { slotHour: 7, snopPlan: 51, ordersCount: 41 },
      { slotHour: 8, snopPlan: 106, ordersCount: 108 },
      { slotHour: 9, snopPlan: 163, ordersCount: 177 },
      { slotHour: 10, snopPlan: 174, ordersCount: 213 },
      { slotHour: 11, snopPlan: 151, ordersCount: 189 },
      { slotHour: 12, snopPlan: 143, ordersCount: 176 },
      { slotHour: 13, snopPlan: 118, ordersCount: 146 },
      { slotHour: 14, snopPlan: 96, ordersCount: 132 },
      { slotHour: 15, snopPlan: 77, ordersCount: 134 },
      { slotHour: 16, snopPlan: 89, ordersCount: 25 },
    ];
    const planByHour = new Map(slotData.map((s) => [s.slotHour, s.snopPlan]));

    const buildDay = (dateStr: string) =>
      buildSummaryFromRpcRows(
        slotData.map((s) => ({
          order_date: dateStr,
          slot_hour: s.slotHour,
          orders_count: s.ordersCount,
          riders_count: 10,
          s2p_sum: s.ordersCount,
          s2p_count: s.ordersCount,
          otp_achieved_count: s.ordersCount,
          otp_breached_count: 0,
          day_distinct_riders: 50,
          period_distinct_riders: 50,
        })),
        {
          storeId: '00000000-0000-0000-0000-000000000001',
          startDate: dateStr,
          endDate: dateStr,
        }
      ).days[0];

    const todayMetrics = calculateDaySnopBreachMetrics({
      day: buildDay('2026-11-22'),
      todayStr: '2026-11-22',
      currentSlotHour: 16,
      getSlotSnopPlan: (_d, _dow, slotHour) => planByHour.get(slotHour) ?? 0,
    });

    expect(todayMetrics).toEqual({
      totalSnopPlan: 1177,
      completedSnopPlan: 1088,
      completedOrders: 1327,
      completedBreach: 239,
      hasOngoingSlotExcluded: true,
    });

    // Edge case: before any slot on today has completed
    const earlyMorningSummary = buildSummaryFromRpcRows(
      [
        {
          order_date: '2026-11-22',
          slot_hour: 6,
          orders_count: 2,
          riders_count: 3,
          s2p_sum: 2,
          s2p_count: 2,
          otp_achieved_count: 2,
          otp_breached_count: 0,
          day_distinct_riders: 3,
          period_distinct_riders: 3,
        },
      ],
      {
        storeId: '00000000-0000-0000-0000-000000000001',
        startDate: '2026-11-22',
        endDate: '2026-11-22',
      }
    ).days[0];

    expect(
      calculateDaySnopBreachMetrics({
        day: earlyMorningSummary,
        todayStr: '2026-11-22',
        currentSlotHour: 6,
        getSlotSnopPlan: (_d, _dow, slotHour) => planByHour.get(slotHour) ?? 0,
      })
    ).toEqual({
      totalSnopPlan: 9,
      completedSnopPlan: 0,
      completedOrders: 0,
      completedBreach: 0,
      hasOngoingSlotExcluded: true,
    });

    // Historical completed day includes all slots even when slotHour >= currentSlotHour
    const historicalMetrics = calculateDaySnopBreachMetrics({
      day: buildDay('2026-11-21'),
      todayStr: '2026-11-22',
      currentSlotHour: 16,
      getSlotSnopPlan: (_d, _dow, slotHour) => planByHour.get(slotHour) ?? 0,
    });

    expect(historicalMetrics).toEqual({
      totalSnopPlan: 1177,
      completedSnopPlan: 1177,
      completedOrders: 1352,
      completedBreach: 175,
      hasOngoingSlotExcluded: false,
    });
  });

  it('normalizes valid http/https tracking URLs and rejects empty or unsafe schemes', () => {
    expect(normalizeTrackingUrl(' https://track.loadshare.net/order/wkj3qww ')).toBe(
      'https://track.loadshare.net/order/wkj3qww'
    );
    expect(normalizeTrackingUrl('http://track.loadshare.net/order/abc123')).toBe(
      'http://track.loadshare.net/order/abc123'
    );
    expect(normalizeTrackingUrl('')).toBeNull();
    expect(normalizeTrackingUrl(null)).toBeNull();
    expect(normalizeTrackingUrl('javascript:alert(1)')).toBeNull();
  });

  it('converts LM distance from meters to kilometers cleanly', () => {
    expect(computeLmDistanceKm(1250)).toBe(1.25);
    expect(computeLmDistanceKm(850)).toBe(0.85);
    expect(computeLmDistanceKm(null, 1420)).toBe(1.42);
    expect(computeLmDistanceKm(0)).toBe(0);
    expect(computeLmDistanceKm(null, null)).toBeNull();
    expect(computeLmDistanceKm(-10)).toBeNull();
  });

  it('triggers client fallback only for missing RPC errors, not timeouts or transient errors', () => {
    expect(isMissingRpcError({ code: 'PGRST202', message: 'Could not find the function public.get_s2p_otp_slot_metrics' })).toBe(true);
    expect(isMissingRpcError({ code: '42883', message: 'function get_s2p_otp_slot_metrics does not exist' })).toBe(true);
    expect(isMissingRpcError({ code: '57014', message: 'canceling statement due to statement timeout' })).toBe(false);
    expect(isMissingRpcError({ code: '503', message: 'Service Unavailable' })).toBe(false);
    expect(isMissingRpcError(null)).toBe(false);
  });

  it('matches spoken keywords/phrases to OTP Breach & DSR RCA dropdowns and copies phrase to remarks', () => {
    expect(MAX_VOICE_NOTE_SECONDS).toBe(30);

    // OTP Breach RCA keyword & phrase matches
    expect(matchSpokenTextToRca('traffic near Wakad bridge', 'otp')).toEqual({
      matchedRca: 'Traffic Issue',
      matchedKeyword: 'traffic',
      remarksText: 'Traffic near Wakad bridge',
    });
    expect(matchSpokenTextToRca('new rider first day on route', 'otp').matchedRca).toBe(
      'New Rider- Under Training'
    );
    expect(matchSpokenTextToRca('bike puncture on highway', 'otp').matchedRca).toBe('Bike Issue');
    expect(matchSpokenTextToRca('fc packing delay at counter', 'otp').matchedRca).toBe('FC Delay');
    expect(matchSpokenTextToRca('product missing in store', 'otp')).toEqual({
      matchedRca: 'FC Delay',
      matchedKeyword: 'product missing',
      remarksText: 'Product missing in store',
    });
    expect(matchSpokenTextToRca('mobile app hung at gate', 'otp').matchedRca).toBe(
      'Mobile/App Issue'
    );
    expect(matchSpokenTextToRca('warned rider for tea break', 'otp').matchedRca).toBe(
      'Behavioural Issue - Warned the Rider'
    );

    // DSR (RTO_DELIVERED) RCA keyword & phrase matches
    expect(matchSpokenTextToRca('wrong location map pin', 'dsr')).toEqual({
      matchedRca: 'Wrong Location',
      matchedKeyword: 'Wrong Location',
      remarksText: 'Wrong location map pin',
    });
    expect(matchSpokenTextToRca('map pin in different area', 'dsr').matchedRca).toBe(
      'Wrong Location'
    );
    expect(matchSpokenTextToRca('customer not at home door locked', 'dsr').matchedRca).toBe(
      'Customer Unavailable'
    );
    expect(matchSpokenTextToRca('customer refused order at doorstep', 'dsr').matchedRca).toBe(
      'Customer Rejected'
    );
    expect(matchSpokenTextToRca('scooter battery dead midway', 'dsr').matchedRca).toBe(
      'Vehicle Issue'
    );
    expect(matchSpokenTextToRca('milk packet missing in bag', 'dsr').matchedRca).toBe(
      'Product Missing'
    );
    expect(matchSpokenTextToRca('customer phone switched off not responding', 'dsr').matchedRca).toBe(
      'Customer Unreachable/Not Responding'
    );
    expect(matchSpokenTextToRca('incomplete address no flat number', 'dsr').matchedRca).toBe(
      'Incorrect/Incomplete Address'
    );

    // Unmatched phrase still populates formatted remarks cleanly
    expect(matchSpokenTextToRca('security guard stopped entry for 10 mins', 'otp')).toEqual({
      matchedRca: null,
      matchedKeyword: null,
      remarksText: 'Security guard stopped entry for 10 mins',
    });

    // Multi-alternative fallback picks matching alternative while keeping primary phrase in remarks
    expect(matchSpokenTextToRca(['tropic at bridge', 'traffic at bridge'], 'otp')).toEqual({
      matchedRca: 'Traffic Issue',
      matchedKeyword: 'traffic',
      remarksText: 'Tropic at bridge',
    });

    // Storage path builder enforces storeId/date folder hierarchy for RLS & 30-day pruning
    expect(
      buildVoiceNoteStoragePath({
        storeId: 'store-uuid-1',
        orderDate: '2026-12-02',
        mode: 'otp',
        orderId: '405-1234567-8901234',
        extension: 'mp4',
        nowMs: 1700000000000,
      })
    ).toBe('store-uuid-1/2026-12-02/otp_405-1234567-8901234_1700000000000.mp4');
  });
});
