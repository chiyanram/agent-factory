// writer-task — which writer task the decision table (table.ts) starts next on a ticket. Pure. The first run is the
// test-first run in a lane that starts with a failing test, else the fix; after a done test-first run comes the fix; a
// run that asked or was blocked runs again as the same kind once a person answered or removed needs-human.
//
// QA runs once, in a lane with QA (lane.ts), after the ready check passed at the head an implementer run ended at: the
// same branch, the QA card (prompts/roles/qa.md), test files only (writer/scope.ts). Its input is the spec and the code
// at the head, never the implementer's output, so its first run gets no answers: those answered the implementer. Its
// head then goes to the ready check like any writer's head, which first runs its rows at the base (ready/red.ts), then
// at the head: a QA test that fails at the head sends the implementer a ready-failed round.

import type { Answer } from "../answers.js";
import type { Summary, Task, WriterMode } from "./records.js";
import type { Action, ApprovalView, TicketState } from "./table.js";

type Rule = (s: TicketState) => Action | "next";
type Ended = Extract<Summary["lastWriter"], { kind: "ended" }>;

function said(view: ApprovalView): Extract<ApprovalView, { kind: "approved" | "started" }> | "none" {
  return view.kind === "approved" || view.kind === "started" ? view : "none";
}

function nextTask(s: TicketState): Task {
  const view = said(s.approval);
  const testFirst = view !== "none" && view.testFirst;
  return { kind: testFirst && !s.runs.testFirstDone ? "test-first" : "fix" };
}

function answersOn(s: TicketState): readonly Answer[] {
  return s.change.kind === "open" ? (s.change.line.answers ?? []) : [];
}

export function answered(s: TicketState, task: Task): Task {
  const answers = answersOn(s);
  const plain = task.kind === "fix" || task.kind === "test-first" || task.kind === "qa";
  return answers.length === 0 || !plain ? task : { ...task, answers };
}

const AGAIN: Readonly<Record<"asked" | "blocked", string>> = {
  asked: "the question was answered",
  blocked: "a person removed needs-human",
};

function again(s: TicketState, w: Ended): Task {
  return w.mode === "qa" ? { kind: "qa" } : nextTask(s);
}

function after(s: TicketState, w: Ended): Action | "next" {
  if (w.outcome !== "done") {
    return { kind: "writer", task: answered(s, again(s, w)), why: AGAIN[w.outcome] };
  }
  return w.mode === "test-first"
    ? { kind: "writer", task: answered(s, { kind: "fix" }), why: "the failing test is in; now the fix" }
    : "next";
}

export const writerAgain: Rule = (s) => {
  const w = s.runs.lastWriter;
  const how = s.approval.kind === "started" ? "started" : "approved";
  return w.kind === "none"
    ? { kind: "writer", task: answered(s, nextTask(s)), why: `${how}; no run yet` }
    : after(s, w);
};

const IMPLEMENTER: ReadonlySet<WriterMode> = new Set(["fix", "rework", "ci", "rebase"]);

function readyPassedAt(s: TicketState, head: string): boolean {
  const r = s.runs.lastReady;
  return r.kind === "ended" && r.head === head && r.passed;
}

function qaLane(view: ApprovalView): boolean {
  const go = said(view);
  return go !== "none" && go.qa;
}

export const QA_WHY = "the ready check passed at the implementer's head; QA writes the acceptance tests from the spec";

function builtAndChecked(s: TicketState): boolean {
  const w = s.runs.lastWriter;
  return w.kind === "ended" && IMPLEMENTER.has(w.mode) && readyPassedAt(s, w.head);
}

export const qaDue: Rule = (s) =>
  qaLane(s.approval) && s.runs.qa.kind === "none" && builtAndChecked(s)
    ? { kind: "writer", task: { kind: "qa" }, why: QA_WHY }
    : "next";
