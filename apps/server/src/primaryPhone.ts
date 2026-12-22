import type { Db } from "./db.js";

/**
 * Primary number changed (2026-12-18): messages are queued with the primary number copied onto
 * the row (phone_id, to_e164, to_jid) at queue time. When staff add a new number as primary or
 * press "Make Primary" on another number, rows that were still waiting kept the old number, so
 * the next drip step / scheduled reminder went to the number the customer asked us not to use,
 * while the lead page showed the new number as Primary.
 *
 * Rows not yet handed to the sender (queued, needs_approval) and rows waiting for the operator
 * (failed, needs_review: a Retry sends them later) move to the new primary. A claimed row is in
 * the sender's hands and is left alone; sent, cancelled and expired rows are history.
 */
export async function retargetPendingToPrimary(db: Db, leadId: string): Promise<number> {
  const primary = (await db
    .prepare("SELECT id, e164, wa_jid, wa_lid FROM phone_identity WHERE lead_id = ? AND is_primary = 1")
    .get(leadId)) as { id: string; e164: string | null; wa_jid: string | null; wa_lid: string | null } | undefined;
  if (!primary) return 0;
  const toJid = primary.wa_lid || primary.wa_jid || null;
  const res = await db
    .prepare(`
      UPDATE outbound_queue
      SET phone_id = ?, to_e164 = ?, to_jid = ?, needs_resolve = ?
      WHERE lead_id = ?
        AND status IN ('queued', 'needs_approval', 'failed', 'needs_review')
        AND (phone_id IS NULL OR phone_id <> ?)
    `)
    .run(primary.id, primary.e164, toJid, toJid ? 0 : 1, leadId, primary.id);
  return (res as { changes?: number }).changes ?? 0;
}
