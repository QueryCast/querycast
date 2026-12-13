import { describe, expect, it } from "vitest";
import { addMonths, monthGrid, orderedRange, shortRange } from "./datePicker";

describe("date picker helpers", () => {
  it("month grids start on Monday, pad with neighbouring days, and are always six weeks", () => {
    const dec = monthGrid("2024-12");
    expect(dec).toHaveLength(42);
    // 1 Dec 2024 is a Sunday: six days of November come first.
    expect(dec[0]).toEqual({ date: "2024-11-25", inMonth: false });
    expect(dec[6]).toEqual({ date: "2024-12-01", inMonth: true });
    expect(dec.filter((d) => d.inMonth)).toHaveLength(31);
  });

  it("month grids honour Sunday and Saturday week starts", () => {
    const sun = monthGrid("2024-12", "sunday");
    expect(sun).toHaveLength(42);
    expect(sun[0]).toEqual({ date: "2024-12-01", inMonth: true });

    const sat = monthGrid("2024-12", "saturday");
    expect(sat).toHaveLength(42);
    expect(sat[0]).toEqual({ date: "2024-11-30", inMonth: false });
    expect(sat[1]).toEqual({ date: "2024-12-01", inMonth: true });
  });

  it("adds months across years", () => {
    expect(addMonths("2024-12", 1)).toBe("2025-01");
    expect(addMonths("2024-01", -1)).toBe("2023-12");
    expect(addMonths("2024-03", -14)).toBe("2023-01");
  });

  it("short range labels drop the year in the latest data's year and keep it otherwise", () => {
    // Spacing around the dash varies by ICU version (thin spaces or none), so compare with it normalised.
    const label = (...args: Parameters<typeof shortRange>) => shortRange(...args).replace(/\s*–\s*/g, " – ").replace(/\s/g, " ");
    expect(label("2024-12-01", "2024-12-30", "2024", "en-GB")).toBe("1 – 30 Dec");
    expect(label("2024-10-02", "2024-12-30", "2024", "en-GB")).toBe("2 Oct – 30 Dec");
    expect(label("2024-12-29", "2024-12-29", "2024", "en-GB")).toBe("29 Dec");
    expect(label("2023-12-01", "2023-12-31", "2024", "en-GB")).toBe("1 – 31 Dec 2023");
    expect(label("2023-12-01", "2024-01-31", "2024", "en-GB")).toBe("1 Dec 2023 – 31 Jan 2024");
  });

  it("orders picked days", () => {
    expect(orderedRange("2024-12-30", "2024-12-01")).toEqual({ from: "2024-12-01", to: "2024-12-30" });
  });
});
