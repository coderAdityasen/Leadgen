import { describe, it, expect } from "vitest";
import { followUpLabel, fromLocalInput, isFollowUpFilter, quickFollowUps, toLocalInput } from "../../web/src/followUp.js";

// Pure helpers behind the follow-up chip, the lead-page picker and the board filter (web).
describe("web follow-up helpers", () => {
  const now = new Date(2026, 11, 4, 14, 0, 0); // Fri 4 Dec 2026, 2:00 pm local

  it("labels overdue, today, tomorrow and later follow-ups", () => {
    expect(followUpLabel(null, now)).toBeNull();
    expect(followUpLabel("garbage", now)).toBeNull();
    expect(followUpLabel(new Date(2026, 11, 4, 11, 0).toISOString(), now)).toMatchObject({ tone: "overdue" });
    expect(followUpLabel(new Date(2026, 11, 3, 16, 0).toISOString(), now)!.text).toMatch(/^Overdue · 3 Dec/);
    expect(followUpLabel(new Date(2026, 11, 4, 16, 0).toISOString(), now)).toMatchObject({ tone: "today" });
    expect(followUpLabel(new Date(2026, 11, 4, 16, 0).toISOString(), now)!.text).toMatch(/^Today · /);
    expect(followUpLabel(new Date(2026, 11, 5, 10, 0).toISOString(), now)!.text).toMatch(/^Tomorrow · /);
    const later = followUpLabel(new Date(2026, 11, 7, 11, 0).toISOString(), now)!;
    expect(later.tone).toBe("upcoming");
    expect(later.text).toContain("7");
  });

  it("quick picks: 2 hours, tomorrow 10 am, in 3 days, next Monday", () => {
    const q = quickFollowUps(now);
    expect(q.map((x) => x.label)).toEqual(["In 2 hours", "Tomorrow 10 am", "In 3 days", "Next Monday"]);
    expect(new Date(q[0]!.iso).getHours()).toBe(16);
    expect(new Date(q[1]!.iso).getTime()).toBe(new Date(2026, 11, 5, 10, 0).getTime());
    expect(new Date(q[2]!.iso).getTime()).toBe(new Date(2026, 11, 7, 10, 0).getTime());
    expect(new Date(q[3]!.iso).getTime()).toBe(new Date(2026, 11, 7, 10, 0).getTime()); // Friday -> Monday 7th
    // On a Monday, "next Monday" is a week later, not today.
    const monday = quickFollowUps(new Date(2026, 11, 7, 9, 0));
    expect(new Date(monday[3]!.iso).getTime()).toBe(new Date(2026, 11, 14, 10, 0).getTime());
  });

  it("round-trips the datetime-local input and validates filters", () => {
    const iso = new Date(2026, 11, 7, 11, 5).toISOString();
    expect(toLocalInput(iso)).toBe("2026-12-07T11:05");
    expect(fromLocalInput("2026-12-07T11:05")).toBe(iso);
    expect(fromLocalInput("")).toBeNull();
    expect(fromLocalInput("7/12/2026")).toBeNull();
    expect(toLocalInput(null)).toBe("");
    expect(isFollowUpFilter("due")).toBe(true);
    expect(isFollowUpFilter("")).toBe(false);
    expect(isFollowUpFilter("tomorrow")).toBe(false);
    expect(isFollowUpFilter(null)).toBe(false);
  });
});
