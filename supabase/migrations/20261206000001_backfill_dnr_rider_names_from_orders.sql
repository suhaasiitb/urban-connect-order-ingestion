-- ==============================================================================
-- Migration: 20261206000001_backfill_dnr_rider_names_from_orders.sql
-- Purpose:   Backfill rider_name and normalized_name on public.store_dnr_records
--            for DNR rows uploaded without a Ride Name (or while orders lookup
--            failed due to missing store_code column), matching via order_id
--            against public.orders + public.stores.
-- ==============================================================================

BEGIN;

UPDATE public.store_dnr_records d
SET
  rider_name = matched.clean_rider_name,
  normalized_name = LOWER(REGEXP_REPLACE(matched.clean_rider_name, '\s+', ' ', 'g'))
FROM (
  SELECT DISTINCT ON (d2.id)
    d2.id AS dnr_id,
    TRIM(REGEXP_REPLACE(o.rider_name, '\*+', '', 'g')) AS clean_rider_name
  FROM public.store_dnr_records d2
  JOIN public.orders o
    ON o.order_id IN (
      TRIM(d2.order_id),
      REGEXP_REPLACE(TRIM(d2.order_id), '^QC_', '', 'i'),
      'QC_' || REGEXP_REPLACE(TRIM(d2.order_id), '^QC_', '', 'i')
    )
  LEFT JOIN public.stores s
    ON s.id = o.store_id
  WHERE (
      d2.rider_name IS NULL
      OR TRIM(d2.rider_name) = ''
      OR LOWER(TRIM(d2.rider_name)) = 'unassigned rider'
      OR d2.rider_name ~* '^rider\s*\(\s*dp:'
      OR LOWER(COALESCE(d2.normalized_name, '')) LIKE 'dp:%'
    )
    AND o.rider_name IS NOT NULL
    AND TRIM(REGEXP_REPLACE(o.rider_name, '\*+', '', 'g')) <> ''
    AND TRIM(REGEXP_REPLACE(o.rider_name, '\*+', '', 'g')) <> '-'
  ORDER BY
    d2.id,
    (UPPER(TRIM(COALESCE(s.store_code, ''))) = UPPER(TRIM(COALESCE(d2.site_code, '')))) DESC,
    o.order_date DESC
) matched
WHERE d.id = matched.dnr_id;

COMMIT;
