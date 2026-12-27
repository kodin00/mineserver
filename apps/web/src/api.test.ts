import { afterEach, describe, expect, it, vi } from "vitest";
import { formatBytes, upload } from "./api";

describe("formatBytes", () => {
  it("formats file and backup sizes for the panel", () => {
    expect(formatBytes(800)).toBe("800 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
  });
});

describe("upload", () => {
  function stubRequest(status: number, responseText: string) {
    const headers: Record<string, string> = {};
    class FakeRequest {
      status = status;
      responseText = responseText;
      upload: { onprogress?: (event: unknown) => void } = {};
      onload?: () => void;
      open() {}
      setRequestHeader(name: string, value: string) {
        headers[name] = value;
      }
      send() {
        this.upload.onprogress?.({
          lengthComputable: true,
          loaded: 43,
          total: 100,
        });
        this.onload?.();
      }
    }
    vi.stubGlobal("XMLHttpRequest", FakeRequest);
    vi.stubGlobal("document", { cookie: "ms_csrf=token" });
    return headers;
  }
  afterEach(() => vi.unstubAllGlobals());

  it("reports progress and returns the response", async () => {
    const headers = stubRequest(202, '{"id":"one"}');
    const progress: number[] = [];
    await expect(
      upload("/api/x", new FormData(), (percent) => progress.push(percent)),
    ).resolves.toEqual({ id: "one" });
    expect(progress).toEqual([43]);
    expect(headers["x-csrf-token"]).toBe("token");
  });

  it("explains API and proxy errors", async () => {
    stubRequest(409, '{"error":"Stop the server"}');
    await expect(upload("/api/x", new FormData(), () => {})).rejects.toThrow(
      "Stop the server",
    );
    stubRequest(413, "<html></html>");
    await expect(upload("/api/x", new FormData(), () => {})).rejects.toThrow(
      /larger than/,
    );
  });
});
