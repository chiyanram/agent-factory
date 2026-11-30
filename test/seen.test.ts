import { describe, expect, it } from "vitest";
import type { ApprovalRecord } from "../src/core/approval.js";
import type { Event } from "../src/core/dispatch/event.js";
import { seenLines } from "../src/core/dispatch/seen.js";
import { approvalKey } from "../src/core/dispatch/shared.js";
import type { Note } from "../src/core/notes.js";

const HASH = "a".repeat(64);
const HEAD = "1111111122222222";
const approved: ApprovalRecord = {
  version: 3,
  kind: "approval",
  project: "ledger",
  ticket: "PROJ-1",
  spec_hash: HASH,
  by: "ram",
  via: "terminal",
  at: "2026-11-07T08:00:00Z",
};
const COPY = `[coordinator] approved by ram via terminal, the hash ${HASH}`;
const PING = "[coordinator] ready for you at 11111111: the gate is green; review and merge";
const note = (body: string, at: string): Note => ({ body, author: { name: "ram" }, at });
const seen = (ours: readonly Note[], events: readonly Event[] = []) =>
  seenLines({ events, ours, approved, head: HEAD });

describe("seenLines", () => {
  it("reads back the shared copy and the ping our own notes hold", () => {
    expect(seen([note(COPY, "2026-11-07T09:00:00Z"), note(PING, "2026-11-07T09:30:00Z")])).toEqual([
      { at: "2026-11-07T09:00:00Z", kind: "shared", approval: approvalKey(approved) },
      { at: "2026-11-07T09:30:00Z", kind: "pinged", head: HEAD },
    ]);
  });

  it("gives no line the records already hold", () => {
    const events: Event[] = [
      { at: "2026-11-07T09:00:00Z", kind: "shared", approval: approvalKey(approved) },
      { at: "2026-11-07T09:30:00Z", kind: "pinged", head: HEAD },
    ];
    expect(seen([note(COPY, "2026-11-07T09:00:00Z"), note(PING, "2026-11-07T09:30:00Z")], events)).toEqual([]);
  });

  it("does not take a copy posted before the approval, or a ping for another head", () => {
    const older = PING.replace("11111111", "33333333");
    expect(seen([note(COPY, "2026-11-07T07:59:59Z"), note(older, "2026-11-07T09:30:00Z")])).toEqual([]);
  });

  it("reads back no ping when the writer has no head yet, and no copy with no approval", () => {
    const ours = [note(COPY, "2026-11-07T09:00:00Z"), note(PING, "2026-11-07T09:30:00Z")];
    expect(seenLines({ events: [], ours, approved: "none", head: "" })).toEqual([]);
  });
});
