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
) {
  const [rows] = await connection.query<RowDataPacket[]>(
    "SELECT control_schedule.id FROM automatic_source_schedules control_schedule JOIN users u ON u.id=control_schedule.account_id AND u.status='active' " +
      "WHERE control_schedule.is_enabled=1" +
      (accountId ? " AND control_schedule.account_id=?" : "") +
      " ORDER BY control_schedule.id LIMIT 1 LOCK IN SHARE MODE",
    accountId ? [accountId] : [],
  );
  return rows.length > 0;
}
export class AutomaticCollectionIntakePaused extends Error {
  constructor() {
    super("automatic_collection_intake_disabled");
  }
}
