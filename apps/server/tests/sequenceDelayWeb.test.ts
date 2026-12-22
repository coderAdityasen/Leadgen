import { describe, it, expect } from "vitest";
import {
  delayToInput,
  formatDelay,
  inputToDelaySeconds,
  maxForUnit,
  switchUnit,
} from "../../web/src/sequenceDelay.js";

// SD1: sequence step delay editor in Hours / Days (no seconds).
describe("web sequence delay helpers (hours / days)", () => {
  it("converts hours and days to seconds", () => {
    expect(inputToDelaySeconds("1", "hours")).toBe(3600);
    expect(inputToDelaySeconds("4", "hours")).toBe(14400);
    expect(inputToDelaySeconds("1.5", "hours")).toBe(5400);
    expect(inputToDelaySeconds("0.5", "hours")).toBe(1800);
    expect(inputToDelaySeconds("1", "days")).toBe(86400);
    expect(inputToDelaySeconds("3", "days")).toBe(259200);
    expect(inputToDelaySeconds("0.5", "days")).toBe(43200);
    expect(inputToDelaySeconds("1,5", "hours")).toBe(5400);
    expect(inputToDelaySeconds(2, "days")).toBe(172800);
  });

  it("allows 0 (immediate) and treats blank / invalid / negative as 0", () => {
    expect(inputToDelaySeconds("0", "hours")).toBe(0);
    expect(inputToDelaySeconds("0", "days")).toBe(0);
    expect(inputToDelaySeconds("", "hours")).toBe(0);
    expect(inputToDelaySeconds("abc", "days")).toBe(0);
    expect(inputToDelaySeconds("-3", "hours")).toBe(0);
  });

  it("clamps to the server limit of 30 days", () => {
    expect(inputToDelaySeconds("31", "days")).toBe(2_592_000);
    expect(inputToDelaySeconds("1000", "hours")).toBe(2_592_000);
    expect(maxForUnit("days")).toBe(30);
    expect(maxForUnit("hours")).toBe(720);
  });

  it("initialises existing steps: 0 -> 0 hours, whole days -> days, else hours", () => {
    expect(delayToInput(0)).toEqual({ value: "0", unit: "hours" });
    expect(delayToInput(86400)).toEqual({ value: "1", unit: "days" });
    expect(delayToInput(172800)).toEqual({ value: "2", unit: "days" });
    expect(delayToInput(2592000)).toEqual({ value: "30", unit: "days" });
    expect(delayToInput(3600)).toEqual({ value: "1", unit: "hours" });
    expect(delayToInput(14400)).toEqual({ value: "4", unit: "hours" });
    expect(delayToInput(5400)).toEqual({ value: "1.5", unit: "hours" });
  });

  it("shows old sub-hour delays (seconds) as fractional hours without float noise", () => {
    expect(delayToInput(1800)).toEqual({ value: "0.5", unit: "hours" });
    expect(delayToInput(1200)).toEqual({ value: "0.33", unit: "hours" });
    expect(delayToInput(60)).toEqual({ value: "0.02", unit: "hours" });
  });

  it("round-trips hours and days through seconds", () => {
    for (const [v, u] of [["2", "hours"], ["1.5", "hours"], ["3", "days"], ["0", "hours"]] as const) {
      const back = delayToInput(inputToDelaySeconds(v, u));
      if (v === "0") expect(back).toEqual({ value: "0", unit: "hours" });
      else expect(back).toEqual({ value: v, unit: u });
    }
  });

  it("switching the toggle keeps the same delay", () => {
    expect(switchUnit({ value: "48", unit: "hours" }, "days")).toEqual({ value: "2", unit: "days" });
    expect(switchUnit({ value: "2", unit: "days" }, "hours")).toEqual({ value: "48", unit: "hours" });
    expect(switchUnit({ value: "12", unit: "hours" }, "days")).toEqual({ value: "0.5", unit: "days" });
    expect(switchUnit({ value: "0", unit: "hours" }, "days")).toEqual({ value: "0", unit: "days" });
    expect(switchUnit({ value: "", unit: "hours" }, "days")).toEqual({ value: "", unit: "days" });
    expect(switchUnit({ value: "5", unit: "hours" }, "hours")).toEqual({ value: "5", unit: "hours" });
  });

  it("labels delays in hours / days, Immediate for 0", () => {
    expect(formatDelay(0)).toBe("Send immediately on enroll");
    expect(formatDelay(-5)).toBe("Send immediately on enroll");
    expect(formatDelay(3600)).toBe("Wait 1 hour");
    expect(formatDelay(14400)).toBe("Wait 4 hours");
    expect(formatDelay(5400)).toBe("Wait 1.5 hours");
    expect(formatDelay(1800)).toBe("Wait 0.5 hours");
    expect(formatDelay(86400)).toBe("Wait 1 day");
    expect(formatDelay(172800)).toBe("Wait 2 days");
    expect(formatDelay(129600)).toBe("Wait 1.5 days");
  });
});
