import { describe, expect, it } from "vitest";
import { readSessionDirectoryChanged, SESSION_DIRECTORY_CHANGED } from "./session-directory-bridge";

const source = {} as Window;
const origin = "http://localhost:3000";
const event = {
  source,
  origin,
  data: { type: SESSION_DIRECTORY_CHANGED, session: { id: "session-1", cwd: "/work/project" } },
};

describe("session directory bridge", () => {
  it("reads the selected session and clears it when leaving the conversation", () => {
    expect(readSessionDirectoryChanged(event, origin, source)).toEqual({ session: event.data.session });
    expect(readSessionDirectoryChanged({ ...event, data: { ...event.data, session: null } }, origin, source)).toEqual({ session: null });
  });

  it("ignores messages outside the Agents frame", () => {
    expect(readSessionDirectoryChanged(event, origin, {} as Window)).toBeNull();
    expect(readSessionDirectoryChanged(event, origin, null)).toBeNull();
    expect(readSessionDirectoryChanged(event, "https://unrelated.example", source)).toBeNull();
  });

  it("keeps the selected session while its directory is missing or virtual", () => {
    for (const cwd of [null, "codex:recent"]) {
      expect(readSessionDirectoryChanged({ ...event, data: { ...event.data, session: { ...event.data.session, cwd } } }, origin, source))
        .toEqual({ session: { id: "session-1", cwd: null } });
    }
  });
});
