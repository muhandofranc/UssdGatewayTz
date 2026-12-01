-- 037_tigo_billable_window_60s.sql
--
-- Tigo (Yas) bills USSD per 60-second window, not 30 (confirmed with the
-- business 2026-12-01). db/003 seeds 30. Production was already set to
-- 60 by hand on the Operators page; this makes every NEW install match.
--
-- Guarded on the old value: if an admin has already set another window
-- on the Operators page (production: 60), it is left alone -- a no-op.
--
-- Rebuilds nothing (billable_units are snapshotted at refresh time,
-- db/015); on an install where it does change the window, rebuild the
-- unbilled days with refresh_daily_session_summary().

UPDATE operators
   SET billable_window_secs = 60
 WHERE name = 'tigo'
   AND billable_window_secs = 30;
