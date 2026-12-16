import type { Db } from "./db.js";
import type { DeskPolicy } from "./policy.js";
import { nextDripOpen } from "./dripDays.js";

/**
 * W1: after the weekly off days / holidays / quiet hours change, queued drip (sequence) rows due
 * in the future on a time that is now closed move to the next open working minute. Rows are only
 * moved later, never earlier (a row the daily cap already pushed to tomorrow stays there).
 * Returns how many rows moved. Works in pages so a 10k-lead backlog is fine.
 */
export async function retimeQueuedDrips(db: Db, policy: DeskPolicy, timezone: string, nowMs: number): Promise<number> {
  let moved = 0;
  let afterId = "";
  for (;;) {
    const rows = (await db
      .prepare(
        `SELECT id, due_at FROM outbound_queue
         WHERE status = 'queued' AND kind = 'sequence' AND allow_during_quiet_hours = 0 AND due_at > ? AND id > ?
         ORDER BY id ASC LIMIT 500`
      )
      .all(nowMs, afterId)) as { id: string; due_at: number }[];
    if (rows.length === 0) break;
    const updates: { id: string; due: number }[] = [];
    for (const r of rows) {
      const due = nextDripOpen(Number(r.due_at), policy, timezone);
      if (due > Number(r.due_at)) updates.push({ id: r.id, due });
    }
    if (updates.length > 0) {
      await db.transaction(async () => {
        for (const u of updates) {
          await db.prepare("UPDATE outbound_queue SET due_at = ? WHERE id = ? AND status = 'queued'").run(u.due, u.id);
        }
      });
      moved += updates.length;
    }
    afterId = rows[rows.length - 1]!.id;
    if (rows.length < 500) break;
  }
  return moved;
}
