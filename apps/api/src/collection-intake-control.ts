import { randomUUID } from "node:crypto";
import {
  appendPlatformAudit,
  COLLECTION_CLAIM_PAUSE_FILE,
  withCollectionClaimFence,
} from "@scoutops/database";
import type { PoolConnection, RowDataPacket, ResultSetHeader } from "mysql2/promise";

export interface IntakeOperation {
  actorId: string;
  requestId: string;
  traceId: string;
  operationId: string;
  reason: string;
}

/** Explicit administrator shutdown, not a source circuit recovery or history deletion. */
export async function disableCollectionIntake(
  c: PoolConnection,
  input: IntakeOperation,
  now = new Date(),
) {
  if (
    !/^[0-9a-f-]{36}$/i.test(input.actorId) ||
    !/^[0-9a-f-]{36}$/i.test(input.operationId) ||
    input.reason.trim().length < 2 ||
    input.reason.length > 500 ||
    !input.requestId ||
    !input.traceId
  )
    throw new Error("collection_intake_input_invalid");
  return withCollectionClaimFence(c, COLLECTION_CLAIM_PAUSE_FILE, async (paused) => {
    if (paused) throw new Error("collection_intake_maintenance_in_progress");
    await c.beginTransaction();
    try {
      const [actors] = await c.query<RowDataPacket[]>(
        "SELECT id FROM users WHERE id=? AND status='active'",
        [input.actorId],
      );
      if (!actors[0]) throw new Error("collection_intake_actor_inactive");
      const [cutover] = await c.query<RowDataPacket[]>(
        "SELECT primary_account_id FROM account_ownership_cutover WHERE slot='current' AND contract_version=25 FOR UPDATE",
      );
      if (!cutover[0]) throw new Error("collection_intake_account_mode_required");
      const [previous] = await c.query<RowDataPacket[]>(
        "SELECT metadata,actor_id,action FROM platform_audit_events WHERE id=?",
        [input.operationId],
      );
      if (previous[0]) {
        const prior =
          typeof previous[0].metadata === "string"
            ? JSON.parse(previous[0].metadata)
            : previous[0].metadata;
        if (
          previous[0].actor_id !== input.actorId ||
          previous[0].action !== "platform.collection.automatic_disabled" ||
          prior?.reason !== input.reason
        )
          throw new Error("collection_intake_idempotency_conflict");
        await c.commit();
        return { ...prior, replayed: true, operation_id: input.operationId };
      }
      const [[active]] = await c.query<RowDataPacket[]>(
        "SELECT COUNT(*) n FROM collection_tasks WHERE status IN ('leased','running','parsing','validating','persisted') OR (lease_token_hash IS NOT NULL AND lease_expires_at>?)",
        [now],
      );
      if (Number(active?.n)) throw new Error("collection_intake_active_tasks_must_drain");
      const [schedules] = await c.query<RowDataPacket[]>(
        "SELECT id,account_id,is_enabled,updated_at FROM automatic_source_schedules WHERE is_enabled=1 ORDER BY id FOR UPDATE",
      );
      const [rules] = await c.query<RowDataPacket[]>(
        "SELECT id,account_id,status,version FROM trend_monitoring_rules WHERE status='enabled' ORDER BY id FOR UPDATE",
      );
      const [pending] = await c.query<RowDataPacket[]>(
        "SELECT id,status,version FROM collection_tasks WHERE status IN ('scheduled','queued') ORDER BY id FOR UPDATE",
      );
      const [scheduleUpdate] = await c.query<ResultSetHeader>(
        "UPDATE automatic_source_schedules SET is_enabled=0,updated_at=? WHERE is_enabled=1",
        [now],
      );
      const [ruleUpdate] = await c.query<ResultSetHeader>(
        "UPDATE trend_monitoring_rules SET status='paused',version=version+1,updated_at=? WHERE status='enabled'",
        [now],
      );
      let eventsAffected = 0;
      for (let offset = 0; offset < pending.length; offset += 250) {
        const rows = pending
          .slice(offset, offset + 250)
          .map((task) => [
            randomUUID(),
            task.id,
            "collection.task.cancelled",
            task.status,
            "cancelled",
            "user",
            input.actorId,
            input.requestId,
            input.traceId,
            JSON.stringify({ reason: input.reason, operation_id: input.operationId }),
            now,
          ]);
        const [events] = await c.query<ResultSetHeader>(
          "INSERT INTO collection_task_events(id,task_id,event_type,from_status,to_status,actor_type,actor_id,request_id,trace_id,metadata_json,occurred_at) VALUES ?",
          [rows],
        );
        const [owners] = await c.query<ResultSetHeader>(
          "INSERT INTO account_owned_records (source_table,source_id,account_id,reason) " +
            "SELECT 'collection_task_events',e.id,o.account_id,o.reason FROM collection_task_events e " +
            "JOIN collection_tasks t ON t.id=e.task_id JOIN account_owned_records o " +
            "ON o.source_table='collection_tasks' AND o.source_id=t.id AND o.account_id=t.account_id " +
            "JOIN account_ownership_cutover cut ON cut.slot='current' AND cut.contract_version=25 " +
            "WHERE e.id IN (?) AND (o.reason='exclusive_owner' OR " +
            "(o.reason IN ('shared','unassigned') AND o.account_id=cut.primary_account_id))",
          [rows.map((row) => row[0])],
        );
        if (events.affectedRows !== rows.length || owners.affectedRows !== rows.length)
          throw new Error("collection_intake_event_owner_mismatch");
        eventsAffected += events.affectedRows;
      }
      const [cancelled] = await c.query<ResultSetHeader>(
        "UPDATE collection_tasks SET status='cancelled',finished_at=?,updated_at=?,version=version+1 WHERE status IN ('scheduled','queued')",
        [now, now],
      );
      if (
        scheduleUpdate.affectedRows !== schedules.length ||
        ruleUpdate.affectedRows !== rules.length ||
        cancelled.affectedRows !== pending.length ||
        eventsAffected !== pending.length
      )
        throw new Error("collection_intake_change_count_mismatch");
      const receipt = {
        operation_id: input.operationId,
        automatic_enabled: false,
        disabled_schedules: schedules.length,
        paused_rules: rules.length,
        cancelled_tasks: pending.length,
        deleted_tasks: 0,
        reason: input.reason,
        previous_schedules: schedules.map((r) => ({
          id: String(r.id),
          account_id: String(r.account_id),
        })),
        previous_rules: rules.map((r) => ({
          id: String(r.id),
          account_id: String(r.account_id),
          paused_version: Number(r.version) + 1,
        })),
      };
      await appendPlatformAudit(
        c,
        "INSERT INTO platform_audit_events(id,organization_id,workspace_id,actor_id,action,resource_type,resource_id,outcome,request_id,trace_id,metadata,occurred_at,schema_version) " +
          "VALUES(?,NULL,NULL,?,'platform.collection.automatic_disabled','collection_intake',?,'succeeded',?,?,?,?,1)",
        [
          input.operationId,
          input.actorId,
          input.operationId,
          input.requestId,
          input.traceId,
          JSON.stringify(receipt),
          now,
        ],
      );
      await c.commit();
      return receipt;
    } catch (error) {
      await c.rollback();
      throw error;
    }
  });
}

export const collectionIntakeOperationId = () => randomUUID();
