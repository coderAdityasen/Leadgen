/**
 * Phase 4: the desk's lead-source list and the source / campaign report.
 *
 *  GET  /lead-sources           -> { items: [{ id, name, position, leadCount }] }
 *  PUT  /lead-sources           { items: string[] }  (order = dropdown order)
 *  GET  /reports/sources?from=&to=&groupBy=source|campaign&wonStageId=
 */
import type { FastifyPluginAsync } from "fastify";
import { generateUlid } from "@leaddesk/shared";
import { requireOperatorSession } from "../auth.js";
import { listSourceOptions } from "../leadSource.js";

const bad = (message: string) => ({ error: { code: "validation", message, details: {} } });

export const sourcesRoutes: FastifyPluginAsync = async (app) => {
  app.get("/lead-sources", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const options = await listSourceOptions(app.db);
    const counts = await app.db
      .prepare("SELECT source, COUNT(*) AS n FROM lead WHERE source IS NOT NULL AND archived_at IS NULL GROUP BY source")
      .all() as { source: string; n: number }[];
    const byName = new Map(counts.map((c) => [c.source.toLowerCase(), Number(c.n)]));
    return reply.code(200).send({
      items: options.map((o) => ({ ...o, leadCount: byName.get(o.name.toLowerCase()) ?? 0 })),
    });
  });

  app.put("/lead-sources", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const body = (request.body ?? {}) as { items?: unknown };
    if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 50) {
      return reply.code(400).send(bad("items must be an array of 1-50 source names."));
    }
    const names: string[] = [];
    for (const raw of body.items) {
      if (typeof raw !== "string") return reply.code(400).send(bad("Every source must be text."));
      const n = raw.replace(/\s+/g, " ").trim();
      if (n.length < 1 || n.length > 60) return reply.code(400).send(bad("Source names must be 1-60 characters."));
      if (names.some((x) => x.toLowerCase() === n.toLowerCase())) return reply.code(400).send(bad(`"${n}" is listed twice.`));
      names.push(n);
    }
    const db = app.db;
    await db.transaction(async () => {
      const existing = await listSourceOptions(db);
      const keep = new Set(names.map((n) => n.toLowerCase()));
      for (const o of existing) {
        if (!keep.has(o.name.toLowerCase())) await db.prepare("DELETE FROM lead_source_option WHERE id = ?").run(o.id);
      }
      // Two passes so position never collides mid-update.
      await db.prepare("UPDATE lead_source_option SET position = position + 1000").run();
      for (let i = 0; i < names.length; i++) {
        const hit = existing.find((o) => o.name.toLowerCase() === names[i]!.toLowerCase());
        if (hit) await db.prepare("UPDATE lead_source_option SET name = ?, position = ? WHERE id = ?").run(names[i], i, hit.id);
        else {
          await db.prepare("INSERT INTO lead_source_option (id, name, position, created_at) VALUES (?, ?, ?, ?)").run(
            generateUlid("src"),
            names[i],
            i,
            Date.now()
          );
        }
      }
    });
    return reply.code(200).send({ items: await listSourceOptions(db) });
  });

  app.get("/reports/sources", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const q = (request.query ?? {}) as { from?: string; to?: string; groupBy?: string; wonStageId?: string };
    const from = q.from ? Date.parse(q.from) : 0;
    const to = q.to ? Date.parse(q.to) : Date.now() + 1;
    if (Number.isNaN(from) || Number.isNaN(to)) return reply.code(400).send(bad("from/to must be ISO dates."));
    const groupBy = q.groupBy === "campaign" ? "campaign" : "source";
    const db = app.db;

    const stages = await db.prepare("SELECT id, name, position FROM stage ORDER BY position").all() as { id: string; name: string; position: number }[];
    let wonStageId = q.wonStageId && stages.some((s) => s.id === q.wonStageId) ? q.wonStageId : null;
    if (!wonStageId) wonStageId = stages.find((s) => /\bwon\b/i.test(s.name))?.id ?? null;

    const rows = await db
      .prepare(`
        SELECT l.${groupBy} AS grp, l.stage_id AS stage_id, COUNT(*) AS n,
          SUM(CASE WHEN l.last_inbound_at IS NOT NULL THEN 1 ELSE 0 END) AS replied
        FROM lead l
        WHERE l.created_at >= ? AND l.created_at < ?
        GROUP BY l.${groupBy}, l.stage_id
      `)
      .all(from, to) as { grp: string | null; stage_id: string; n: number; replied: number }[];

    const groups = new Map<string, { key: string | null; total: number; replied: number; byStage: Record<string, number> }>();
    for (const r of rows) {
      const key = r.grp ?? null;
      const id = key === null ? "\u0000none" : key.toLowerCase();
      const g = groups.get(id) ?? { key, total: 0, replied: 0, byStage: {} };
      g.total += Number(r.n);
      g.replied += Number(r.replied);
      g.byStage[r.stage_id] = (g.byStage[r.stage_id] ?? 0) + Number(r.n);
      groups.set(id, g);
    }
    const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);
    const items = [...groups.values()]
      .map((g) => {
        const won = wonStageId ? g.byStage[wonStageId] ?? 0 : 0;
        return {
          [groupBy]: g.key,
          total: g.total,
          replied: g.replied,
          replyRate: pct(g.replied, g.total),
          won,
          wonRate: pct(won, g.total),
          byStage: g.byStage,
        };
      })
      .sort((a, b) => b.total - a.total);
    const total = items.reduce((n, i) => n + i.total, 0);
    const won = items.reduce((n, i) => n + i.won, 0);
    return reply.code(200).send({
      groupBy,
      from: new Date(from).toISOString(),
      to: new Date(Math.min(to, 8.64e15)).toISOString(),
      wonStageId,
      stages: stages.map((s) => ({ id: s.id, name: s.name })),
      items,
      totals: { total, won, wonRate: pct(won, total) },
    });
  });
};
