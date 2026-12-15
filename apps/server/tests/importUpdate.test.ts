import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb, type Db } from "../src/db.js";
import { planChanges, planLeadUpdate, type ExistingLead } from "../src/importUpdate.js";
import {
  canSubmit, existingLines, importBody, importButtonLabel, importDoneText, unknownStageText,
} from "../../web/src/importUpdate.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

// U1 (2026-12-15 complaint, rooftop solar installer): re-importing the surveyor sheet changed nothing.
const baseLead: ExistingLead = {
  id: "led_1", display_name: "+919800000001", name_is_placeholder: 1, email: null, company: null,
  notes: "", stage_id: "stg_a", source: null, campaign: null,
};
const row = (over: Partial<Parameters<typeof planLeadUpdate>[2]> = {}) => ({
  name: null, email: null, company: null, notes: "", explicitStageId: null, source: null, campaign: null, tags: [], ...over,
});

describe("U1 planLeadUpdate", () => {
  it("fills placeholder name and blank fields, adds tags, moves stage", () => {
    const p = planLeadUpdate(baseLead, ["old"], row({
      name: "Sanjay Wankhede", email: "s@x.in", company: "Wankhede Dairy", source: "Meta", campaign: "subsidy-dec",
      explicitStageId: "stg_b", tags: ["old", "3kw", "subsidy"], notes: "Roof 600 sqft, south facing",
    }));
    expect(p).toMatchObject({
      displayName: "Sanjay Wankhede", email: "s@x.in", company: "Wankhede Dairy", source: "Meta", campaign: "subsidy-dec",
      stageId: "stg_b", addTags: ["3kw", "subsidy"], notes: "Roof 600 sqft, south facing", kept: [],
    });
    expect(planChanges(p)).toBe(true);
  });

  it("never overwrites what the team saved; reports differences as kept", () => {
    const lead = { ...baseLead, display_name: "Sanjay ji", name_is_placeholder: 0, email: "team@x.in", source: "Justdial" };
    const p = planLeadUpdate(lead, [], row({ name: "Sanjay W", email: "other@x.in", source: "justdial" }));
    expect(p.displayName).toBeUndefined();
    expect(p.email).toBeUndefined();
    expect(p.source).toBeUndefined();
    expect(p.kept).toEqual(["name", "email"]); // same source, different case: not a difference
    expect(planChanges(p)).toBe(false);
  });

  it("appends notes once, under the existing text, and refuses past 10,000 chars", () => {
    const lead = { ...baseLead, notes: "Called 2 Dec, wants EMI\n" };
    expect(planLeadUpdate(lead, [], row({ notes: "Survey done 14 Dec" })).notes).toBe("Called 2 Dec, wants EMI\n\nSurvey done 14 Dec");
    expect(planLeadUpdate({ ...lead, notes: "x Survey done 14 Dec" }, [], row({ notes: "Survey done 14 Dec" })).notes).toBeUndefined();
    const big = planLeadUpdate({ ...lead, notes: "a".repeat(9_990) }, [], row({ notes: "Survey done 14 Dec" }));
    expect(big.notes).toBeUndefined();
    expect(big.notesTooLong).toBe(true);
  });

  it("same stage or no stage column does not move; tags stop at 20", () => {
    expect(planLeadUpdate(baseLead, [], row({ explicitStageId: "stg_a" })).stageId).toBeUndefined();
    expect(planLeadUpdate(baseLead, [], row()).stageId).toBeUndefined();
    const have = Array.from({ length: 19 }, (_, i) => `t${i}`);
    const p = planLeadUpdate(baseLead, have, row({ tags: ["t1", "new1", "new2"] }));
    expect(p.addTags).toEqual(["new1"]);
    expect(p.tagsDropped).toBe(1);
  });
});

describe("U1 web helpers", () => {
  it("request body: stage rules only on the real update run", () => {
    expect(importBody({ csv: "x", dryRun: true, stageId: "", runNewLeadRules: true, existing: "update", runStageRules: true }))
      .toEqual({ csv: "x", dryRun: true, stageId: undefined, runNewLeadRules: false, existing: "update", runStageRules: false });
    expect(importBody({ csv: "x", dryRun: false, stageId: "s", runNewLeadRules: false, existing: "skip", runStageRules: true }).runStageRules).toBe(false);
    expect(importBody({ csv: "x", dryRun: false, stageId: "s", runNewLeadRules: false, existing: "update", runStageRules: true }).runStageRules).toBe(true);
  });
  it("labels, submit gate, preview lines, toast", () => {
    const p = { wouldCreate: 0, wouldUpdate: 2900, duplicateCount: 2900, unchangedCount: 40, keptCount: 3 };
    expect(canSubmit(p, "skip")).toBe(false); // the old dead end: all rows exist
    expect(canSubmit(p, "update")).toBe(true);
    expect(importButtonLabel(p, "update")).toBe("Update 2,900 leads");
    expect(importButtonLabel({ ...p, wouldCreate: 300 }, "update")).toBe("Import 300 new, update 2,900");
    expect(importButtonLabel({ ...p, wouldCreate: 1 }, "skip")).toBe("Import 1 lead");
    expect(importButtonLabel(null, "skip")).toBe("Import");
    expect(existingLines(p, "skip")[0]).toContain("2,900 rows skipped");
    const lines = existingLines(p, "update");
    expect(lines[0]).toContain("2,900 existing leads will be updated");
    expect(lines.join(" ")).toContain("40 existing leads have nothing new");
    expect(lines.join(" ")).toContain("LeadDesk keeps what your team saved");
    expect(importDoneText(300, 2900)).toBe("300 leads imported, 2,900 updated.");
    expect(importDoneText(0, 1)).toBe("1 lead updated.");
    expect(importDoneText(5, 0)).toBe("5 leads imported.");
  });
  it("unknown stage warning", () => {
    expect(unknownStageText({ wouldCreate: 0, duplicateCount: 0 }, "New")).toBe("");
    const t = unknownStageText({ wouldCreate: 0, duplicateCount: 0, unknownStageCount: 412, unknownStageNames: ["Survey Done"] }, "New Enquiry");
    expect(t).toContain('412 rows name stages LeadDesk does not have ("Survey Done")');
    expect(t).toContain("go to New Enquiry");
  });
});

describe("U1 POST /leads/import existing: update", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  let stages: { id: string; name: string }[];

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const s = await setupAdmin(app, { password: "supersecretpassword123", displayName: "Nagpur Solar", timezone: "Asia/Kolkata", defaultCountry: "IN" });
    headers = { cookie: `leaddesk_session=${s.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    stages = (await app.inject({ method: "GET", url: "/api/v1/stages", headers })).json().items;
  });
  afterEach(async () => {
    await app.close();
  });

  const imp = (payload: Record<string, unknown>) => app.inject({ method: "POST", url: "/api/v1/leads/import", headers, payload });
  const leadOf = async (phone: string) => {
    const r = await db.prepare("SELECT l.* FROM lead l JOIN phone_identity p ON p.lead_id = l.id WHERE p.e164 = ?").get(phone) as any;
    const tags = (await db.prepare("SELECT tag FROM lead_tag WHERE lead_id = ? ORDER BY tag").all(r.id) as { tag: string }[]).map((t) => t.tag);
    return { ...r, tags };
  };

  it("first import, then the refreshed sheet updates existing leads instead of skipping them", async () => {
    const first = await imp({ csv: "name,phone,tags\n,9800000001,meta\nRekha Bhonsle,9800000002,meta\nAnil,9800000003,\n" });
    expect(first.json().created).toBe(3);
    // Team edits Rekha by hand: her email must not be replaced by the sheet.
    const rekha = await leadOf("+919800000002");
    await app.inject({ method: "PATCH", url: `/api/v1/leads/${rekha.id}`, headers, payload: { email: "rekha@team.in", notes: "Prefers Hindi" } });

    const survey = stages[1]!.name;
    const sheet = `name,phone,email,stage,tags,notes\n` +
      `Sanjay Wankhede,9800000001,sanjay@x.in,${survey},"3kw, subsidy",Roof 600 sqft\n` +
      `Rekha B,9800000002,other@x.in,${survey},5kw,Shadow from water tank\n` +
      `Anil,9800000003,,,,\n` +
      `Fresh Lead,9800000004,,,,\n`;

    // Default (skip) keeps the old behaviour.
    const skip = (await imp({ csv: sheet, dryRun: true })).json();
    expect(skip).toMatchObject({ existing: "skip", wouldCreate: 1, wouldUpdate: 0, duplicateCount: 3 });

    const pre = (await imp({ csv: sheet, dryRun: true, existing: "update" })).json();
    expect(pre).toMatchObject({ existing: "update", wouldCreate: 1, wouldUpdate: 2, updated: 0, unchangedCount: 1, keptCount: 1 });
    expect(pre.kept[0]).toMatchObject({ row: 3, fields: ["name", "email"] });
    expect((await leadOf("+919800000001")).email).toBeNull(); // dry run wrote nothing

    const res = (await imp({ csv: sheet, existing: "update" })).json();
    expect(res).toMatchObject({ created: 1, updated: 2, unchangedCount: 1 });
    expect(res.updatedRows.find((u: any) => u.row === 2).changes).toEqual(["name", "email", "notes", "stage", "tags"]);

    const sanjay = await leadOf("+919800000001");
    expect(sanjay).toMatchObject({ display_name: "Sanjay Wankhede", name_is_placeholder: 0, email: "sanjay@x.in", stage_id: stages[1]!.id, notes: "Roof 600 sqft" });
    expect(sanjay.tags).toEqual(["3kw", "meta", "subsidy"]);
    const r2 = await leadOf("+919800000002");
    expect(r2).toMatchObject({ display_name: "Rekha Bhonsle", email: "rekha@team.in", stage_id: stages[1]!.id, notes: "Prefers Hindi\n\nShadow from water tank" });
    expect(r2.tags).toEqual(["5kw", "meta"]);
    // Quiet stage move: no automation event unless asked.
    expect((await db.prepare("SELECT COUNT(*) AS n FROM automation_event WHERE type = 'stage_entered'").get() as { n: number }).n).toBe(0);

    // Same file again: nothing new.
    const again = (await imp({ csv: sheet, existing: "update", dryRun: true })).json();
    expect(again).toMatchObject({ wouldCreate: 0, wouldUpdate: 0, unchangedCount: 4 });
  });

  it("runStageRules emits stage_entered (origin import) for moved leads only", async () => {
    await imp({ csv: "name,phone\nA,9800000011\nB,9800000012\n" });
    const rule = await app.inject({
      method: "POST", url: "/api/v1/automation-rules", headers,
      payload: { name: "Survey booked", trigger: { type: "stage_entered", stageId: stages[2]!.id }, actions: { moveStageId: stages[stages.length - 1]!.id } },
    });
    expect(rule.statusCode, rule.body).toBe(201);
    // Without runStageRules the move is quiet.
    const quiet = (await imp({ csv: `phone,stage\n9800000012,${stages[2]!.name}\n`, existing: "update" })).json();
    expect(quiet.updated).toBe(1);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM automation_event").get() as { n: number }).n).toBe(0);
    const csv = `phone,stage\n9800000011,${stages[2]!.name}\n9800000012,${stages[2]!.name}\n`;
    const r = (await imp({ csv, existing: "update", runStageRules: true })).json();
    expect(r.updated).toBe(1);
    const ev = await db.prepare("SELECT type, origin, stage_id FROM automation_event").all() as any[]; // 0012 was already there
    expect(ev).toEqual([{ type: "stage_entered", origin: "import", stage_id: stages[2]!.id }]);
  });

  it("unknown stage names are reported; new rows use the default stage, existing leads stay", async () => {
    await imp({ csv: "name,phone\nA,9800000021\n" });
    const csv = "name,phone,stage\nA,9800000021,Survey Pending\nB,9800000022,survey pending\nC,9800000023,\n";
    const r = (await imp({ csv, existing: "update", stageId: stages[0]!.id })).json();
    expect(r.unknownStageCount).toBe(2);
    expect(r.unknownStageNames).toEqual(["Survey Pending", "survey pending"]);
    expect(r.unknownStages[0]).toEqual({ row: 2, stage: "Survey Pending" });
    expect(r.created).toBe(2);
    expect((await leadOf("+919800000021")).stage_id).toBe(stages[0]!.id);
    expect((await leadOf("+919800000022")).stage_id).toBe(stages[0]!.id);
  });

  it("archived leads are not edited (offered for restore); two numbers of one lead merge into one update", async () => {
    await imp({ csv: "name,phone\nArchived,9800000031\nTwo Numbers,9800000032\n" });
    const arch = await leadOf("+919800000031");
    await app.inject({ method: "POST", url: `/api/v1/leads/${arch.id}/archive`, headers });
    const two = await leadOf("+919800000032");
    const add = await app.inject({ method: "POST", url: `/api/v1/leads/${two.id}/phones`, headers, payload: { e164: "+919800000033" } });
    expect(add.statusCode, add.body).toBeLessThan(300);

    const csv = "phone,tags,notes\n9800000031,hot,x\n9800000032,office,Office number\n9800000033,home,Home number\n";
    const r = (await imp({ csv, existing: "update" })).json();
    expect(r).toMatchObject({ archivedDuplicateCount: 1, updated: 1, wouldUpdate: 1 });
    expect((await leadOf("+919800000031")).tags).toEqual([]);
    const t = await leadOf("+919800000032");
    expect(t.tags).toEqual(["home", "office"]);
    expect(t.notes).toBe("Office number\n\nHome number");
  });

  it("10,000-row refreshed sheet updates 10,000 existing leads in one request", async () => {
    const phones = Array.from({ length: 10_000 }, (_, i) => `98${String(10_000_000 + i).slice(-8)}`);
    expect((await imp({ csv: "phone\n" + phones.join("\n") })).json().created).toBe(10_000);
    const csv = "phone,tags,campaign\n" + phones.map((p) => `${p},dec-subsidy,pm-surya-ghar`).join("\n");
    const t0 = Date.now();
    const r = (await imp({ csv, existing: "update" })).json();
    expect(r).toMatchObject({ created: 0, updated: 10_000 });
    expect(r.updatedRows.length).toBe(200);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM lead_tag WHERE tag = 'dec-subsidy'").get() as { n: number }).n).toBe(10_000);
    expect(Date.now() - t0).toBeLessThan(20_000);
  }, 60_000);

  it("rejects an unknown existing mode", async () => {
    const r = await imp({ csv: "phone\n9800000041\n", existing: "overwrite" });
    expect(r.statusCode).toBe(400);
  });
});
