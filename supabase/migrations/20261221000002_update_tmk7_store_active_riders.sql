-- ==============================================================================
-- Migration: 20261221000002_update_tmk7_store_active_riders.sql
-- Purpose:   Replace public.store_active_riders roster for TMK7 with the
--            latest 30-rider CSV snapshot and log upload metadata.
-- ==============================================================================

BEGIN;

DO $$
DECLARE
  v_store_id UUID;
  v_now TIMESTAMPTZ := now();
  v_deleted INTEGER := 0;
  v_inserted INTEGER := 0;
BEGIN
  SELECT id INTO v_store_id
  FROM public.stores
  WHERE UPPER(TRIM(store_code)) = 'TMK7'
  LIMIT 1;

  IF v_store_id IS NULL THEN
    RAISE NOTICE 'TMK7 store not found in public.stores; skipping store_active_riders update.';
    RETURN;
  END IF;

  DELETE FROM public.store_active_riders
  WHERE store_id = v_store_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  INSERT INTO public.store_active_riders (
    store_id,
    rider_name,
    normalized_name,
    phone,
    online_status,
    eligibility,
    attendance,
    source_store_code,
    uploaded_at,
    updated_at
  )
  VALUES
      (v_store_id, 'Ganesh shekokar', 'ganesh shekokar', '7219641472', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'Karan Arjun Gavhande', 'karan arjun gavhande', '8080695858', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'Ganesh shankar pawar', 'ganesh shankar pawar', '9623721484', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'AYUSH CHAVAN', 'ayush chavan', '9373943058', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'UTTAM KADAM', 'uttam kadam', '7666870350', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'Anuj Mahendra Belapurkar', 'anuj mahendra belapurkar', '9028305793', 'Online', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'SADHANA MAURYA', 'sadhana maurya', '8766924862', 'Online', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'YUVRAJ CHAVAN', 'yuvraj chavan', '9370479287', 'Online', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'GORAKH MALI', 'gorakh mali', '9284726346', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'Savidhan Daganand Rase', 'savidhan daganand rase', '7755953226', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'KARTIK CHAVAN', 'kartik chavan', '9373455836', 'Online', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'Kunal dinesh rajawal', 'kunal dinesh rajawal', '7249165636', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'Niraj sanjay gavade', 'niraj sanjay gavade', '7887823861', 'Online', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'HEMANT DHOTRE', 'hemant dhotre', '8380837650', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'ABHINANDAN RATHOD', 'abhinandan rathod', '8885325861', 'Online', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'ABHISHEK RATHOD', 'abhishek rathod', '7350987785', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'ANIKET CHAVAN', 'aniket chavan', '8904626199', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'DURGADAS SHINDE', 'durgadas shinde', '9284165260', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'DNYANESHWAR KHUTWAD', 'dnyaneshwar khutwad', '9881493889', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'AAYUSH DHUMAL', 'aayush dhumal', '9112118839', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'SAGAR PANDIT', 'sagar pandit', '9738700900', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'Gotmukle Rohit Pralhad', 'gotmukle rohit pralhad', '8788074423', 'Online', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'AYUSH GHADGE', 'ayush ghadge', '7972688775', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'NILAMBARI SONAWANE', 'nilambari sonawane', '9226146277', 'Online', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'PUSHKAR CHAVAN', 'pushkar chavan', '8459780284', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'OMRAJE BHALEKAR', 'omraje bhalekar', '8180053270', 'Online', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'VIJAY HINDOLE', 'vijay hindole', '8265016138', 'Online', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'KUNDAN KUDKAR', 'kundan kudkar', '9890738988', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'VAISHNAV KADAM', 'vaishnav kadam', '7350713791', 'Online', 'Eligible', 'NA', 'TMK7', v_now, v_now),
      (v_store_id, 'akanksha kasare', 'akanksha kasare', '7709660118', 'Offline', 'Eligible', 'NA', 'TMK7', v_now, v_now);
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  INSERT INTO public.store_rider_roster_uploads (
    store_id,
    filename,
    total_riders,
    uploaded_at,
    uploaded_by
  )
  VALUES (
    v_store_id,
    'TMK7_active_riders_2026-12-21.csv',
    v_inserted,
    v_now,
    'Admin'
  );

  RAISE NOTICE 'Updated TMK7 (store_id=%) store_active_riders: deleted %, inserted % riders.', v_store_id, v_deleted, v_inserted;
END $$;

COMMIT;
