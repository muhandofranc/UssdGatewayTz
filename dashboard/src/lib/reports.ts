/**
 * Reports query builder.
 *
 * Per-shortcode access control is enforced HERE — every public
 * function takes a `ShortcodeAcl` lifted from the JWT via
 * `sessionAcl()`. `null` = unrestricted (super_admin); any array
 * (including empty) is the allowlist, and each entry carries the
 * instant that grant began, so a shortcode re-allocated to a new
 * owner shows them only traffic from the hand-over onwards. The
 * predicate itself is built by lib/acl.ts.
 *
 * This is the SINGLE place that turns the JWT's allowlist into SQL
 * for these tables. Don't replicate the predicate elsewhere — extend
 * this lib instead, so every new report inherits the access control.
 *
 * Pagination uses OFFSET + a bounded COUNT (capped at 10,000 — past
 * that we show "10,000+" instead of paying for a full COUNT(*) on
 * the partitioned-future ussd_session_logs).
 */
import { query, reportQuery } from "./db";
import { aclClause, aclDeniesAll, aclIds, aclIntersect, type ShortcodeAcl } from "./acl";

export const MAX_PAGE_SIZE = 100;
export const COUNT_CAP = 10_000;

/** All filters are optional; missing = no narrowing on that field. */
export interface ReportFilters {
  fromTs?: string;                 // ISO date / 'YYYY-MM-DD' (start of day local)
  toTs?: string;                   // ISO date / 'YYYY-MM-DD' (end of day local)
  msisdn?: string;                 // exact match
  sessionId?: string;              // exact match
  operators?: string[];            // operators.name values
  shortcodeIds?: number[];         // user-selected shortcode ids
  errorClass?: "any" | "ok" | "error" | string;   // 'ok' = error_class IS NULL; 'error' = any non-null; specific class string = =$n
}

export interface ReportRow {
  id: string;                      // bigint as string
  ts: string;                      // ISO
  operator_name: string;
  shortcode_code: string | null;
  msisdn: string | null;
  session_id: string;
  direction: string;
  handler_response_action: string | null;
  handler_response_text: string | null;
  ussd_string: string | null;
  error_class: string | null;
  handler_elapsed_ms: number | null;
}

interface BuiltClause {
  sql: string;            // " WHERE ..." (or "" if no predicates)
  params: any[];
}

/**
 * Compose the WHERE clause from filters + the per-user shortcode
 * allowlist. The first param is always the role-based allowlist
 * predicate ($1), others come from active filters.
 *
 * `acl = null` => no per-row restriction.
 * `acl = []`   => deny everything (client owns nothing).
 */
function buildWhere(
  filters: ReportFilters,
  acl: ShortcodeAcl,
): BuiltClause {
  const params: any[] = [];
  const next = (v: any) => { params.push(v); return `$${params.length}`; };
  const conds = legConds(filters, acl, next);
  return {
    sql: conds.length ? ` WHERE ${conds.join(" AND ")}` : "",
    params,
  };
}

/**
 * The leg-level predicates behind buildWhere, against a caller-owned
 * parameter list so two predicate sets can share one query.
 *
 * `padSecs` widens the date range on both sides. buildSessionWhere
 * uses it for the outer leg set so a session that started just before
 * `from`, or ran past the end of `to`, keeps its legs on both sides of
 * the edge.
 */
function legConds(
  filters: ReportFilters,
  acl: ShortcodeAcl,
  next: (v: any) => string,
  padSecs = 0,
): string[] {
  const conds: string[] = [];

  // Per-row access control — the most important predicate. Carries the
  // per-shortcode time floor, so a re-allocated shortcode never shows
  // its new owner the previous owner's legs.
  if (acl !== null) {
    conds.push(aclClause(acl, { scCol: "shortcode_id", tsCol: "ts", grain: "ts", push: next }));
  }

  const pad = padSecs ? ` - interval '${padSecs} seconds'` : "";
  const padEnd = padSecs ? ` + interval '${padSecs} seconds'` : "";
  if (filters.fromTs) conds.push(`ts >= (${next(filters.fromTs)}::timestamptz${pad})`);
  if (filters.toTs)   conds.push(`ts <  (${next(filters.toTs)}::date + interval '1 day'${padEnd})`);
  if (filters.msisdn) conds.push(`msisdn = ${next(filters.msisdn)}`);
  if (filters.sessionId) conds.push(`session_id = ${next(filters.sessionId)}`);

  if (filters.operators && filters.operators.length) {
    conds.push(`operator_name = ANY(${next(filters.operators)}::text[])`);
  }

  // User-selected shortcode subset MUST intersect with the allowlist.
  // We already restricted via the ACL above; this further
  // narrows to the user's filter choice.
  if (filters.shortcodeIds && filters.shortcodeIds.length) {
    conds.push(`shortcode_id = ANY(${next(filters.shortcodeIds)}::int[])`);
  }

  if (filters.errorClass === "ok") {
    conds.push(`error_class IS NULL`);
  } else if (filters.errorClass === "error") {
    conds.push(`error_class IS NOT NULL`);
  } else if (filters.errorClass && filters.errorClass !== "any") {
    conds.push(`error_class = ${next(filters.errorClass)}`);
  }

  return conds;
}

/** Filters that pick particular LEGS out of a session. Date range and
 *  operator apply to every leg of a session alike, so they never split
 *  one; these do. */
function selectsSessionsByLeg(f: ReportFilters): boolean {
  return Boolean(
    f.msisdn || f.sessionId ||
    (f.shortcodeIds && f.shortcodeIds.length) ||
    (f.errorClass && f.errorClass !== "any"),
  );
}

/** How far past the date range a selected session's legs are still
 *  read. Sessions last minutes; an hour covers them with room to spare
 *  without pulling in a reused Vodacom session id from another day. */
const SESSION_EDGE_PAD_SECS = 3600;

/** MNOs reuse session ids (Vodacom: the same id hours apart). Within
 *  one (session_id, operator), a gap longer than this between legs
 *  starts a NEW session. Same rule as the billed rollup, db/036. */
export const SESSION_REUSE_GAP_SECS = 300;

/** handler_response_text of the row the gateway's idle sweeper logs
 *  when it ends a session (logged at SWEEP time, later than the
 *  network's own timeout). */
export const SWEEPER_ROW_TEXT = "system_session_termination";

/** FROM-clause source of legs carrying
 *   * `visit`: 0 for a session id's first session, +1 at every gap
 *     > SESSION_REUSE_GAP_SECS;
 *   * `bill_ts`: the time the leg counts for billing -- its own ts,
 *     except a sweeper row, which ends the session at the previous leg
 *     + operators.network_timeout_secs when that is set (never later
 *     than the sweep). Same rules as the billed rollup, db/036.
 *  `whereSql` selects the legs (it may reference the table as `l`). */
function legsWithVisit(whereSql: string): string {
  return `(
      SELECT lv.*,
             SUM(lv.new_session) OVER (
               PARTITION BY lv.session_id, lv.operator_name ORDER BY lv.ts
               ROWS UNBOUNDED PRECEDING) AS visit
        FROM (
          SELECT l.*,
                 CASE WHEN l.ts - LAG(l.ts) OVER lw
                           > interval '${SESSION_REUSE_GAP_SECS} seconds'
                      THEN 1 ELSE 0 END AS new_session,
                 CASE WHEN l.handler_response_text = '${SWEEPER_ROW_TEXT}'
                           AND ot.network_timeout_secs IS NOT NULL
                      THEN LEAST(l.ts, LAG(l.ts) OVER lw
                                       + make_interval(secs => ot.network_timeout_secs))
                      ELSE l.ts END AS bill_ts
            FROM (SELECT * FROM ussd_session_logs l${whereSql}) l
            LEFT JOIN operators ot ON ot.id = l.operator_id
          WINDOW lw AS (PARTITION BY l.session_id, l.operator_name ORDER BY l.ts)
        ) lv
    )`;
}

/**
 * WHERE clause for PER-SESSION aggregates (the /sessions rows and the
 * billable summary): the filters choose WHICH sessions, then every leg
 * of those sessions is aggregated.
 *
 * buildWhere alone filters legs, so an aggregate over it summarised
 * only the matching legs: filtering on an error class turned a 3-leg,
 * 66s session into "1 leg, 0s", and durations and billable units on
 * any filtered view were wrong. Here the filters become a semi-join
 * on (session_id, operator_name), and the outer leg set keeps only
 * the predicates every leg of a session shares -- access control,
 * operator, and the date range, padded so partition pruning still
 * applies.
 *
 * Unfiltered views (date / operator only) skip the semi-join: there
 * the two forms are the same and the plain one is cheaper.
 */
function buildSessionWhere(
  filters: ReportFilters,
  acl: ShortcodeAcl,
): BuiltClause {
  if (!selectsSessionsByLeg(filters)) return buildWhere(filters, acl);

  const params: any[] = [];
  const next = (v: any) => { params.push(v); return `$${params.length}`; };
  const selected = legConds(filters, acl, next);
  const outer = legConds(
    { fromTs: filters.fromTs, toTs: filters.toTs, operators: filters.operators },
    acl, next, SESSION_EDGE_PAD_SECS,
  );
  outer.push(
    `(session_id, operator_name) IN (
       SELECT session_id, operator_name FROM ussd_session_logs
        WHERE ${selected.join(" AND ")})`,
  );
  return { sql: ` WHERE ${outer.join(" AND ")}`, params };
}

export interface ReportPage {
  rows: ReportRow[];
  totalKnown: number;          // 0..COUNT_CAP
  totalCapped: boolean;        // true means "totalKnown >= COUNT_CAP, real count unknown"
}

export async function loadReportPage(
  filters: ReportFilters,
  acl: ShortcodeAcl,
  page: number,        // 1-indexed
  pageSize: number,
): Promise<ReportPage> {
  const ps = Math.max(1, Math.min(MAX_PAGE_SIZE, pageSize));
  const offset = Math.max(0, (page - 1) * ps);

  const where = buildWhere(filters, acl);

  // Bounded count — LIMIT (COUNT_CAP + 1) cap. If we hit cap+1, we
  // report "totalCapped" and don't bother summing further.
  const countSql = `
    SELECT COUNT(*) AS c
      FROM (
        SELECT 1 FROM ussd_session_logs l${where.sql}
        LIMIT ${COUNT_CAP + 1}
      ) capped
  `;
  const countR = await reportQuery<{ c: string }>(countSql, where.params);
  const rawCount = Number(countR.rows[0]?.c ?? 0);
  const totalCapped = rawCount > COUNT_CAP;
  const totalKnown  = totalCapped ? COUNT_CAP : rawCount;

  // The row query joins operators + shortcodes so the table shows
  // human-friendly columns without a second round-trip.
  const rowsSql = `
    SELECT l.id::text, l.ts,
           l.operator_name,
           -- Prefer the configured shortcode label; fall back to the
           -- dialed service_code so 'shortcode_not_found' rows still
           -- show what the customer dialed instead of a blank cell.
           COALESCE(s.code, l.service_code) AS shortcode_code,
           l.msisdn, l.session_id, l.direction,
           l.handler_response_action, l.handler_response_text,
           l.ussd_string, l.error_class, l.handler_elapsed_ms
      FROM ussd_session_logs l
 LEFT JOIN shortcodes s ON s.id = l.shortcode_id
       ${where.sql}
  ORDER BY l.ts DESC, l.id DESC
     LIMIT ${ps} OFFSET ${offset}
  `;
  const rowsR = await reportQuery<ReportRow>(rowsSql, where.params);
  return { rows: rowsR.rows, totalKnown, totalCapped };
}

export interface OperatorSummary {
  operator_name: string;
  /** Billing window from operators.billable_window_secs (null = MNO
   *  bills per-leg / flat, so billable_units is also null). */
  window_secs: number | null;
  sessions: number;
  /** Sum of GREATEST(1, CEIL(duration / window)) across this MNO's
   *  sessions. null when window_secs is null. */
  billable_units: number | null;
}

export interface BillableSummary {
  /** Per-MNO breakdown: row per operator that appears in the filtered
   *  set. Empty array when no sessions match. */
  per_operator: OperatorSummary[];
  /** Sum of billable_units across operators with a configured window
   *  (Halotel-style NULL-window operators contribute 0). */
  total_billable_units: number;
}

/**
 * Per-MNO session + billable totals. Each MNO's billable window
 * comes from operators.billable_window_secs — editable by super_admin
 * via the /operators admin page. NULL window means the MNO bills
 * per-leg / flat (Halotel) and billable_units is reported as null
 * for that operator.
 */
export async function loadBillableSummary(
  filters: ReportFilters,
  acl: ShortcodeAcl,
): Promise<BillableSummary> {
  const where = buildSessionWhere(filters, acl);

  // Per-(session, operator) duration, then group by operator and
  // compute totals against each operator's configured window.
  const sql = `
    WITH per_session AS (
      -- Duration rounded UP to a whole second (see loadSessionPage) so the
      -- summary totals match the per-row billable_units and Duration column.
      -- One row per session: a reused id is split into its separate
      -- sessions (gap > SESSION_REUSE_GAP_SECS), as the rollup does.
      SELECT operator_name, session_id, visit,
             CEIL(EXTRACT(EPOCH FROM (MAX(bill_ts) - MIN(bill_ts))))::float8 AS duration_secs
        FROM ${legsWithVisit(where.sql)} v
       GROUP BY operator_name, session_id, visit
    ),
    per_op AS (
      SELECT
        ps.operator_name,
        o.billable_window_secs AS window_secs,
        COUNT(*)::bigint AS sessions,
        CASE WHEN o.billable_window_secs IS NOT NULL
             THEN SUM(GREATEST(1, CEIL(ps.duration_secs / o.billable_window_secs::float8))::int)::bigint
             ELSE NULL
        END AS billable_units
      FROM per_session ps
      JOIN operators o ON o.name = ps.operator_name
      GROUP BY ps.operator_name, o.billable_window_secs
    )
    SELECT operator_name,
           window_secs,
           sessions,
           billable_units
      FROM per_op
     ORDER BY operator_name
  `;
  const r = await reportQuery<{
    operator_name: string;
    window_secs: number | null;
    sessions: string;
    billable_units: string | null;
  }>(sql, where.params);

  const per_operator: OperatorSummary[] = r.rows.map((x) => ({
    operator_name: x.operator_name,
    window_secs: x.window_secs,
    sessions: Number(x.sessions),
    billable_units: x.billable_units === null ? null : Number(x.billable_units),
  }));
  // For MNOs with a billing window: billable_units (= CEIL(duration/window)).
  // For per-leg MNOs (window NULL, e.g. Halotel): one session_id = one
  // billable session, so the unique-session count IS the billable count.
  // Treating null as 0 here drops Halotel out of the grand total.
  const total_billable_units = per_operator.reduce(
    (acc, op) => acc + (op.billable_units ?? op.sessions), 0,
  );
  return { per_operator, total_billable_units };
}

/**
 * Shortcode dropdown options for the filter form — narrowed by the
 * user's allowlist so a `client` only sees their own codes in the
 * picker (avoids leaking the existence of other partners).
 */
/* ----------------------------------------------------------------
 *  Per-session aggregation — one row per (session_id, operator).
 *
 *  duration_secs = billed span across the session's legs (MAX - MIN of
 *  bill_ts: a gateway sweeper row ends at the network timeout, db/036).
 *  A session with exactly one leg has duration_secs = 0.
 *  vodacom_billable_units = FLOOR(duration_secs / 20) + 1   (vodacom only)
 *
 *  Filters SELECT sessions at the leg level (a session is included if
 *  any of its legs match), then the row is aggregated over ALL of that
 *  session's legs -- buildSessionWhere. A date-range filter still
 *  surfaces a session even if only its last leg falls inside the
 *  window, which matches the "show me what was happening yesterday"
 *  mental model.
 * ----------------------------------------------------------------*/

/** A single HTTP leg returned by the lazy-fetch /api/sessions/legs.
 *  Subset of ReportRow columns — the ones useful for the per-session
 *  drill-in. */
export interface SessionLeg {
  id: string;
  ts: string;
  msisdn: string | null;
  direction: string;
  handler_response_action: string | null;
  handler_response_text: string | null;
  ussd_string: string | null;
  error_class: string | null;
  handler_elapsed_ms: number | null;
}

/**
 * Fetch every leg for one (session_id, operator) — used by the API
 * route backing the expandable-row chevron. Per-row access control
 * is enforced via the same shortcode allowlist passed to
 * loadSessionPage. Hard cap at 200 legs to keep the API response
 * bounded even for pathological sessions.
 */
export async function loadLegsForSession(
  sessionId: string,
  operatorName: string,
  acl: ShortcodeAcl,
  firstTs?: string,
  lastTs?: string,
): Promise<SessionLeg[]> {
  // Build a where clause that pins session_id + operator + the
  // user's shortcode allowlist. We DON'T reuse buildWhere because
  // we want a far narrower predicate (no date range, no filters).
  //
  // `firstTs` / `lastTs` come from the parent SessionRow — the
  // caller already knows the session's time bracket. Passing them
  // through enables PARTITION PRUNING: ussd_session_logs is
  // partitioned by ts (db/004 + db/014), so without a ts predicate
  // PG has to scan every partition looking for session_id, which
  // easily blows the 30s DASHBOARD_PG_QUERY_TIMEOUT_MS on a busy
  // gateway.
  //
  // We widen the bracket by a small buffer (2 min) on both ends to catch
  // late-arriving legs -- kept under SESSION_REUSE_GAP_SECS so a reused
  // session id's OTHER session never shows up in this one's legs whose ts drifted past `last_ts` (e.g. an
  // async_outbound row that was still in flight when the parent
  // aggregation ran).
  const conds: string[] = [
    "session_id = $1",
    "operator_name = $2",
  ];
  const params: any[] = [sessionId, operatorName];
  if (acl !== null) {
    if (aclDeniesAll(acl)) return [];
    conds.push(aclClause(acl, {
      scCol: "shortcode_id", tsCol: "ts", grain: "ts",
      push: (v) => { params.push(v); return `$${params.length}`; },
    }));
  }
  if (firstTs) {
    params.push(firstTs);
    conds.push(`ts >= ($${params.length}::timestamptz - interval '2 minutes')`);
  }
  if (lastTs) {
    params.push(lastTs);
    conds.push(`ts <= ($${params.length}::timestamptz + interval '2 minutes')`);
  }
  const r = await query<SessionLeg>(
    `SELECT id::text, ts::text, msisdn, direction,
            handler_response_action, handler_response_text,
            ussd_string, error_class, handler_elapsed_ms
       FROM ussd_session_logs
      WHERE ${conds.join(" AND ")}
      ORDER BY ts
      LIMIT 200`,
    params,
  );
  return r.rows;
}

export interface SessionRow {
  session_id: string;
  operator_name: string;
  /** 0 for a session id's first session; 1, 2, … when the MNO reused
   *  the id later (gap > SESSION_REUSE_GAP_SECS). bigint -> string. */
  visit?: string | number;
  shortcode_code: string | null;
  msisdn: string | null;
  first_ts: string;
  last_ts: string;
  duration_secs: number;
  leg_count: number;
  final_action: string | null;
  final_error_class: string | null;
  final_ussd_string: string | null;
  final_response_text: string | null;
  /** The MNO's billing window in seconds (from operators table).
   *  null = MNO bills per-leg / per-flat-session (Halotel). */
  billable_window_secs: number | null;
  /** GREATEST(1, CEIL(duration_secs / billable_window_secs)) per MNO,
   *  or null when the MNO has no duration-based window. Telecom
   *  convention: any spill into the next window = whole new window;
   *  even a 0-duration session is billed 1 unit. */
  billable_units: number | null;
  /** Per-leg detail is LAZY-LOADED via /api/sessions/legs on chevron
   *  expand — payload size used to scale with leg_count × pageSize
   *  (a 25×3-leg page added ~75KB just from pre-loaded legs), which
   *  hurt latency under high traffic. The row carries no legs by
   *  default now; ExpandableSessionRow fetches them on first open. */
  legs?: SessionLeg[];
}

export interface SessionPage {
  rows: SessionRow[];
  totalKnown: number;
  totalCapped: boolean;
}

/**
 * Fast bounded-count via the `daily_session_summary` rollup (db/015).
 * Returns the SUM of pre-aggregated per-day session counts for a
 * filter set that only touches fields the rollup can answer.
 *
 * Falls through (returns `null`) — signalling the caller to run the
 * slow DISTINCT+LIMIT scan — when ANY of the following holds:
 *
 *   * a filter needs raw-leg data the rollup doesn't carry
 *     (msisdn, sessionId, a specific errorClass beyond ok/error);
 *     `errorClass='error'` also falls through because the rollup
 *     only stores a total error count, not per-class rows;
 *   * the window overlaps today's date — the rollup is nightly-
 *     refreshed and doesn't cover today (see db/015 header note);
 *   * no explicit date range was supplied (an unbounded window
 *     would scan the whole rollup, defeating the purpose).
 *
 * We can't use the rollup for filters.errorClass='ok' either
 * without extra bookkeeping (SUM(sessions) − SUM_of_error_sessions
 * would over-count sessions whose LEGS split across ok+error
 * legs). Kept simple: only errorClass 'any' / undefined qualifies.
 */
async function tryRollupBoundedCount(
  filters: ReportFilters,
  acl: ShortcodeAcl,
): Promise<number | null> {
  if (filters.msisdn) return null;
  if (filters.sessionId) return null;
  if (filters.errorClass && filters.errorClass !== "any") return null;
  if (!filters.fromTs || !filters.toTs) return null;

  // The rollup covers up through yesterday (Africa/Nairobi day
  // boundary at the server level — we approximate with the JS
  // day boundary here; a mid-day rebuild would only ever OVER-
  // report by one day, never UNDER-report). Bail when toTs is
  // today or later to guarantee no gap.
  const today = new Date().toISOString().slice(0, 10);
  if (filters.toTs >= today) return null;

  // If acl is null → user has global report perms, no shortcode
  // restriction. If it's an empty array → the caller has NO shortcodes
  // granted; return 0 without hitting the DB.
  if (aclDeniesAll(acl)) return 0;

  const params: any[] = [];
  const next = (v: any) => { params.push(v); return `$${params.length}`; };
  const conds: string[] = [
    `d.date >= ${next(filters.fromTs)}::date`,
    `d.date <= ${next(filters.toTs)}::date`,
  ];

  if (filters.operators && filters.operators.length) {
    // Rollup keys by operator_id; translate the operator_name filter
    // via a subquery so we don't need to teach the caller two shapes.
    conds.push(
      `d.operator_id IN (SELECT id FROM operators WHERE name = ANY(${next(filters.operators)}::text[]))`,
    );
  }
  // Intersect the user-selected shortcode filter with the RBAC allow-
  // list, keeping each grant's time floor. If the user picked
  // shortcodes, use those; else fall back to the allowlist alone; else
  // no shortcode narrowing at all.
  const scFilter = aclIntersect(acl, filters.shortcodeIds ?? []);
  if (scFilter !== null) {
    if (scFilter.length === 0) return 0;
    // "date" grain: the rollup stores whole days, so a hand-over
    // part-way through one moves the floor to the next day rather than
    // counting a bucket that also holds the previous owner's sessions.
    conds.push(aclClause(scFilter, {
      scCol: "d.shortcode_id", tsCol: "d.date", grain: "date", push: next,
    }));
  }

  const sql = `
    SELECT COALESCE(SUM(sessions), 0)::bigint AS c
      FROM daily_session_summary d
     WHERE ${conds.join(" AND ")}
  `;
  try {
    const r = await query<{ c: string }>(sql, params);
    return Number(r.rows[0]?.c ?? 0);
  } catch {
    // If the rollup table is missing (fresh install pre-db/015)
    // or the query fails for any other reason, fall back to the
    // slow path rather than 500-ing the page.
    return null;
  }
}


export async function loadSessionPage(
  filters: ReportFilters,
  acl: ShortcodeAcl,
  page: number,
  pageSize: number,
): Promise<SessionPage> {
  const ps = Math.max(1, Math.min(MAX_PAGE_SIZE, pageSize));
  const offset = Math.max(0, (page - 1) * ps);
  // `where` picks legs: right for COUNTING sessions (a session counts
  // when any of its legs matches). `sessionWhere` is what the rows
  // aggregate over: every leg of those sessions -- see buildSessionWhere.
  const where = buildWhere(filters, acl);
  const sessionWhere = buildSessionWhere(filters, acl);

  // Bounded count of DISTINCT sessions matching the filter set. Two
  // paths: FAST via daily_session_summary (db/015) when the filter
  // set only uses fields the rollup can answer, otherwise the
  // DISTINCT+LIMIT scan.
  //
  // The rollup path skips scanning `ussd_session_logs` entirely for
  // the count step — sub-10ms even on a 30-day window. It falls
  // through to the slow path when a filter can't be answered from
  // the pre-aggregate (msisdn, sessionId, specific error class),
  // OR when the window includes today (rollup only covers past
  // days per db/015).
  const rollupCount = await tryRollupBoundedCount(filters, acl);
  let totalKnown: number;
  let totalCapped: boolean;
  if (rollupCount !== null) {
    totalCapped = rollupCount > COUNT_CAP;
    totalKnown = totalCapped ? COUNT_CAP : rollupCount;
  } else {
    const countSql = `
      SELECT COUNT(*) AS c
        FROM (
          SELECT DISTINCT session_id, operator_name
            FROM ussd_session_logs l${where.sql}
           LIMIT ${COUNT_CAP + 1}
        ) capped
    `;
    const countR = await reportQuery<{ c: string }>(countSql, where.params);
    const rawCount = Number(countR.rows[0]?.c ?? 0);
    totalCapped = rawCount > COUNT_CAP;
    totalKnown = totalCapped ? COUNT_CAP : rawCount;
  }

  // Rows query — one pass over the base table via DISTINCT ON +
  // window functions (was: six `array_agg(x ORDER BY ts DESC)[1]`
  // aggregates, one per "latest leg" column, each forcing a per-
  // group Sort). The refactor pairs with db/018's composite index
  // (session_id, operator_name, ts DESC) so PG walks the index in
  // order and never has to spill a Sort to disk on wide windows.
  //
  // Semantics of the columns:
  //   * `latest-by-ts` fields (service_code, final_action, ...) —
  //     DISTINCT ON with ORDER BY (session_id, operator_name, ts DESC)
  //     picks the last-arriving leg, which is what the old query did.
  //   * `any-non-null` fields (shortcode_id, msisdn) — FIRST_VALUE
  //     with ORDER BY (col IS NULL, ts DESC) inside an UNBOUNDED
  //     window frame gives the first non-null value across the
  //     partition, preserving the original behaviour where a shortcode
  //     resolved on leg 1 survives even if later legs went NULL.
  //   * aggregates (MIN/MAX/COUNT) — window functions over
  //     `PARTITION BY session_id, operator_name`, evaluated in the
  //     same pass DISTINCT ON already needs, so effectively free.
  //
  // COALESCE(s.code, g.service_code) preserves the "shortcode_not_
  // found" display fallback that the old query provided.
  const rowsSql = `
    WITH grouped AS (
      SELECT DISTINCT ON (session_id, operator_name, visit)
        session_id,
        operator_name,
        visit,
        service_code,
        handler_response_action AS final_action,
        error_class             AS final_error_class,
        ussd_string             AS final_ussd_string,
        handler_response_text   AS final_response_text,
        MIN(ts) OVER w AS first_ts,
        MAX(ts) OVER w AS last_ts,
        -- billed span: a sweeper row ends at the network timeout (db/036)
        MIN(bill_ts) OVER w AS bill_first_ts,
        MAX(bill_ts) OVER w AS bill_last_ts,
        COUNT(*) OVER w AS leg_count,
        FIRST_VALUE(shortcode_id) OVER (
          PARTITION BY session_id, operator_name, visit
          ORDER BY (shortcode_id IS NULL), ts DESC
          ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
        ) AS shortcode_id,
        FIRST_VALUE(msisdn) OVER (
          PARTITION BY session_id, operator_name, visit
          ORDER BY (msisdn IS NULL), ts DESC
          ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
        ) AS msisdn
        -- A reused session id (gap > SESSION_REUSE_GAP_SECS) is one row
        -- per session, not one 15-hour row (db/036).
        FROM ${legsWithVisit(sessionWhere.sql)} v
        WINDOW w AS (PARTITION BY session_id, operator_name, visit)
        ORDER BY session_id, operator_name, visit, ts DESC NULLS LAST
    )
    SELECT
      g.session_id, g.operator_name, g.visit::int AS visit,
      COALESCE(s.code, g.service_code) AS shortcode_code,
      g.msisdn,
      g.first_ts::text, g.last_ts::text,
      -- Sub-second precision, ::float8 so node-postgres delivers a
      -- real JS number rather than a NUMERIC-as-string.
      EXTRACT(EPOCH FROM (g.bill_last_ts - g.bill_first_ts))::float8 AS duration_secs,
      g.leg_count::int,
      g.final_action, g.final_error_class,
      g.final_ussd_string, g.final_response_text,
      o.billable_window_secs,
      -- Round the duration UP to a whole second first (inner CEIL), then CEIL
      -- over the billing window. Rounding UP is required so a session that
      -- spills even a fraction past a boundary bills the next window:
      -- 20.2s -> ceil 21s -> CEIL(21/20) = 2 (flooring to 20s would wrongly
      -- bill 1). The Duration column shows the same CEIL'd whole seconds.
      CASE WHEN o.billable_window_secs IS NOT NULL
           THEN GREATEST(1, CEIL(
             CEIL(EXTRACT(EPOCH FROM (g.bill_last_ts - g.bill_first_ts)))::float8
             / o.billable_window_secs::float8
           ))::int
           ELSE NULL
      END AS billable_units
    FROM grouped g
    LEFT JOIN shortcodes s ON s.id = g.shortcode_id
    LEFT JOIN operators  o ON o.name = g.operator_name
    ORDER BY g.last_ts DESC, g.session_id DESC, g.visit DESC
    LIMIT ${ps} OFFSET ${offset}
  `;
  const rowsR = await reportQuery<SessionRow>(rowsSql, sessionWhere.params);
  return { rows: rowsR.rows, totalKnown, totalCapped };
}

export interface ShortcodeOption {
  id: number;
  operator_name: string;
  code: string;
  label: string | null;
}

export async function loadShortcodeOptions(
  acl: ShortcodeAcl,
): Promise<ShortcodeOption[]> {
  // A picker over the shortcodes themselves — no traffic rows, so the
  // time floor doesn't apply here: the caller still owns the shortcode
  // and must be able to select it.
  if (aclDeniesAll(acl)) return [];
  const ids = aclIds(acl);
  const where  = ids === null ? "" : "WHERE s.id = ANY($1::int[])";
  const params = ids === null ? [] : [ids];

  const r = await query<ShortcodeOption>(
    `SELECT s.id, o.name AS operator_name, s.code, s.label
       FROM shortcodes s
       JOIN operators o ON o.id = s.operator_id
       ${where}
      ORDER BY o.name, s.code`,
    params,
  );
  return r.rows;
}
