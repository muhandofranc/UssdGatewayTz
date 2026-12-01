-- calibrate_network_timeout.sql -- READ-ONLY.
--
-- Find a network's USSD session timeout (operators.network_timeout_secs,
-- db/036) by matching the MNO's invoice. For each candidate timeout it
-- computes what one shortcode's sessions and billable units WOULD be
-- over a date range. Pick the row whose units match the invoice, set
-- that value on the dashboard's Operators page, then rebuild the
-- unbilled days.
--
-- Changes nothing: one SELECT, no writes; nothing is shown to clients.
-- It reads every leg of the network for the range (shortcode legs and
-- shortcode-less notices), so run it off-peak (not 18:00-22:00 EAT).
--
-- Run on the database host (Postgres runs there, not in a container):
--
--   sudo -u postgres psql -d ussd_gateway_tz \
--        -v operator=tigo -v shortcode='*147*03#' \
--        -v from=2026-11-01 -v to=2026-11-30 \
--        -f calibrate_network_timeout.sql
--
--   operator   tigo (Yas) | airtel | vodacom | halotel   (operators.name)
--   shortcode  the code as on the dashboard, e.g. *147*03#
--   from, to   first and last DAY, inclusive, Tanzania time (EAT)
--
-- Rows: `timeout_secs` empty = the current rule (an abandoned session
-- is billed to the gateway sweeper's time). The others: billed to last
-- leg + that timeout, never past the sweep -- what db/036 does once the
-- timeout is set. `abandoned_sessions` = sessions the sweeper ended
-- (no end from the network); only they change between rows.
--
-- Same counting as the billed rollup (db/036): a reused session id
-- more than 300s apart is two sessions, and a session crossing midnight
-- counts on both days. The empty row matches the dashboard Summary
-- once the range has been rebuilt with db/036 (before that, the
-- Summary still holds the old count).

\set ON_ERROR_STOP on
SET statement_timeout = '5min';

WITH params AS (
    SELECT o.id AS op_id, o.billable_window_secs AS win, s.id AS sc_id,
           (:'from'::date)::timestamp     AT TIME ZONE 'Africa/Dar_es_Salaam' AS t0,
           (:'to'::date + 1)::timestamp   AT TIME ZONE 'Africa/Dar_es_Salaam' AS t1
      FROM operators o
      JOIN shortcodes s ON s.operator_id = o.id AND s.code = :'shortcode'
     WHERE o.name = :'operator'
),
legs AS (
    SELECT l.ts, l.session_id, l.shortcode_id,
           l.handler_response_text = 'system_session_termination' AS sweep,
           LAG(l.ts) OVER w AS prev_ts,
           CASE WHEN l.ts - LAG(l.ts) OVER w > interval '300 seconds'
                THEN 1 ELSE 0 END AS new_session
      FROM ussd_session_logs l
      JOIN params p ON l.operator_id = p.op_id
     WHERE l.ts >= p.t0 AND l.ts < p.t1
       -- the shortcode's legs, plus shortcode-less notices (as the rollup
       -- sees them: they sit between a session's legs)
       AND (l.shortcode_id = p.sc_id OR l.shortcode_id IS NULL)
    WINDOW w AS (PARTITION BY l.session_id ORDER BY l.ts)
),
numbered AS (
    SELECT lg.*,
           SUM(lg.new_session) OVER (PARTITION BY lg.session_id ORDER BY lg.ts
                                     ROWS UNBOUNDED PRECEDING) AS visit
      FROM legs lg
),
sessions AS (
    -- one row per (day, session) of the shortcode, as the rollup groups
    SELECT n.ts::date AS d, n.session_id, n.visit,
           MIN(n.ts)                                AS first_ts,
           MAX(n.ts) FILTER (WHERE NOT n.sweep)     AS last_leg_ts,
           MAX(n.ts) FILTER (WHERE n.sweep)         AS sweep_ts,
           MAX(n.prev_ts) FILTER (WHERE n.sweep)    AS before_sweep_ts
      FROM numbered n, params p
     WHERE n.shortcode_id = p.sc_id
     GROUP BY 1, 2, 3
),
candidates(timeout_secs) AS (
    VALUES (NULL::int), (30), (45), (60), (75), (90), (120), (150)
),
billed AS (
    SELECT c.timeout_secs, s.sweep_ts IS NOT NULL AS abandoned,
           GREATEST(
             COALESCE(s.last_leg_ts, s.first_ts),
             CASE WHEN s.sweep_ts IS NULL THEN s.first_ts
                  WHEN c.timeout_secs IS NULL THEN s.sweep_ts
                  ELSE LEAST(s.sweep_ts,
                             s.before_sweep_ts + make_interval(secs => c.timeout_secs))
             END) - s.first_ts AS dur
      FROM sessions s CROSS JOIN candidates c
)
SELECT b.timeout_secs,
       COUNT(*)                                 AS sessions,
       COUNT(*) FILTER (WHERE b.abandoned)      AS abandoned_sessions,
       SUM(CASE WHEN p.win IS NULL THEN 1
                ELSE GREATEST(1, CEIL(CEIL(EXTRACT(EPOCH FROM b.dur))::float8
                                      / p.win::float8))::int
           END)                                 AS billable_units,
       p.win                                    AS billing_window_secs
  FROM billed b, params p
 GROUP BY b.timeout_secs, p.win
 ORDER BY b.timeout_secs NULLS FIRST;
