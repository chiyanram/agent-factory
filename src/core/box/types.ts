// types — the box seam (#112; ADR-0012 S5, S7, S8): one interface for every run with no human watching (the writer,
// the ready check, the reviewer). FACTORY_BOX picks the runner kind (choose.ts): vm, a container with its own Docker,
// or srt, Anthropic's sandbox runtime around the whole process on a work laptop. Nothing that calls a Box may depend
// on the kind (S17).
//
// A Box is an I/O seam: it decides nothing. It never inherits the host environment, it lets the run write only in the
// worktree (and a private HOME), and every outcome is a sealed result. Nothing here throws. Only pinImage makes a
// PinnedImage, so an unpinned tag cannot reach start, and only the Box that started a Session can use it.
//
// Every box runs under the caps in limits.ts. A command the kernel killed because the box went over its memory cap
// reads as oomKilled, never as its exit code, so the run's end line can say oom_killed and the orchestrator can retry
// it in code rather than send a red to the implementer.
//
// A spec may name the project's dependency cache (ADR-0034): "read" mounts the newest complete fill read-only, "fill"
// mounts a new fill read-write for the setup step (cache.ts, fill.ts). None, or no cache at all, runs as if there were
// no cache.
//
// Every spec names the project and the ticket its run is for. The vm box writes them on its container as labels, with a
// run id that names the process that started it, so a runner a dead run left can be found and removed (orphans.ts).

export type BoxPlace = "vm" | "srt";

export type PinnedImage = { readonly kind: "pinned"; readonly ref: string };

export type NoImage = { readonly kind: "none" };
export const NO_IMAGE: NoImage = { kind: "none" };

export type BoxLabels = { readonly project: string; readonly ticket: string };

export type CacheUse =
  | { readonly kind: "none" }
  | { readonly kind: "read"; readonly dir: string }
  | { readonly kind: "fill"; readonly dir: string };

export const NO_CACHE: CacheUse = { kind: "none" };

export type BoxSpec = {
  readonly image: PinnedImage | NoImage;
  readonly worktree: string;
  readonly readOnly: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly proxy: string;
  readonly network: string;
  readonly labels: BoxLabels;
  readonly cache?: CacheUse;
};

export type Session = { readonly id: string; readonly place: BoxPlace };

export type Input = { readonly kind: "text"; readonly text: string } | { readonly kind: "none" };

export type Command = {
  readonly argv: readonly [string, ...string[]];
  readonly stdin: Input;
  readonly timeoutSeconds: number;
  readonly watch?: (chunk: string) => void;
  readonly keep?: "all" | "tail";
};

export type Failed = { readonly kind: "failed"; readonly reason: string };
export type Done = { readonly kind: "ok" } | Failed;

export type Probe = { readonly kind: "ready" } | { readonly kind: "missing"; readonly reason: string };
export type Started = { readonly kind: "started"; readonly session: Session } | Failed;
export type Ran =
  | { readonly kind: "exited"; readonly code: number; readonly stdout: string; readonly stderr: string }
  | { readonly kind: "timedOut"; readonly seconds: number }
  | { readonly kind: "oomKilled" }
  | Failed;

export type Copy = { readonly session: Session; readonly host: string; readonly box: string };

export type Box = {
  readonly place: BoxPlace;
  probe(): Promise<Probe>;
  start(spec: BoxSpec): Promise<Started>;
  run(input: { readonly session: Session; readonly command: Command }): Promise<Ran>;
  copyIn(copy: Copy): Promise<Done>;
  copyOut(copy: Copy): Promise<Done>;
  stop(session: Session): Promise<Done>;
};

export function cleanExit(ran: Ran): boolean {
  return ran.kind === "exited" && ran.code === 0;
}
