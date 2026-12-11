import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import type { Db } from "../src/db.js";
import type { FastifyInstance } from "fastify";
import { setupAdmin } from "./helpers.js";

// 2026-12-11 complaint: deleting a lead's primary number left the other numbers on the lead
// with none marked primary, so send / schedule / enroll answered "Lead has no primary phone".
// Deleting the only number removed the identity, and the customer's next WhatsApp message
// created a second lead.

describe("deleting a phone number on a lead", () => {
  let app: FastifyInstance;
  let db: Db;
  let headers: Record<string, string>;
  let stageId: string;

  beforeEach(async () => {
    db = await openDb({ path: ":memory:" });
    app = await buildApp({ db, logLevel: "silent" });
    const setupRes = await setupAdmin(app, {
      password: "supersecretpassword123",
      displayName: "Phone Delete Desk",
      timezone: "Asia/Kolkata",
      defaultCountry: "IN",
    });
    headers = { cookie: `leaddesk_session=${setupRes.cookies[0]!.value}`, "x-leaddesk-client": "web" };
    stageId = (await app.inject({ method: "GET", url: "/api/v1/stages", headers })).json().items[0].id;
  });
  afterEach(async () => {
    await app.close();
  });

  async function lead(displayName: string, phone: string) {
    const res = await app.inject({ method: "POST", url: "/api/v1/leads", headers, payload: { displayName, phoneE164: phone, stageId } });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  async function phones(leadId: string) {
    const res = await app.inject({ method: "GET", url: `/api/v1/leads/${leadId}`, headers });
    expect(res.statusCode).toBe(200);
    return res.json().phones as { id: string; e164: string | null; primary: boolean }[];
  }

  it("promotes another number when the primary is deleted", async () => {
    const id = await lead("Meera Shah", "+919811100001");
    const add = await app.inject({ method: "POST", url: `/api/v1/leads/${id}/phones`, headers, payload: { e164: "+919811100002" } });
    expect(add.statusCode).toBe(201);
    const before = await phones(id);
    const primary = before.find((p) => p.primary)!;
    const other = before.find((p) => !p.primary)!;

    const del = await app.inject({ method: "DELETE", url: `/api/v1/phones/${primary.id}`, headers });
    expect(del.statusCode).toBe(200);
    expect(del.json().promotedPhoneId).toBe(other.id);

    const after = await phones(id);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(other.id);
    expect(after[0]!.primary).toBe(true);

    const send = await app.inject({
      method: "POST",
      url: `/api/v1/leads/${id}/send`,
      headers: { ...headers, "idempotency-key": "phone-delete-send-1" },
      payload: { body: "Namaste, your quotation is ready." },
    });
    expect(send.statusCode).toBe(201);
  });

  it("refuses to delete the lead's only number", async () => {
    const id = await lead("Karan Mehta", "+919811100003");
    const only = (await phones(id))[0]!;
    const del = await app.inject({ method: "DELETE", url: `/api/v1/phones/${only.id}`, headers });
    expect(del.statusCode).toBe(409);
    expect(del.json().error.code).toBe("last_phone");
    expect(del.json().error.details.leadId).toBe(id);
    const after = await phones(id);
    expect(after).toHaveLength(1);
    expect(after[0]!.primary).toBe(true);
  });

  it("deleting a non-primary number leaves the primary unchanged", async () => {
    const id = await lead("Anita Rao", "+919811100004");
    await app.inject({ method: "POST", url: `/api/v1/leads/${id}/phones`, headers, payload: { e164: "+919811100005" } });
    const before = await phones(id);
    const primary = before.find((p) => p.primary)!;
    const other = before.find((p) => !p.primary)!;
    const del = await app.inject({ method: "DELETE", url: `/api/v1/phones/${other.id}`, headers });
    expect(del.statusCode).toBe(200);
    expect(del.json().promotedPhoneId).toBeNull();
    const after = await phones(id);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(primary.id);
    expect(after[0]!.primary).toBe(true);
  });

  it("still refuses when a queued message points at the number", async () => {
    const id = await lead("Rohit Jain", "+919811100006");
    await app.inject({ method: "POST", url: `/api/v1/leads/${id}/phones`, headers, payload: { e164: "+919811100007" } });
    const send = await app.inject({
      method: "POST",
      url: `/api/v1/leads/${id}/send`,
      headers: { ...headers, "idempotency-key": "phone-delete-queued-1" },
      payload: { body: "Following up on the booking." },
    });
    expect(send.statusCode).toBe(201);
    const primary = (await phones(id)).find((p) => p.primary)!;
    const del = await app.inject({ method: "DELETE", url: `/api/v1/phones/${primary.id}`, headers });
    expect(del.statusCode).toBe(409);
    expect((await phones(id)).some((p) => p.id === primary.id && p.primary)).toBe(true);
  });

  it("returns 404 for an unknown phone", async () => {
    const del = await app.inject({ method: "DELETE", url: "/api/v1/phones/phn_missing", headers });
    expect(del.statusCode).toBe(404);
  });
});
