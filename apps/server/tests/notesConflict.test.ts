import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { sha256 } from "../src/auth.js";
import { KEEP_BOTH_MARKER, mergeNotes, parseNotesConcurrency } from "../src/leadNotes.js";
import type { Db } from "../src/db.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";
import {
  KEEP_BOTH_MARKER as WEB_MARKER,
  afterNotesSave,
  keepBothText,
  notesConflictFrom,
  notesDirty,
  notesSaveBody,
  refreshNotes,
  resolveConflict,
} from "../../web/src/leadNotes.js";
import { UPDATE_LEAD_FIELDS } from "../../extension/src/crmFields.js";

// 2026-12-14 complaint (dental clinic): the receptionist saved "wants Saturday 11am, mother
// also needs cleaning" from the WhatsApp panel; the doctor then saved the lead page he had open
// since morning ("quoted Rs 18,000 aligners") and the receptionist's note was gone. Both
// screens sent the whole notes text and the last save silently won.

describe("mergeNotes", () => {
  it("saves normally when nobody else changed the notes", () => {
    expect(mergeNotes("a", "a\nb", "a")).toEqual({ kind: "ok", notes: "a\nb", merged: false });
  });
  it("keeps both when both sides only added at the end", () => {
    const r = mergeNotes("Root canal enquiry", "Root canal enquiry\nQuoted 18k aligners", "Root canal enquiry\nWants Saturday 11am");
    expect(r).toEqual({ kind: "ok", notes: "Root canal enquiry\nWants Saturday 11am\nQuoted 18k aligners", merged: true });
  });
  it("adds on its own line when the base was empty", () => {
    expect(mergeNotes("", "Mine", "Theirs")).toEqual({ kind: "ok", notes: "Theirs\nMine", merged: true });
  });
  it("does not repeat the same addition saved twice", () => {
    expect(mergeNotes("a", "a\nsame", "a\nsame ").kind).toBe("ok");
    expect(mergeNotes("a", "a\nsame", "a\nsame")).toEqual({ kind: "ok", notes: "a\nsame", merged: false });
  });
  it("keeps the current notes when I changed nothing", () => {
    expect(mergeNotes("a", "a", "a b")).toEqual({ kind: "ok", notes: "a b", merged: false });
  });
  it("reports a conflict when the edits overlap", () => {
    expect(mergeNotes("Budget 10k", "Budget 12k", "Budget 15k")).toEqual({ kind: "conflict", current: "Budget 15k" });
  });
  it("keep_both puts my text under a marker", () => {
    const r = mergeNotes("Budget 10k", "Budget 12k", "Budget 15k\n", true);
    expect(r).toEqual({ kind: "ok", notes: `Budget 15k\n\n${KEEP_BOTH_MARKER}\nBudget 12k`, merged: true });
  });
  it("refuses a merge longer than 10,000 characters", () => {
    expect(mergeNotes("", "x".repeat(6000), "y".repeat(6000)).kind).toBe("too_long");
  });
  it("validates notesBase / notesOnConflict", () => {
    expect(parseNotesConcurrency({})).toEqual({ ok: true, base: null, keepBoth: false });
    expect(parseNotesConcurrency({ notesBase: "", notesOnConflict: "keep_both" })).toEqual({ ok: true, base: "", keepBoth: true });
    expect(parseNotesConcurrency({ notesBase: 5 }).ok).toBe(false);
    expect(parseNotesConcurrency({ notesOnConflict: "overwrite" }).ok).toBe(false);
  });
});

describe("saving lead notes from two screens", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  const deviceToken = "dev-token-notes-123456";
  const dev = { authorization: `Bearer ${deviceToken}` };
  let leadId: string;

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const setup = await setupAdmin(app, {
      password: "supersecretpassword123",
      displayName: "Smile Dental",
      timezone: "Asia/Kolkata",
      defaultCountry: "IN",
    });
    headers = { cookie: `leaddesk_session=${setup.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    const now = Date.now();
    await db.prepare(`
      INSERT INTO extension_device (id, label, token_hash, paired_at, last_seen_at, authenticated)
      VALUES ('dev_01J00000000000000000000NTS', 'Reception', ?, ?, ?, 1)
    `).run(sha256(deviceToken), now, now);
    const stageId = (await app.inject({ method: "GET", url: "/api/v1/stages", headers })).json().items[0].id;
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/leads",
      headers,
      payload: { displayName: "Ritu Malhotra", phoneE164: "+919876500011", stageId, notes: "Root canal enquiry" },
    });
    expect(res.statusCode).toBe(201);
    leadId = res.json().id;
  });
  afterEach(async () => {
    await app.close();
  });

  const notesNow = async () => (await app.inject({ method: "GET", url: `/api/v1/leads/${leadId}`, headers })).json().notes as string;
  const panelSave = (payload: Record<string, unknown>) =>
    app.inject({ method: "PATCH", url: `/api/v1/extension/crm/leads/${leadId}`, headers: dev, payload });
  const pageSave = (payload: Record<string, unknown>) =>
    app.inject({ method: "PATCH", url: `/api/v1/leads/${leadId}`, headers, payload });

  it("a stale lead page no longer wipes a note saved from the WhatsApp panel", async () => {
    const opened = await notesNow();
    const p = await panelSave({ notes: `${opened}\nWants Saturday 11am`, notesBase: opened, notesOnConflict: "keep_both" });
    expect(p.statusCode).toBe(200);
    expect(p.json().lead.notes).toBe("Root canal enquiry\nWants Saturday 11am");

    const w = await pageSave({ notes: `${opened}\nQuoted 18k aligners`, notesBase: opened });
    expect(w.statusCode).toBe(200);
    expect(w.json().notes).toBe("Root canal enquiry\nWants Saturday 11am\nQuoted 18k aligners");
  });

  it("overlapping edits get 409 notes_conflict with the current notes and change nothing", async () => {
    const opened = await notesNow();
    await pageSave({ notes: "Implant enquiry, budget 40k", notesBase: opened });
    const w = await pageSave({ notes: "Root canal done, follow up", notesBase: opened, stageId: undefined });
    expect(w.statusCode).toBe(409);
    expect(w.json().error.code).toBe("notes_conflict");
    expect(w.json().error.details.currentNotes).toBe("Implant enquiry, budget 40k");
    expect(await notesNow()).toBe("Implant enquiry, budget 40k");
  });

  it("a conflict does not apply the other fields of the same save either", async () => {
    const before = (await app.inject({ method: "GET", url: `/api/v1/leads/${leadId}`, headers })).json();
    await pageSave({ notes: "Changed elsewhere", notesBase: "Root canal enquiry" });
    const w = await pageSave({ notes: "Mine", notesBase: "Root canal enquiry", displayName: "Ritu M." });
    expect(w.statusCode).toBe(409);
    const after = (await app.inject({ method: "GET", url: `/api/v1/leads/${leadId}`, headers })).json();
    expect(after.displayName).toBe(before.displayName);
  });

  it("the WhatsApp panel keeps both on overlap instead of losing what the receptionist typed", async () => {
    await pageSave({ notes: "Budget 15k", notesBase: "Root canal enquiry" });
    const p = await panelSave({ notes: "Budget 12k", notesBase: "Root canal enquiry", notesOnConflict: "keep_both" });
    expect(p.statusCode).toBe(200);
    expect(p.json().lead.notes).toBe(`Budget 15k\n\n${KEEP_BOTH_MARKER}\nBudget 12k`);
  });

  it("saves without notesBase still replace (API clients, unchanged behaviour)", async () => {
    await pageSave({ notes: "X", notesBase: "Root canal enquiry" });
    const w = await pageSave({ notes: "Replaced" });
    expect(w.statusCode).toBe(200);
    expect(await notesNow()).toBe("Replaced");
  });

  it("rejects a bad notesOnConflict value", async () => {
    const w = await pageSave({ notes: "x", notesBase: "Root canal enquiry", notesOnConflict: "force" });
    expect(w.statusCode).toBe(400);
  });

  it("409 notes_too_long when both versions together pass 10,000 characters", async () => {
    await pageSave({ notes: `Root canal enquiry${"a".repeat(6000)}`, notesBase: "Root canal enquiry" });
    const w = await pageSave({ notes: `Root canal enquiry${"b".repeat(6000)}`, notesBase: "Root canal enquiry" });
    expect(w.statusCode).toBe(409);
    expect(w.json().error.code).toBe("notes_too_long");
  });
});

describe("web lead page notes helpers", () => {
  it("uses the same marker as the server", () => {
    expect(WEB_MARKER).toBe(KEEP_BOTH_MARKER);
  });
  it("a refresh keeps unsaved typing and its original base", () => {
    const typing = { text: "old\nmine", base: "old" };
    expect(refreshNotes(typing, "old\ntheirs", false)).toEqual(typing);
    expect(refreshNotes({ text: "old", base: "old" }, "old\ntheirs", false)).toEqual({ text: "old\ntheirs", base: "old\ntheirs" });
    expect(refreshNotes(typing, "server", true)).toEqual({ text: "server", base: "server" });
    expect(notesDirty(typing)).toBe(true);
    expect(notesSaveBody(typing)).toEqual({ notes: "old\nmine", notesBase: "old" });
  });
  it("tells the operator when the server merged", () => {
    expect(afterNotesSave("a", "a").message).toBeNull();
    const r = afterNotesSave("a\nmine", "a\ntheirs\nmine");
    expect(r.edit).toEqual({ text: "a\ntheirs\nmine", base: "a\ntheirs\nmine" });
    expect(r.message).toMatch(/both are kept/);
  });
  it("reads a 409 and offers keep both / mine / theirs", () => {
    expect(notesConflictFrom({ code: "validation" }, "m")).toBeNull();
    const c = notesConflictFrom({ code: "notes_conflict", details: { currentNotes: "Budget 15k" } }, "Budget 12k")!;
    expect(c).toEqual({ mine: "Budget 12k", theirs: "Budget 15k" });
    expect(keepBothText(c)).toBe(`Budget 15k\n\n${KEEP_BOTH_MARKER}\nBudget 12k`);
    expect(resolveConflict(c, "mine")).toEqual({ edit: { text: "Budget 12k", base: "Budget 15k" }, save: true });
    expect(resolveConflict(c, "theirs")).toEqual({ edit: { text: "Budget 15k", base: "Budget 15k" }, save: false });
    expect(resolveConflict(c, "keep_both").save).toBe(true);
    expect(keepBothText({ mine: "x", theirs: "" })).toBe("x");
  });
  it("the extension passes notesBase / notesOnConflict through to the server", () => {
    expect(UPDATE_LEAD_FIELDS).toContain("notesBase");
    expect(UPDATE_LEAD_FIELDS).toContain("notesOnConflict");
  });
});
