// @vitest-environment jsdom
/** Where a web save goes: the user's own file, or — said plainly — a downloaded copy. */
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorStore } from "../src/editor/store";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
afterEach(() => { vi.restoreAllMocks(); delete (window as Any).showSaveFilePicker; });

function setup(): { s: Any; down: Any; toast: () => string } {
  const s: Any = new EditorStore({ label: "t", async load() { return []; }, async save() { /* no-op */ } } as Any);
  s.newDocument("diagram");
  const down = vi.spyOn(s, "download").mockImplementation(() => undefined);
  const t = vi.spyOn(s, "toast");
  return { s, down, toast: () => String(t.mock.calls.at(-1)?.[0]) };
}
function file(query: string, request: string | Error): { handle: Any; written: () => number } {
  let n = 0;
  return { written: () => n, handle: {
    name: "map.rnode",
    queryPermission: async () => query,
    requestPermission: async () => { if (request instanceof Error) throw request; return request; },
    createWritable: async () => ({ write: async () => undefined, close: async () => { n++; }, abort: async () => undefined }),
  } };
}
const expired = async (): Promise<never> => { throw Object.assign(new DOMException("Must be handling a user gesture", "SecurityError")); };

describe("web save target", () => {
  it("writes the same file every time", async () => {
    const { s, down, toast } = setup();
    const f = file("granted", "granted");
    const pick = vi.fn(async () => f.handle);
    (window as Any).showSaveFilePicker = pick;
    for (let i = 0; i < 3; i++) await s.saveNow();
    expect(pick).toHaveBeenCalledTimes(1);
    expect(f.written()).toBe(3);
    expect(down).not.toHaveBeenCalled();
    expect(toast()).toBe("Saved");
  });

  it("never downloads a second file when permission is refused or cannot be asked", async () => {
    for (const answer of ["denied", "prompt", new DOMException("no gesture", "SecurityError")]) {
      const { s, down, toast } = setup();
      const f = file("prompt", answer as Any);
      vi.spyOn(s, "loadFileHandle").mockResolvedValue(f.handle);
      (window as Any).showSaveFilePicker = expired;
      await s.saveNow();
      expect(down).not.toHaveBeenCalled();
      expect(toast()).toMatch(/not updated|not saved/i);
      expect(s.state.sync).toBe("dirty");
    }
  });

  it("lets another file be chosen when the old one is blocked", async () => {
    const { s, down } = setup();
    const blocked = file("denied", "denied"), other = file("granted", "granted");
    vi.spyOn(s, "loadFileHandle").mockResolvedValue(blocked.handle);
    (window as Any).showSaveFilePicker = async () => other.handle;
    await s.saveNow();
    expect(other.written()).toBe(1);
    expect(down).not.toHaveBeenCalled();
  });

  it("says it downloaded a copy when the browser cannot write files", async () => {
    const { s, down, toast } = setup();
    await s.saveNow();
    expect(down).toHaveBeenCalledTimes(1);
    expect(toast()).toMatch(/download/i);
  });
});
