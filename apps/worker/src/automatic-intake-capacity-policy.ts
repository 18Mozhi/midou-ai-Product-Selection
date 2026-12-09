import type { PoolConnection, RowDataPacket } from "mysql2/promise";

/** Existing per-intelligence query fanout; shared with output validation. */
export const intelligenceProductQueryLimit = 3;

/** Keep downstream admission space within the existing global budget.
 * Tiny explicitly configured budgets still permit the first intake item.
 * This is admission headroom, not a cross-producer atomic reservation.
 */
export const automaticIntakeBacklogLimit = (queueBacklogLimit: number) =>
  Math.max(1, queueBacklogLimit - intelligenceProductQueryLimit);

/** The existing per-account source switch also fences every automatic child producer.
 * Current locking read: a long-running projection must not use a pre-shutdown snapshot.
 */
export async function automaticCollectionIntakeEnabled(
  connection: Pick<PoolConnection, "query">,
  accountId?: string,
  source?: {
    providerId?: string;
    providerCode?: "amazon_product" | "1688_search";
    recovery?: boolean;
  },
) {
  if (
    (source?.providerId !== undefined && !source.providerId) ||
    (source?.providerId && source.providerCode)
  )
    throw new Error("automatic_intake_source_ambiguous");
  // Lock and read the policy itself, not a consistent-read subquery inside a
  // locking SELECT. A transaction snapshot from before shutdown must not admit work.
  const [rows] = await connection.query<RowDataPacket[]>(
    "SELECT control_schedule.id,control_schedule.intake_scope FROM automatic_source_schedules control_schedule JOIN users u ON u.id=control_schedule.account_id AND u.status='active' " +
      "WHERE control_schedule.is_enabled=1" +
      (accountId ? " AND control_schedule.account_id=?" : "") +
      " ORDER BY control_schedule.id" +
      (source ? "" : " LIMIT 1") +
      " LOCK IN SHARE MODE",
    accountId ? [accountId] : [],
  );
  if (!rows.length) return false;
  if (!source) return true; // Scheduling hint only; provider fences are authoritative.
  if (rows.some((row) => row.intake_scope !== "all" && row.intake_scope !== "amazon_product"))
    throw new Error("automatic_intake_scope_invalid");
  if (source.recovery) return rows.every((row) => row.intake_scope === "all");
  if (rows.every((row) => row.intake_scope === "all")) return true;
  let code = source.providerCode;
  if (source.providerId) {
    const [providers] = await connection.query<RowDataPacket[]>(
      "SELECT id,code FROM providers WHERE id=? LOCK IN SHARE MODE",
      [source.providerId],
    );
    if (providers.length !== 1) return false;
    code = providers[0]!.code;
  }
  return code === "amazon_product";
}
export class AutomaticCollectionIntakePaused extends Error {
  constructor() {
    super("automatic_collection_intake_disabled");
  }
}

/** Bound account parameter; source code is a trusted SQL column, never caller text.
 * Intersection of enabled cursors: one restricted historical chain cannot be
 * overridden by another all-source cursor owned by the same account.
 */
export const automaticProviderScopeSql = (code: "providers.code") =>
  "EXISTS (SELECT 1 FROM automatic_source_schedules scope_schedule JOIN users scope_user ON scope_user.id=scope_schedule.account_id AND scope_user.status='active' " +
  "WHERE scope_schedule.account_id=? AND scope_schedule.is_enabled=1 AND NOT EXISTS (SELECT 1 FROM automatic_source_schedules restricted_schedule " +
  "WHERE restricted_schedule.account_id=scope_schedule.account_id AND restricted_schedule.is_enabled=1 AND restricted_schedule.intake_scope NOT IN ('all'," +
  code +
  ")))";
