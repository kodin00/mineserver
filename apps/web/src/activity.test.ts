import { describe, expect, it } from "vitest";
import { activityLabel, formatElapsed } from "./activity";

describe("activity display", () => {
  it("names known and unknown processes", () => {
    expect(activityLabel("scheduled-backup")).toBe("Scheduled backup");
    expect(activityLabel("file-upload")).toBe("File upload");
  });

  it("formats elapsed time", () => {
    expect(formatElapsed(5)).toBe("5s");
    expect(formatElapsed(125)).toBe("2m 5s");
    expect(formatElapsed(3_720)).toBe("1h 2m");
  });
});
