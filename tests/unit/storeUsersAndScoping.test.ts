import * as fs from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  canViewTodayDashboard,
  extractIndian10Digits,
  formatIndianPhoneDisplay,
  isSingleStoreLockedUser,
  normalizeIndianPhone,
} from '../../src/services/authService';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../supabase/migrations');

const ADMIN_USER_ID = '00000000-0000-4000-8000-000000000001';
const TMK7_USER_ID = '00000000-0000-4000-8000-000000000002';
const TMB1_USER_ID = '00000000-0000-4000-8000-000000000003';
const UNAUTH_USER_ID = '00000000-0000-4000-8000-000000000004';

describe('Store Users & Store Scoping Verification (PGlite)', () => {
  let db: PGlite;
  let tmk7StoreId: string;
  let tmb1StoreId: string;

  beforeAll(async () => {
    db = new PGlite();

    // 1. Setup Postgres roles and Supabase auth mock
    await db.exec(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          CREATE ROLE anon NOLOGIN;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          CREATE ROLE authenticated NOLOGIN;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
          CREATE ROLE service_role NOLOGIN BYPASSRLS;
        END IF;
      END
      $$;

      CREATE SCHEMA IF NOT EXISTS auth;

      CREATE TABLE IF NOT EXISTS auth.users (
        id UUID PRIMARY KEY,
        email TEXT UNIQUE,
        raw_app_meta_data JSONB,
        raw_user_meta_data JSONB,
        aud TEXT,
        role TEXT,
        created_at TIMESTAMPTZ DEFAULT now(),
        updated_at TIMESTAMPTZ DEFAULT now()
      );

      CREATE OR REPLACE FUNCTION auth.uid()
      RETURNS UUID
      LANGUAGE sql
      STABLE
      AS $func$
        SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::UUID;
      $func$;
    `);

    // 2. Apply all migrations in order
    const migrationFiles = [
      '20261019000001_core_schema.sql',
      '20261019000002_rls_and_grants.sql',
      '20261019000003_ingest_batch_rpc.sql',
      '20261020000001_rider_performance_rpc.sql',
      '20261021000001_active_riders_schema.sql',
      '20261023000001_rider_shifts_schema.sql',
      '20261024000001_new_rider_onboarding.sql',
      '20261024000002_store_users_and_scoping.sql',
      '20261031000002_rider_attendance_schema.sql',
      '20261106000001_add_referral_columns_to_store_rider_shifts.sql',
      '20261114000003_update_dsr_calculation_rpc.sql',
      '20261117000001_add_otp_breach_rca_to_orders.sql',
      '20261117000002_add_dsr_rca_to_orders.sql',
      '20261118000001_optimize_storage_and_retention.sql',
      '20261118000002_add_incorrect_address_dsr_rca.sql',
      '20261118000003_clear_tpe2_rider_shifts.sql',
      '20261125000001_clear_tpe2_rider_shifts.sql',
      '20261125000002_add_bto_to_rider_performance_rpc.sql',
      '20261128000001_phone_otp_rbac.sql',
      '20261129000003_add_otp_breach_remarks_to_orders.sql',
      '20261129000004_optimize_rls_and_analytics_rpcs.sql',
      '20261202000001_add_rca_voice_notes_and_dsr_remarks.sql',
      '20261205000001_optimize_egress_logs_and_retention.sql',
    ];

    for (const file of migrationFiles) {
      let sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      sql = sql.replace(/CREATE EXTENSION IF NOT EXISTS pgcrypto;/gi, '');
      await db.exec(sql);
    }

    // 3. Seed additional store TMB1 for multi-store testing
    await db.exec(`
      INSERT INTO public.stores (store_code, store_name, external_store_id, timezone, is_active)
      VALUES ('TMB1', 'Amazon Baner (TMB1)', '4299', 'Asia/Kolkata', true)
      ON CONFLICT (store_code) DO NOTHING;
    `);

    const storesRes = await db.query<{ id: string; store_code: string }>(
      `SELECT id, store_code FROM public.stores ORDER BY store_code`
    );
    tmk7StoreId = storesRes.rows.find((r) => r.store_code === 'TMK7')!.id;
    tmb1StoreId = storesRes.rows.find((r) => r.store_code === 'TMB1')!.id;

    // 4. Seed Auth Users
    await db.exec(`
      INSERT INTO auth.users (id, email) VALUES
        ('${ADMIN_USER_ID}', 'admin@urbanconnect.in'),
        ('${TMK7_USER_ID}', 'tmk7.lead@urbanconnect.in'),
        ('${TMB1_USER_ID}', 'tmb1.lead@urbanconnect.in'),
        ('${UNAUTH_USER_ID}', 'unauthorized@urbanconnect.in')
      ON CONFLICT (id) DO NOTHING;
    `);

    // 5. Seed Roles: Admin in admin_users, store users in store_users
    await db.exec(`
      INSERT INTO public.admin_users (user_id, email, full_name, is_active)
      VALUES ('${ADMIN_USER_ID}', 'admin@urbanconnect.in', 'Master Admin', true)
      ON CONFLICT (user_id) DO NOTHING;

      INSERT INTO public.store_users (user_id, store_id, email, full_name, is_active)
      VALUES
        ('${TMK7_USER_ID}', '${tmk7StoreId}', 'tmk7.lead@urbanconnect.in', 'TMK7 Manager', true),
        ('${TMB1_USER_ID}', '${tmb1StoreId}', 'tmb1.lead@urbanconnect.in', 'TMB1 Manager', true)
      ON CONFLICT (user_id) DO NOTHING;
    `);
  });

  afterAll(async () => {
    await db.close();
  });

  it('verifies helper functions: get_user_assigned_store_id and has_store_access', async () => {
    // A. Under Admin session
    await db.exec(`SET request.jwt.claim.sub = '${ADMIN_USER_ID}';`);
    const adminAccessTmk7 = await db.query<{ has_access: boolean }>(
      `SELECT public.has_store_access('${tmk7StoreId}'::uuid) as has_access`
    );
    const adminAccessTmb1 = await db.query<{ has_access: boolean }>(
      `SELECT public.has_store_access('${tmb1StoreId}'::uuid) as has_access`
    );
    expect(adminAccessTmk7.rows[0].has_access).toBe(true);
    expect(adminAccessTmb1.rows[0].has_access).toBe(true);

    // B. Under TMK7 Store User session
    await db.exec(`SET request.jwt.claim.sub = '${TMK7_USER_ID}';`);
    const tmk7AssignedStore = await db.query<{ store_id: string }>(
      `SELECT public.get_user_assigned_store_id() as store_id`
    );
    expect(tmk7AssignedStore.rows[0].store_id).toBe(tmk7StoreId);

    const tmk7AccessTmk7 = await db.query<{ has_access: boolean }>(
      `SELECT public.has_store_access('${tmk7StoreId}'::uuid) as has_access`
    );
    const tmk7AccessTmb1 = await db.query<{ has_access: boolean }>(
      `SELECT public.has_store_access('${tmb1StoreId}'::uuid) as has_access`
    );
    expect(tmk7AccessTmk7.rows[0].has_access).toBe(true);
    expect(tmk7AccessTmb1.rows[0].has_access).toBe(false); // Scoped out of TMB1!

    // C. Under Unauthorized user session
    await db.exec(`SET request.jwt.claim.sub = '${UNAUTH_USER_ID}';`);
    const unauthAssignedStore = await db.query<{ store_id: string }>(
      `SELECT public.get_user_assigned_store_id() as store_id`
    );
    expect(unauthAssignedStore.rows[0].store_id).toBeNull();

    const unauthAccess = await db.query<{ has_access: boolean }>(
      `SELECT public.has_store_access('${tmk7StoreId}'::uuid) as has_access`
    );
    expect(unauthAccess.rows[0].has_access).toBe(false);
  });

  it('enforces RLS on public.stores: admin sees all stores, store user sees only assigned store', async () => {
    // Switch to authenticated role
    await db.exec(`SET ROLE authenticated;`);

    // A. Admin sees both stores
    await db.exec(`SET request.jwt.claim.sub = '${ADMIN_USER_ID}';`);
    const adminStores = await db.query<{ store_code: string }>(
      `SELECT store_code FROM public.stores ORDER BY store_code`
    );
    expect(adminStores.rows.map((r) => r.store_code)).toEqual(['TMB1', 'TMK7']);

    // B. TMK7 User sees ONLY TMK7
    await db.exec(`SET request.jwt.claim.sub = '${TMK7_USER_ID}';`);
    const tmk7Stores = await db.query<{ store_code: string }>(
      `SELECT store_code FROM public.stores ORDER BY store_code`
    );
    expect(tmk7Stores.rows.map((r) => r.store_code)).toEqual(['TMK7']);

    // C. TMB1 User sees ONLY TMB1
    await db.exec(`SET request.jwt.claim.sub = '${TMB1_USER_ID}';`);
    const tmb1Stores = await db.query<{ store_code: string }>(
      `SELECT store_code FROM public.stores ORDER BY store_code`
    );
    expect(tmb1Stores.rows.map((r) => r.store_code)).toEqual(['TMB1']);

    // D. Unauthorized user sees NO stores
    await db.exec(`SET request.jwt.claim.sub = '${UNAUTH_USER_ID}';`);
    const unauthStores = await db.query<{ store_code: string }>(
      `SELECT store_code FROM public.stores ORDER BY store_code`
    );
    expect(unauthStores.rows).toHaveLength(0);

    // Reset role
    await db.exec(`RESET ROLE;`);
  });

  it('allows store user to ingest orders for their assigned store, but rejects ingestion for other stores', async () => {
    const sampleRecord = [
      {
        source_row_number: 2,
        source_row_hash: 'a1b2c3d4e5f60000000000000000000000000000000000000000000000000001',
        raw_source_snapshot: { 'Order ID': 'TEST-ORD-001', 'Store': 'TMK7' },
        normalized_source: {
          order_id: 'TEST-ORD-001',
          rider_number: '9876543210',
          rider_name: 'Rahul Kumar',
          source_store_name: 'Amazon Narhe (TMK7)',
          external_store_id: '4247',
          order_created_at: '2026-10-24T09:00:00Z',
          status: 'DELIVERED',
        },
        derived_fields: {
          order_type: 'Actual',
          store_code: 'TMK7',
          slot_hour: 9,
          order_date: '2026-10-24',
          staging_to_pickup_minutes: 12.5,
          s2p_minutes: 12.5,
          distance_meters: 1200,
          actual_arrival_minutes: 10.2,
          arrival_eta_minutes: 15.0,
          otp_performance: 'OTP Achieved',
          otp_plus_3_performance: 'OTP Achieved',
        },
      },
    ];

    // A. TMK7 store user ingests for TMK7 -> SUCCESS
    const successRes = await db.query<{ res: { ok: boolean; status: string } }>(
      `SELECT public.ingest_order_batch(
        $1::uuid,
        $2::uuid,
        'tmk7_orders_test.xlsx',
        '1111111111111111111111111111111111111111111111111111111111111111',
        $3::jsonb
      ) as res`,
      [tmk7StoreId, TMK7_USER_ID, JSON.stringify(sampleRecord)]
    );
    expect(successRes.rows[0].res.status).toBe('Succeeded');

    // B. TMK7 store user attempts to ingest for TMB1 -> REJECTED with 42501 Unauthorized
    await expect(
      db.query(
        `SELECT public.ingest_order_batch(
          $1::uuid,
          $2::uuid,
          'tmb1_orders_hack.xlsx',
          '2222222222222222222222222222222222222222222222222222222222222222',
          $3::jsonb
        )`,
        [tmb1StoreId, TMK7_USER_ID, JSON.stringify(sampleRecord)]
      )
    ).rejects.toThrow(/Unauthorized: user .* is not authorized to ingest orders for store/);

    // C. Unauthorized user attempts ingestion -> REJECTED
    await expect(
      db.query(
        `SELECT public.ingest_order_batch(
          $1::uuid,
          $2::uuid,
          'unauth.xlsx',
          '3333333333333333333333333333333333333333333333333333333333333333',
          $3::jsonb
        )`,
        [tmk7StoreId, UNAUTH_USER_ID, JSON.stringify(sampleRecord)]
      )
    ).rejects.toThrow(/Unauthorized/);
  });

  it('allows admin to register and link a store user via register_store_user RPC', async () => {
    // Admin links unauth user to TMB1
    await db.exec(`SET request.jwt.claim.sub = '${ADMIN_USER_ID}';`);
    const linkRes = await db.query<{ res: { ok: boolean; store_code: string; email: string } }>(
      `SELECT public.register_store_user(
        'unauthorized@urbanconnect.in',
        'TMB1',
        'New Baner Operator'
      ) as res`
    );
    expect(linkRes.rows[0].res.ok).toBe(true);
    expect(linkRes.rows[0].res.store_code).toBe('TMB1');

    // Verify unauth user now has access to TMB1
    await db.exec(`SET request.jwt.claim.sub = '${UNAUTH_USER_ID}';`);
    const newAccess = await db.query<{ has_access: boolean }>(
      `SELECT public.has_store_access('${tmb1StoreId}'::uuid) as has_access`
    );
    expect(newAccess.rows[0].has_access).toBe(true);

    // But still cannot access TMK7
    const noAccessTmk7 = await db.query<{ has_access: boolean }>(
      `SELECT public.has_store_access('${tmk7StoreId}'::uuid) as has_access`
    );
    expect(noAccessTmk7.rows[0].has_access).toBe(false);
  });

  it('enforces store scoping on store_rider_shifts upserts and queries', async () => {
    // 1. TMK7 operator can upsert shifts for their store
    await db.exec(`SET ROLE authenticated; SET request.jwt.claim.sub = '${TMK7_USER_ID}';`);
    await db.query(`
      INSERT INTO public.store_rider_shifts (
        store_id, rider_name, normalized_name, shift_type, slot1_start_hour, slot1_end_hour, total_planned_hours, joining_date
      ) VALUES (
        '${tmk7StoreId}', 'Amit Sharma', 'amit sharma', 'Morning Shift', 6, 14, 8.0, '2026-10-10'
      )
      ON CONFLICT (store_id, normalized_name) DO UPDATE
      SET shift_type = EXCLUDED.shift_type,
          joining_date = EXCLUDED.joining_date;
    `);

    // Verify TMK7 operator can read the shift
    const tmk7Shifts = await db.query<{ rider_name: string; joining_date: string }>(
      `SELECT rider_name, joining_date::text FROM public.store_rider_shifts WHERE store_id = '${tmk7StoreId}'`
    );
    expect(tmk7Shifts.rows.length).toBe(1);
    expect(tmk7Shifts.rows[0].rider_name).toBe('Amit Sharma');

    // 2. TMK7 operator cannot insert shifts for TMB1 (RLS violation)
    await expect(
      db.query(`
        INSERT INTO public.store_rider_shifts (
          store_id, rider_name, normalized_name, shift_type, slot1_start_hour, slot1_end_hour, total_planned_hours
        ) VALUES (
          '${tmb1StoreId}', 'Hacked Rider', 'hacked rider', 'Morning Shift', 6, 14, 8.0
        )
      `)
    ).rejects.toThrow(/violates row-level security policy/);

    // 3. TMK7 operator cannot view TMB1 shifts (returns 0 rows under RLS)
    const tmb1Shifts = await db.query(
      `SELECT * FROM public.store_rider_shifts WHERE store_id = '${tmb1StoreId}'`
    );
    expect(tmb1Shifts.rows.length).toBe(0);

    // 4. Admin can see shifts across all stores
    await db.exec(`SET request.jwt.claim.sub = '${ADMIN_USER_ID}';`);
    const allShifts = await db.query(
      `SELECT rider_name FROM public.store_rider_shifts`
    );
    expect(allShifts.rows.length).toBe(1);

    await db.exec(`RESET ROLE;`);
  });

  it('enforces store scoping on active riders roster management', async () => {
    // 1. TMK7 operator can insert into store_active_riders and store_rider_roster_uploads
    await db.exec(`SET ROLE authenticated; SET request.jwt.claim.sub = '${TMK7_USER_ID}';`);
    await db.query(`
      INSERT INTO public.store_active_riders (
        store_id, rider_name, normalized_name, phone, online_status
      ) VALUES (
        '${tmk7StoreId}', 'Suresh Patil', 'suresh patil', '9999988888', 'Active'
      );
    `);
    await db.query(`
      INSERT INTO public.store_rider_roster_uploads (
        store_id, filename, total_riders, uploaded_by
      ) VALUES (
        '${tmk7StoreId}', 'tmk7_roster.xlsx', 1, 'tmk7.lead@urbanconnect.in'
      );
    `);

    // Verify select
    const riders = await db.query(
      `SELECT rider_name FROM public.store_active_riders WHERE store_id = '${tmk7StoreId}'`
    );
    expect(riders.rows.length).toBe(1);

    // 2. TMK7 operator cannot insert active riders for TMB1
    await expect(
      db.query(`
        INSERT INTO public.store_active_riders (
          store_id, rider_name, normalized_name
        ) VALUES (
          '${tmb1StoreId}', 'Unauthorized Rider', 'unauthorized rider'
        );
      `)
    ).rejects.toThrow(/violates row-level security policy/);

    // 3. TMK7 operator can delete their own store's active riders (for roster re-upload)
    await db.query(`
      DELETE FROM public.store_active_riders WHERE store_id = '${tmk7StoreId}'
    `);
    const remaining = await db.query(
      `SELECT rider_name FROM public.store_active_riders WHERE store_id = '${tmk7StoreId}'`
    );
    expect(remaining.rows.length).toBe(0);

    await db.exec(`RESET ROLE;`);
  });

  it('persists OTP breach RCA via save_otp_breach_rcas with store scoping and valid category check', async () => {
    const hash64 = 'a'.repeat(64);
    await db.exec(`
      INSERT INTO public.orders (
        store_id, source_store_name, order_created_at, status, rider_name, order_id,
        external_store_id, order_type, store_code, slot_hour, order_date,
        staging_to_pickup_minutes, s2p_minutes, distance_meters,
        actual_arrival_minutes, arrival_eta_minutes, otp_performance, otp_plus_3_performance,
        source_row_hash, raw_source_snapshot
      ) VALUES (
        '${tmk7StoreId}', 'TMK7', now(), 'COMPLETED', 'Ajit Kumar', 'ORD-RCA-1',
        '4247', 'Actual', 'TMK7', 9, '2026-11-17',
        0.5, 0.5, 1200, 15.5, 10.0, 'OTP Breached', 'OTP Breached',
        '${hash64}', '{}'::jsonb
      );
    `);

    // 1. TMK7 operator saves valid RCA and custom Remarks via RPC
    await db.exec(`SET ROLE authenticated; SET request.jwt.claim.sub = '${TMK7_USER_ID}';`);
    const saveRes = await db.query<{ save_otp_breach_rcas: number }>(
      `SELECT public.save_otp_breach_rcas('${tmk7StoreId}'::uuid, $1::jsonb)`,
      [
        JSON.stringify([
          {
            order_id: 'ORD-RCA-1',
            rca: 'Traffic Issue',
            remarks: 'Road blocked near Sinhagad signal',
          },
        ]),
      ]
    );
    expect(saveRes.rows[0].save_otp_breach_rcas).toBe(1);

    const rowRes = await db.query<{
      otp_breach_rca: string | null;
      otp_breach_remarks: string | null;
      otp_breach_rca_updated_by: string | null;
    }>(
      `SELECT otp_breach_rca, otp_breach_remarks, otp_breach_rca_updated_by FROM public.orders WHERE store_id = '${tmk7StoreId}' AND order_id = 'ORD-RCA-1'`
    );
    expect(rowRes.rows[0].otp_breach_rca).toBe('Traffic Issue');
    expect(rowRes.rows[0].otp_breach_remarks).toBe('Road blocked near Sinhagad signal');
    expect(rowRes.rows[0].otp_breach_rca_updated_by).toBe(TMK7_USER_ID);

    // Updating RCA alone preserves existing remarks when remarks key is omitted
    await db.query(
      `SELECT public.save_otp_breach_rcas('${tmk7StoreId}'::uuid, $1::jsonb)`,
      [JSON.stringify([{ order_id: 'ORD-RCA-1', rca: 'Bike Issue' }])]
    );
    const preservedRemarks = await db.query<{
      otp_breach_rca: string | null;
      otp_breach_remarks: string | null;
    }>(
      `SELECT otp_breach_rca, otp_breach_remarks FROM public.orders WHERE store_id = '${tmk7StoreId}' AND order_id = 'ORD-RCA-1'`
    );
    expect(preservedRemarks.rows[0]).toEqual({
      otp_breach_rca: 'Bike Issue',
      otp_breach_remarks: 'Road blocked near Sinhagad signal',
    });

    // 2. Invalid RCA value rejected by check constraint
    await expect(
      db.query(
        `SELECT public.save_otp_breach_rcas('${tmk7StoreId}'::uuid, $1::jsonb)`,
        [JSON.stringify([{ order_id: 'ORD-RCA-1', rca: 'Invalid Reason' }])]
      )
    ).rejects.toThrow(/chk_orders_otp_breach_rca_valid/);

    // 3. Cross-store operator (TMB1) is denied
    await db.exec(`RESET ROLE; SET ROLE authenticated; SET request.jwt.claim.sub = '${TMB1_USER_ID}';`);
    await expect(
      db.query(
        `SELECT public.save_otp_breach_rcas('${tmk7StoreId}'::uuid, $1::jsonb)`,
        [JSON.stringify([{ order_id: 'ORD-RCA-1', rca: 'Bike Issue' }])]
      )
    ).rejects.toThrow(/Access denied/);

    await db.exec(`RESET ROLE;`);
  });

  it('persists DSR RCA via save_dsr_rcas for RTO_DELIVERED orders with store scoping and check constraint', async () => {
    const hash64 = 'b'.repeat(64);
    await db.exec(`
      INSERT INTO public.orders (
        store_id, source_store_name, order_created_at, status, rider_name, order_id,
        external_store_id, order_type, store_code, slot_hour, order_date,
        staging_to_pickup_minutes, s2p_minutes, distance_meters,
        actual_arrival_minutes, arrival_eta_minutes, otp_performance, otp_plus_3_performance,
        source_row_hash, raw_source_snapshot
      ) VALUES (
        '${tmk7StoreId}', 'TMK7', now(), 'RTO_DELIVERED', 'Rohan Shinde', 'ORD-DSR-1',
        '4247', 'Actual', 'TMK7', 10, '2026-11-17',
        0.5, 0.5, 900, 9.0, 10.0, 'OTP Achieved', 'OTP Achieved',
        '${hash64}', '{}'::jsonb
      );
    `);

    await db.exec(`SET ROLE authenticated; SET request.jwt.claim.sub = '${TMK7_USER_ID}';`);
    const saveRes = await db.query<{ save_dsr_rcas: number }>(
      `SELECT public.save_dsr_rcas('${tmk7StoreId}'::uuid, $1::jsonb)`,
      [JSON.stringify([{ order_id: 'ORD-DSR-1', rca: 'Customer Unavailable' }])]
    );
    expect(saveRes.rows[0].save_dsr_rcas).toBe(1);

    const rowRes = await db.query<{ dsr_rca: string | null; dsr_rca_updated_by: string | null }>(
      `SELECT dsr_rca, dsr_rca_updated_by FROM public.orders WHERE store_id = '${tmk7StoreId}' AND order_id = 'ORD-DSR-1'`
    );
    expect(rowRes.rows[0].dsr_rca).toBe('Customer Unavailable');
    expect(rowRes.rows[0].dsr_rca_updated_by).toBe(TMK7_USER_ID);

    const saveAddrRes = await db.query<{ save_dsr_rcas: number }>(
      `SELECT public.save_dsr_rcas('${tmk7StoreId}'::uuid, $1::jsonb)`,
      [JSON.stringify([{ order_id: 'ORD-DSR-1', rca: 'Incorrect/Incomplete Address' }])]
    );
    expect(saveAddrRes.rows[0].save_dsr_rcas).toBe(1);

    await expect(
      db.query(
        `SELECT public.save_dsr_rcas('${tmk7StoreId}'::uuid, $1::jsonb)`,
        [JSON.stringify([{ order_id: 'ORD-DSR-1', rca: 'Invalid DSR Reason' }])]
      )
    ).rejects.toThrow(/chk_orders_dsr_rca_valid/);

    await db.exec(`RESET ROLE; SET ROLE authenticated; SET request.jwt.claim.sub = '${TMB1_USER_ID}';`);
    await expect(
      db.query(
        `SELECT public.save_dsr_rcas('${tmk7StoreId}'::uuid, $1::jsonb)`,
        [JSON.stringify([{ order_id: 'ORD-DSR-1', rca: 'Wrong Location' }])]
      )
    ).rejects.toThrow(/Access denied/);

    await db.exec(`RESET ROLE;`);
  });

  it('clears all tagged shifts and attendance shift snapshots for TPE2 while keeping other stores untouched', async () => {
    const tpe2Res = await db.query<{ id: string }>(
      `INSERT INTO public.stores (store_code, store_name, external_store_id, timezone, is_active)
       VALUES ('TPE2', 'Ambegaon (TPE2)', '4298', 'Asia/Kolkata', true)
       ON CONFLICT (store_code) DO UPDATE SET store_name = EXCLUDED.store_name
       RETURNING id`
    );
    const tpe2StoreId = tpe2Res.rows[0].id;

    await db.exec(`
      INSERT INTO public.store_rider_shifts (
        store_id, rider_name, normalized_name, shift_type,
        slot1_start_hour, slot1_end_hour, slot2_start_hour, slot2_end_hour,
        total_planned_hours, onboarded_by
      )
      VALUES
        ('${tpe2StoreId}', 'TPE2 Rider Plain', 'tpe2 rider plain', 'Morning Shift', 6, 14, NULL, NULL, 8.0, NULL),
        ('${tpe2StoreId}', 'TPE2 Rider Meta', 'tpe2 rider meta', 'Split Shift', 10, 14, 18, 22, 8.0, 'Sunil'),
        ('${tmk7StoreId}', 'TMK7 Rider Keep', 'tmk7 rider keep', 'Evening Shift', 14, 22, NULL, NULL, 8.0, NULL);

      INSERT INTO public.store_rider_attendance (store_id, warehouse_id, attendance_date, rider_name, normalized_name, shift_type)
      VALUES
        ('${tpe2StoreId}', 'TPE2', '2026-11-25', 'TPE2 Rider Plain', 'tpe2 rider plain', 'Morning Shift'),
        ('${tmk7StoreId}', 'TMK7', '2026-11-25', 'TMK7 Rider Keep', 'tmk7 rider keep', 'Evening Shift');
    `);

    const clearSql = fs.readFileSync(
      path.join(MIGRATIONS_DIR, '20261125000001_clear_tpe2_rider_shifts.sql'),
      'utf8'
    );
    await db.exec(clearSql);

    const tpe2Shifts = await db.query<{
      normalized_name: string;
      shift_type: string;
      slot1_start_hour: number;
      slot1_end_hour: number;
      slot2_start_hour: number | null;
      slot2_end_hour: number | null;
      total_planned_hours: string;
      onboarded_by: string | null;
    }>(
      `SELECT normalized_name, shift_type, slot1_start_hour, slot1_end_hour, slot2_start_hour, slot2_end_hour, total_planned_hours::text, onboarded_by
       FROM public.store_rider_shifts WHERE store_id = '${tpe2StoreId}'`
    );
    expect(tpe2Shifts.rows).toEqual([
      {
        normalized_name: 'tpe2 rider meta',
        shift_type: 'UNASSIGNED',
        slot1_start_hour: 6,
        slot1_end_hour: 14,
        slot2_start_hour: null,
        slot2_end_hour: null,
        total_planned_hours: '0.0',
        onboarded_by: 'Sunil',
      },
    ]);

    const tpe2Attendance = await db.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM public.store_rider_attendance WHERE warehouse_id = 'TPE2'`
    );
    expect(tpe2Attendance.rows[0].cnt).toBe(0);

    const tmk7Shifts = await db.query<{ shift_type: string }>(
      `SELECT shift_type FROM public.store_rider_shifts
       WHERE store_id = '${tmk7StoreId}' AND normalized_name = 'tmk7 rider keep'`
    );
    expect(tmk7Shifts.rows).toEqual([{ shift_type: 'Evening Shift' }]);
  });

  it('aggregates bto_count (RTO_DELIVERED) and otp_breached_count per rider/date in get_rider_daily_performance RPC', async () => {
    const hash1 = 'c'.repeat(64);
    const hash2 = 'd'.repeat(64);
    const hash3 = 'e'.repeat(64);
    await db.exec(`
      INSERT INTO public.orders (
        store_id, source_store_name, order_created_at, status, rider_name, order_id,
        external_store_id, order_type, store_code, slot_hour, order_date,
        staging_to_pickup_minutes, s2p_minutes, distance_meters,
        actual_arrival_minutes, arrival_eta_minutes, otp_performance, otp_plus_3_performance,
        source_row_hash, raw_source_snapshot
      ) VALUES
        ('${tmk7StoreId}', 'TMK7', now(), 'RTO_DELIVERED', 'Ketan Jadhav', 'ORD-BTO-RPC-1',
         '4247', 'Actual', 'TMK7', 9, '2026-11-24',
         1.0, 1.0, 900, 0, 0, 'Not Applicable', 'Not Applicable', '${hash1}', '{}'::jsonb),
        ('${tmk7StoreId}', 'TMK7', now(), ' rto_delivered ', 'Ketan Jadhav*', 'ORD-BTO-RPC-2',
         '4247', 'Actual', 'TMK7', 11, '2026-11-24',
         1.5, 1.5, 1100, 0, 0, 'Not Applicable', 'Not Applicable', '${hash2}', '{}'::jsonb),
        ('${tmk7StoreId}', 'TMK7', now(), 'COMPLETED', 'Ketan Jadhav', 'ORD-BTO-RPC-3',
         '4247', 'Actual', 'TMK7', 12, '2026-11-24',
         0.8, 0.8, 1000, 14.0, 9.0, 'OTP Breached', 'OTP Breached', '${hash3}', '{}'::jsonb);
    `);

    await db.exec(`SET ROLE authenticated; SET request.jwt.claim.sub = '${TMK7_USER_ID}';`);
    const perfRes = await db.query<{
      rider_name: string;
      orders: string;
      hours: string;
      otp_breached_count: string;
      bto_count: string;
    }>(
      `SELECT rider_name, orders::text, hours::text, otp_breached_count::text, bto_count::text
       FROM public.get_rider_daily_performance('${tmk7StoreId}'::uuid, '2026-11-24', '2026-11-24')
       WHERE rider_name = 'Ketan Jadhav'`
    );
    expect(perfRes.rows).toEqual([
      {
        rider_name: 'Ketan Jadhav',
        orders: '3',
        hours: '3',
        otp_breached_count: '1',
        bto_count: '2',
      },
    ]);

    await db.exec(`RESET ROLE;`);
  });

  it('enforces Mobile OTP RBAC (Admin, multi-store SFM, single-store FM), allowlist check, and FM trigger', async () => {
    // 1. Frontend phone & role helpers
    expect(normalizeIndianPhone('8919219805')).toBe('+918919219805');
    expect(normalizeIndianPhone('+91 89192 19805')).toBe('+918919219805');
    expect(normalizeIndianPhone('08919219805')).toBe('+918919219805');
    expect(normalizeIndianPhone('12345')).toBeNull();
    expect(extractIndian10Digits('+91 89192 19805')).toBe('8919219805');
    expect(formatIndianPhoneDisplay('8919219805')).toBe('+91 89192 19805');
    expect(
      isSingleStoreLockedUser({
        user_id: 'u1',
        email: '+91 90000 00001',
        full_name: null,
        role: 'fm',
        store_id: tmk7StoreId,
        assigned_store_ids: [tmk7StoreId],
        assigned_stores: [],
        is_active: true,
      })
    ).toBe(true);
    expect(
      isSingleStoreLockedUser({
        user_id: 'u2',
        email: '+91 90000 00002',
        full_name: null,
        role: 'sfm',
        store_id: tmk7StoreId,
        assigned_store_ids: [tmk7StoreId, tmb1StoreId],
        assigned_stores: [],
        is_active: true,
      })
    ).toBe(false);
    expect(
      canViewTodayDashboard({
        user_id: 'u2',
        email: '+91 90000 00002',
        full_name: null,
        role: 'sfm',
        store_id: tmk7StoreId,
        assigned_store_ids: [tmk7StoreId, tmb1StoreId],
        assigned_stores: [],
        is_active: true,
      })
    ).toBe(true);
    expect(
      canViewTodayDashboard({
        user_id: 'u1',
        email: '+91 90000 00001',
        full_name: null,
        role: 'fm',
        store_id: tmk7StoreId,
        assigned_store_ids: [tmk7StoreId],
        assigned_stores: [],
        is_active: true,
      })
    ).toBe(false);

    // 2. Seed phone-based Admin (+918919219805), SFM (TMK7 + TMB1), and FM (TMK7 only)
    const PHONE_ADMIN_ID = '00000000-0000-4000-8000-000000000011';
    const PHONE_SFM_ID = '00000000-0000-4000-8000-000000000012';
    const PHONE_FM_ID = '00000000-0000-4000-8000-000000000013';

    const tpe2Row = await db.query<{ id: string }>(
      `SELECT id FROM public.stores WHERE store_code = 'TPE2' LIMIT 1`
    );
    const tpe2StoreId = tpe2Row.rows[0].id;

    await db.exec(`
      INSERT INTO auth.users (id, email) VALUES
        ('${PHONE_ADMIN_ID}', NULL),
        ('${PHONE_SFM_ID}', NULL),
        ('${PHONE_FM_ID}', NULL)
      ON CONFLICT (id) DO NOTHING;
    `);

    await db.query(
      `SELECT public.sync_portal_user_access($1::uuid, '+918919219805', 'Primary Admin', 'admin', ARRAY[]::uuid[], true, $1::uuid)`,
      [PHONE_ADMIN_ID]
    );
    await db.query(
      `SELECT public.sync_portal_user_access($1::uuid, '9876543211', 'Pune SFM', 'sfm', ARRAY[$2::uuid, $3::uuid], true, $4::uuid)`,
      [PHONE_SFM_ID, tmk7StoreId, tmb1StoreId, PHONE_ADMIN_ID]
    );
    await db.query(
      `SELECT public.sync_portal_user_access($1::uuid, '9876543212', 'Narhe FM', 'fm', ARRAY[$2::uuid], true, $3::uuid)`,
      [PHONE_FM_ID, tmk7StoreId, PHONE_ADMIN_ID]
    );

    // 3. FM single-store enforcement via sync_portal_user_access AND raw trigger
    await expect(
      db.query(
        `SELECT public.sync_portal_user_access($1::uuid, '9876543212', 'Narhe FM', 'fm', ARRAY[$2::uuid, $3::uuid], true, $4::uuid)`,
        [PHONE_FM_ID, tmk7StoreId, tmb1StoreId, PHONE_ADMIN_ID]
      )
    ).rejects.toThrow(/FM role requires exactly 1 active store/);

    await expect(
      db.query(
        `INSERT INTO public.portal_user_stores (user_id, store_id) VALUES ($1::uuid, $2::uuid)`,
        [PHONE_FM_ID, tmb1StoreId]
      )
    ).rejects.toThrow(/FM users can only be tagged to a single store/);

    // 4. Verify RLS scoping on public.stores for Admin, SFM, and FM
    await db.exec(`SET ROLE authenticated;`);

    await db.exec(`SET request.jwt.claim.sub = '${PHONE_ADMIN_ID}';`);
    const phoneAdminStores = await db.query<{ store_code: string }>(
      `SELECT store_code FROM public.stores ORDER BY store_code`
    );
    expect(phoneAdminStores.rows.map((r) => r.store_code)).toEqual(['TMB1', 'TMK7', 'TPE2']);
    const isPhoneAdmin = await db.query<{ is_admin: boolean }>(
      `SELECT public.is_active_admin() AS is_admin`
    );
    expect(isPhoneAdmin.rows[0].is_admin).toBe(true);

    await db.exec(`SET request.jwt.claim.sub = '${PHONE_SFM_ID}';`);
    const sfmStores = await db.query<{ store_code: string }>(
      `SELECT store_code FROM public.stores ORDER BY store_code`
    );
    expect(sfmStores.rows.map((r) => r.store_code)).toEqual(['TMB1', 'TMK7']);
    const sfmAccessTpe2 = await db.query<{ has_access: boolean }>(
      `SELECT public.has_store_access('${tpe2StoreId}'::uuid) AS has_access`
    );
    expect(sfmAccessTpe2.rows[0].has_access).toBe(false);

    await db.exec(`SET request.jwt.claim.sub = '${PHONE_FM_ID}';`);
    const fmStores = await db.query<{ store_code: string }>(
      `SELECT store_code FROM public.stores ORDER BY store_code`
    );
    expect(fmStores.rows.map((r) => r.store_code)).toEqual(['TMK7']);

    await db.exec(`RESET ROLE;`);

    // 5. Verify Pre-OTP allowlist gate (check_phone_login_allowed)
    const allowedAdmin = await db.query<{ res: { allowed: boolean; code: string; phone: string } }>(
      `SELECT public.check_phone_login_allowed('8919219805') AS res`
    );
    expect(allowedAdmin.rows[0].res).toEqual({
      allowed: true,
      code: 'ALLOWED',
      phone: '+918919219805',
    });

    const unregRes = await db.query<{ res: { allowed: boolean; code: string } }>(
      `SELECT public.check_phone_login_allowed('9000099999') AS res`
    );
    expect(unregRes.rows[0].res.allowed).toBe(false);
    expect(unregRes.rows[0].res.code).toBe('NOT_REGISTERED');

    // Deactivate FM and verify check_phone_login_allowed blocks OTP
    await db.exec(`UPDATE public.portal_users SET is_active = false WHERE user_id = '${PHONE_FM_ID}';`);
    const inactiveRes = await db.query<{ res: { allowed: boolean; code: string } }>(
      `SELECT public.check_phone_login_allowed('9876543212') AS res`
    );
    expect(inactiveRes.rows[0].res.allowed).toBe(false);
    expect(inactiveRes.rows[0].res.code).toBe('INACTIVE');

    // 6. Verify atomic SFM -> FM role demotion cleanly switches from 2 stores to 1 store
    await db.query(
      `SELECT public.sync_portal_user_access($1::uuid, '9876543211', 'Pune FM Now', 'fm', ARRAY[$2::uuid], true, $3::uuid)`,
      [PHONE_SFM_ID, tpe2StoreId, PHONE_ADMIN_ID]
    );
    await db.exec(`SET ROLE authenticated; SET request.jwt.claim.sub = '${PHONE_SFM_ID}';`);
    const demotedStores = await db.query<{ store_code: string }>(
      `SELECT store_code FROM public.stores ORDER BY store_code`
    );
    expect(demotedStores.rows.map((r) => r.store_code)).toEqual(['TPE2']);
    await db.exec(`RESET ROLE;`);
  });

  it('uses InitPlan RLS on orders and single-pass analytics RPCs with strict store scoping', async () => {
    await db.exec(`SET ROLE authenticated;`);

    // 1. Verify EXPLAIN on public.orders uses InitPlan (zero per-row has_store_access calls)
    await db.exec(`SET request.jwt.claim.sub = '${TMK7_USER_ID}';`);
    const planRes = await db.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN SELECT order_id FROM public.orders WHERE store_id = '${tmk7StoreId}'`
    );
    const planText = planRes.rows.map((r) => r['QUERY PLAN']).join('\n');
    expect(planText).toContain('InitPlan');
    expect(planText).not.toContain('has_store_access');

    // 2. Verify get_s2p_otp_slot_metrics returns metrics for authorized store and empty for unauthorized store
    const tmk7Metrics = await db.query<{ orders_count: string; period_distinct_riders: string }>(
      `SELECT orders_count, period_distinct_riders
       FROM public.get_s2p_otp_slot_metrics($1::uuid, '2026-10-01'::date, '2026-10-31'::date)`,
      [tmk7StoreId]
    );
    expect(tmk7Metrics.rows.length).toBeGreaterThan(0);
    expect(Number(tmk7Metrics.rows[0].orders_count)).toBeGreaterThan(0);

    const forbiddenMetrics = await db.query<{ orders_count: string }>(
      `SELECT orders_count
       FROM public.get_s2p_otp_slot_metrics($1::uuid, '2026-10-01'::date, '2026-10-31'::date)`,
      [tmb1StoreId]
    );
    expect(forbiddenMetrics.rows).toHaveLength(0);

    // 3. Verify get_rider_daily_performance and get_store_riders_first_dates enforce store scoping
    const tmk7Riders = await db.query<{ rider_name: string; orders: string }>(
      `SELECT rider_name, orders
       FROM public.get_rider_daily_performance($1::uuid, '2026-10-01'::date, '2026-10-31'::date)`,
      [tmk7StoreId]
    );
    expect(tmk7Riders.rows.length).toBeGreaterThan(0);

    const forbiddenRiders = await db.query<{ rider_name: string }>(
      `SELECT rider_name
       FROM public.get_rider_daily_performance($1::uuid, '2026-10-01'::date, '2026-10-31'::date)`,
      [tmb1StoreId]
    );
    expect(forbiddenRiders.rows).toHaveLength(0);

    const firstDates = await db.query<{ rider_name: string; total_orders: string }>(
      `SELECT rider_name, total_orders FROM public.get_store_riders_first_dates($1::uuid)`,
      [tmk7StoreId]
    );
    expect(firstDates.rows.length).toBeGreaterThan(0);

    const forbiddenFirstDates = await db.query<{ rider_name: string }>(
      `SELECT rider_name FROM public.get_store_riders_first_dates($1::uuid)`,
      [tmb1StoreId]
    );
    expect(forbiddenFirstDates.rows).toHaveLength(0);

    await db.exec(`RESET ROLE;`);
  });

  it('persists OTP & DSR RCA remarks and voice-note paths while enforcing store prefix & 30-day cleanup', async () => {
    // Find an existing TMK7 order row from earlier ingestion test
    const ordRes = await db.query<{ order_id: string }>(
      `SELECT order_id FROM public.orders WHERE store_id = $1::uuid LIMIT 1`,
      [tmk7StoreId]
    );
    expect(ordRes.rows.length).toBe(1);
    const targetOrderId = ordRes.rows[0].order_id;

    await db.exec(`SET ROLE authenticated; SET request.jwt.claim.sub = '${TMK7_USER_ID}';`);

    const validOtpVoicePath = `${tmk7StoreId}/2026-10-19/otp_${targetOrderId}_1001.mp4`;
    const otpSaveRes = await db.query<{ updated: number }>(
      `SELECT public.save_otp_breach_rcas($1::uuid, $2::jsonb) AS updated`,
      [
        tmk7StoreId,
        JSON.stringify([
          {
            order_id: targetOrderId,
            rca: 'Traffic Issue',
            remarks: 'Traffic near Wakad bridge',
            voice_note_path: validOtpVoicePath,
          },
        ]),
      ]
    );
    expect(otpSaveRes.rows[0].updated).toBe(1);

    const validDsrVoicePath = `${tmk7StoreId}/2026-10-19/dsr_${targetOrderId}_1002.mp4`;
    const dsrSaveRes = await db.query<{ updated: number }>(
      `SELECT public.save_dsr_rcas($1::uuid, $2::jsonb) AS updated`,
      [
        tmk7StoreId,
        JSON.stringify([
          {
            order_id: targetOrderId,
            rca: 'Wrong Location',
            remarks: 'Map pin 2km away from society gate',
            voice_note_path: validDsrVoicePath,
          },
        ]),
      ]
    );
    expect(dsrSaveRes.rows[0].updated).toBe(1);

    const verifyRow = await db.query<{
      otp_breach_rca: string;
      otp_breach_remarks: string;
      otp_breach_voice_note_path: string;
      dsr_rca: string;
      dsr_remarks: string;
      dsr_voice_note_path: string;
    }>(
      `SELECT otp_breach_rca, otp_breach_remarks, otp_breach_voice_note_path,
              dsr_rca, dsr_remarks, dsr_voice_note_path
       FROM public.orders
       WHERE store_id = $1::uuid AND order_id = $2`,
      [tmk7StoreId, targetOrderId]
    );
    expect(verifyRow.rows[0]).toEqual({
      otp_breach_rca: 'Traffic Issue',
      otp_breach_remarks: 'Traffic near Wakad bridge',
      otp_breach_voice_note_path: validOtpVoicePath,
      dsr_rca: 'Wrong Location',
      dsr_remarks: 'Map pin 2km away from society gate',
      dsr_voice_note_path: validDsrVoicePath,
    });

    // Reject cross-store voice_note_path tampering
    await expect(
      db.query(`SELECT public.save_otp_breach_rcas($1::uuid, $2::jsonb)`, [
        tmk7StoreId,
        JSON.stringify([
          {
            order_id: targetOrderId,
            rca: 'Traffic Issue',
            voice_note_path: `${tmb1StoreId}/2026-10-19/otp_tampered.mp4`,
          },
        ]),
      ])
    ).rejects.toThrow(/Invalid voice_note_path/);

    await expect(
      db.query(`SELECT public.save_dsr_rcas($1::uuid, $2::jsonb)`, [
        tmk7StoreId,
        JSON.stringify([
          {
            order_id: targetOrderId,
            rca: 'Wrong Location',
            voice_note_path: `${tmb1StoreId}/2026-10-19/dsr_tampered.mp4`,
          },
        ]),
      ])
    ).rejects.toThrow(/Invalid voice_note_path/);

    await db.exec(`RESET ROLE;`);

    // Verify 30-day cleanup RPC returns deleted_voice_notes field cleanly
    const cleanupRes = await db.query<{ res: { deleted_voice_notes: number } }>(
      `SELECT public.cleanup_old_orders(3650) AS res`
    );
    expect(cleanupRes.rows[0].res.deleted_voice_notes).toBe(0);
  });

  it('aggregates Plan vs Actual Audit rider slots and order dates via lightweight scoped RPCs', async () => {
    await db.exec(`SET ROLE authenticated; SET request.jwt.claim.sub = '${TMK7_USER_ID}';`);

    const datesRes = await db.query<{ order_date: string }>(
      `SELECT order_date::text FROM public.get_store_order_dates($1::uuid)`,
      [tmk7StoreId]
    );
    expect(datesRes.rows.length).toBeGreaterThan(0);

    const sampleDate = datesRes.rows[0].order_date;
    const slotsRes = await db.query<{ rider_name: string; slot_hour: number; order_count: string }>(
      `SELECT rider_name, slot_hour, order_count
       FROM public.get_plan_vs_actual_rider_slots($1::uuid, $2::date)`,
      [tmk7StoreId, sampleDate]
    );
    expect(slotsRes.rows.length).toBeGreaterThan(0);
    expect(Number(slotsRes.rows[0].order_count)).toBeGreaterThan(0);

    // Unauthorized store returns 0 rows
    const forbiddenDates = await db.query<{ order_date: string }>(
      `SELECT order_date::text FROM public.get_store_order_dates($1::uuid)`,
      [tmb1StoreId]
    );
    expect(forbiddenDates.rows).toHaveLength(0);

    const forbiddenSlots = await db.query<{ rider_name: string }>(
      `SELECT rider_name FROM public.get_plan_vs_actual_rider_slots($1::uuid, $2::date)`,
      [tmb1StoreId, sampleDate]
    );
    expect(forbiddenSlots.rows).toHaveLength(0);

    await db.exec(`RESET ROLE;`);
  });
});
