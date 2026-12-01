-- 036_summary_reused_ids_and_sweeper_rows.sql
--
-- Two billing fixes to the session rollups, found reconciling GLP
-- *147*03# November 2026 against the application's own counts.
--
-- A) Stop billing two separate USSD sessions as one when the MNO reuses
--    a session id.
--
-- Every session count so far keyed on (day, operator, session_id) and
-- billed MAX(ts) - MIN(ts). Vodacom reuses session ids: on 2026-11-07
-- id 1674411022 was dialled at 01:01 (17s) and again at 16:46 (43s).
-- The rollup saw ONE session of 56,729s and billed 2,837 units instead
-- of 2 -- 2,836 of the 7,562 units the gateway billed above the
-- application's own count that day (GLP *147*03#, Vodacom).
--
-- The fix: within a (operator, session_id), a gap of more than
-- 300 seconds between consecutive legs starts a NEW session. No
-- network keeps a USSD session open through 5 minutes of silence
-- (Vodacom's session TTL is 60s; its late cancel / timeout notices
-- arrive within ~80s of the last leg and stay in their session).
--
-- B) Bill an abandoned session to the NETWORK's timeout, not to our
--    sweeper's.
--
-- A subscriber who gets a menu and walks away is billed by the MNO from
-- the start until the network's own session timeout (it waited for
-- input all that time). Vodacom and Halotel send a notice at that
-- timeout -- a real leg, billed as such. Tigo (Yas) and Airtel send
-- nothing, so the gateway's session-expiry sweeper (db/032,
-- app/main.py) declares the session dead and logs a row
-- (handler_response_text 'system_session_termination') at SWEEP time.
-- That time is our idle threshold (deliberately ABOVE the network
-- timeout, e.g. Vodacom 75s vs 60s, Tigo 130s) plus up to one sweep
-- interval -- systematically later than the network's end.
--
-- New: operators.network_timeout_secs, the network's own session
-- timeout (how long it waits for user input). When set, a sweeper row
-- counts as ending the session at
--     LEAST(its own ts, previous leg's ts + network_timeout_secs)
-- When empty (the default, and every operator until it is calibrated)
-- the sweeper row's own time is used -- exactly the previous behaviour,
-- so nothing is billed less until a timeout is configured. Calibrate a
-- value against the MNO's invoice for a past month (rebuild that month
-- with candidate values on a copy, pick the one that reproduces it).
--
-- Applies to:
--   * refresh_daily_session_summary()  (the billed daily rollup)
--   * today_session_summary_mv         (today, same numbers)
-- The dashboard's live Sessions page and its billable totals
-- (dashboard/src/lib/reports.ts) use the same rules.
--
-- Unchanged on purpose:
--   * The day is still ts::date per leg (a session crossing midnight
--     counts on both days, as before).
--   * The reuse gap (A) is measured on the logged times.
--   * db/033's duplicate rule still looks at the whole
--     (day, operator, session_id): a stray shortcode-less notice is
--     dropped when the id is attributed anywhere that day, even if it
--     arrived more than 300s after the session it belongs to.
--
-- NOT rebuilt here: this migration does not touch existing rollup
-- rows. Rebuild a month that has NOT been billed yet explicitly, e.g.
--     SELECT refresh_daily_session_summary('2026-11-01', '2026-11-30');
-- Billed months stay as they are unless a rebuild is intended.

ALTER TABLE operators
    ADD COLUMN IF NOT EXISTS network_timeout_secs INTEGER
        CHECK (network_timeout_secs IS NULL OR network_timeout_secs BETWEEN 1 AND 600);

COMMENT ON COLUMN operators.network_timeout_secs IS
    'The network''s own USSD session timeout (s). An idle session ended by '
    'the gateway sweeper is billed to last leg + this, capped at the sweep '
    'time. NULL = bill to the sweep time (db/036).';

-- ---------------------------------------------------------------------------
-- 1) Daily rollup function.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION refresh_daily_session_summary(
    start_date DATE,
    end_date   DATE
) RETURNS bigint
LANGUAGE plpgsql
AS $$
DECLARE
    inserted bigint := 0;
BEGIN
    IF start_date IS NULL OR end_date IS NULL OR end_date < start_date THEN
        RAISE EXCEPTION 'invalid window: start=% end=%', start_date, end_date;
    END IF;

    DELETE FROM daily_session_summary
     WHERE date >= start_date AND date <= end_date;

    WITH legs AS (
        SELECT
            l.ts, l.operator_id, l.shortcode_id, l.session_id, l.error_class,
            -- A) 1 when this leg comes more than 300s after the previous
            -- leg of the same id: a reused id, i.e. a new session.
            CASE WHEN l.ts - LAG(l.ts) OVER w > interval '300 seconds'
                 THEN 1 ELSE 0 END AS new_session,
            -- B) the time this leg counts for billing. A sweeper row
            -- ends the session at the network's timeout when known.
            CASE WHEN l.handler_response_text = 'system_session_termination'
                      AND o.network_timeout_secs IS NOT NULL
                 THEN LEAST(l.ts, LAG(l.ts) OVER w
                                  + make_interval(secs => o.network_timeout_secs))
                 ELSE l.ts END AS bill_ts
          FROM ussd_session_logs l
          JOIN operators o ON o.id = l.operator_id
         WHERE l.ts >= start_date::timestamptz
           AND l.ts <  (end_date + 1)::timestamptz
        WINDOW w AS (PARTITION BY l.operator_id, l.session_id ORDER BY l.ts)
    ),
    numbered AS (
        SELECT lg.*,
               SUM(lg.new_session) OVER (
                   PARTITION BY lg.operator_id, lg.session_id ORDER BY lg.ts
                   ROWS UNBOUNDED PRECEDING) AS visit
          FROM legs lg
    ),
    per_group AS (
        SELECT
            n.ts::date                       AS d,
            n.operator_id,
            COALESCE(n.shortcode_id, 0)      AS shortcode_id,
            n.session_id,
            n.visit,
            MIN(n.bill_ts)                   AS first_ts,
            MAX(n.bill_ts)                   AS last_ts,
            COUNT(*)                         AS legs_in_session,
            BOOL_OR(n.error_class IS NOT NULL) AS had_error
          FROM numbered n
         GROUP BY 1, 2, 3, 4, 5
    ),
    per_session AS (
        SELECT pg.*,
               BOOL_OR(pg.shortcode_id <> 0)
                   OVER (PARTITION BY pg.d, pg.operator_id, pg.session_id) AS attributed
          FROM per_group pg
    )
    INSERT INTO daily_session_summary
        (date, operator_id, shortcode_id, sessions, legs, errors, billable_units)
    SELECT
        ps.d,
        ps.operator_id,
        ps.shortcode_id,
        COUNT(*)::bigint                                AS sessions,
        SUM(ps.legs_in_session)::bigint                 AS legs,
        COUNT(*) FILTER (WHERE ps.had_error)::bigint    AS errors,
        SUM(
            CASE WHEN o.billable_window_secs IS NOT NULL
                 THEN GREATEST(1,
                        CEIL(
                            CEIL(EXTRACT(EPOCH FROM (ps.last_ts - ps.first_ts)))::float8
                            / o.billable_window_secs::float8
                        )
                      )::int
                 ELSE 1   -- per-leg MNO: 1 unit per session
            END
        )::bigint                                       AS billable_units
      FROM per_session ps
      JOIN operators   o ON o.id = ps.operator_id
     WHERE ps.shortcode_id <> 0 OR NOT ps.attributed
     GROUP BY 1, 2, 3;

    GET DIAGNOSTICS inserted = ROW_COUNT;
    RETURN inserted;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2) Today MV -- same rules. Drop + recreate as db/033 does; today is not
--    billed yet, so repopulating it is not a rebuild of billed data.
-- ---------------------------------------------------------------------------
DROP MATERIALIZED VIEW IF EXISTS today_session_summary_mv;

CREATE MATERIALIZED VIEW today_session_summary_mv AS
WITH legs AS (
    SELECT
        l.ts, l.operator_id, l.shortcode_id, l.session_id, l.error_class,
        CASE WHEN l.ts - LAG(l.ts) OVER w > interval '300 seconds'
             THEN 1 ELSE 0 END AS new_session,
        CASE WHEN l.handler_response_text = 'system_session_termination'
                  AND o.network_timeout_secs IS NOT NULL
             THEN LEAST(l.ts, LAG(l.ts) OVER w
                              + make_interval(secs => o.network_timeout_secs))
             ELSE l.ts END AS bill_ts
      FROM ussd_session_logs l
      JOIN operators o ON o.id = l.operator_id
     WHERE (l.ts AT TIME ZONE 'Africa/Nairobi')::date
           = (now() AT TIME ZONE 'Africa/Nairobi')::date
    WINDOW w AS (PARTITION BY l.operator_id, l.session_id ORDER BY l.ts)
),
numbered AS (
    SELECT lg.*,
           SUM(lg.new_session) OVER (
               PARTITION BY lg.operator_id, lg.session_id ORDER BY lg.ts
               ROWS UNBOUNDED PRECEDING) AS visit
      FROM legs lg
),
per_group AS (
    SELECT
        (n.ts AT TIME ZONE 'Africa/Nairobi')::date AS date,
        n.operator_id,
        COALESCE(n.shortcode_id, 0) AS shortcode_id,
        n.session_id,
        n.visit,
        MIN(n.bill_ts) AS first_ts,
        MAX(n.bill_ts) AS last_ts,
        COUNT(*) AS legs_in_session,
        BOOL_OR(n.error_class IS NOT NULL) AS had_error
      FROM numbered n
     GROUP BY 1, 2, 3, 4, 5
),
per_session AS (
    SELECT pg.*,
           BOOL_OR(pg.shortcode_id <> 0)
               OVER (PARTITION BY pg.date, pg.operator_id, pg.session_id) AS attributed
      FROM per_group pg
)
SELECT
    ps.date,
    ps.operator_id,
    ps.shortcode_id,
    COUNT(*)::bigint                                AS sessions,
    SUM(ps.legs_in_session)::bigint                 AS legs,
    COUNT(*) FILTER (WHERE ps.had_error)::bigint    AS errors,
    SUM(
        CASE WHEN o.billable_window_secs IS NOT NULL
             THEN GREATEST(
                    1,
                    CEIL(
                      CEIL(EXTRACT(EPOCH FROM (ps.last_ts - ps.first_ts)))::float8
                      / o.billable_window_secs::float8
                    )
                  )::int
             ELSE 1   -- per-leg MNO: 1 unit per session
        END
    )::bigint                                       AS billable_units
  FROM per_session ps
  JOIN operators   o ON o.id = ps.operator_id
 WHERE ps.shortcode_id <> 0 OR NOT ps.attributed
 GROUP BY 1, 2, 3
WITH NO DATA;

CREATE UNIQUE INDEX IF NOT EXISTS uniq_today_session_summary_mv
    ON today_session_summary_mv (date, operator_id, shortcode_id);
CREATE INDEX IF NOT EXISTS idx_today_mv_operator
    ON today_session_summary_mv (operator_id);
CREATE INDEX IF NOT EXISTS idx_today_mv_shortcode
    ON today_session_summary_mv (shortcode_id);

REFRESH MATERIALIZED VIEW today_session_summary_mv;
