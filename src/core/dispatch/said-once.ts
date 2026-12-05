// said-once — a service loop's log says a thing once. A loop that runs all day runs a pass every poll interval, and a
// pass that finds nothing new would print what the pass before it printed: each ticket's wait, the hold, the next
// pass. Printed every time, a quiet night is thousands of lines that hide the one that matters.
//
// So a pass does not print a line the pass before it printed. Each line is judged as it comes, by its exact words, so
// nothing is held back and a long run's lines appear while it runs. A line that changes (a new wait, a result, a pass
// that failed) is printed; when it stops being said and comes back later, it is printed again. A wait with no line in
// the log is not a stopped loop: `status` reads the time of the last pass, which every pass writes.

type Log = (line: string) => void;

export type Said = {
  readonly through: (to: Log) => Log;
  readonly settle: () => void;
};

export function saidOnce(): Said {
  let before: ReadonlySet<string> = new Set();
  let now = new Set<string>();
  return {
    through: (to) => (line) => {
      now.add(line);
      if (!before.has(line)) {
        to(line);
      }
    },
    settle: () => {
      before = now;
      now = new Set();
    },
  };
}
