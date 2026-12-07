# 0034 · A per-project dependency cache, filled by a setup run, read-only in every run

Status: proposed (#1014). Refines ADR-0012 S15.

## Context

ADR-0012 S15 gives the implementer a build-cache folder and gives that folder no rule. None existed. A `vm` runner's
HOME is a fresh tmpfs, its Gradle home and its own Docker engine's store are volumes `docker rm --volumes` removes with
the box, and an `srt` runner gets a fresh home per runner. So every run downloads its Gradle distribution, every Maven
and npm dependency and every test image again, through the egress proxy.

A cache that runs write to would carry one run's files into the next: a branch could plant a dependency, a wrapper or
an image that a later run, on another ticket, would then trust. Codex cloud's environments split the same way: a setup
phase with network prepares the environment, and the agent phase uses it.

## Decision

| # | decision |
|---|---|
| C1 | **One cache per project, written only by the setup step.** The folder is `<factory home>/projects/<p>/cache/`, outside the clone. The setup step runs the project file's `cache.warm` commands, then pulls and saves its `cache.images`, in a box on the project's egress proxy, with the network a run has and no more, on a copy of the default branch's head. |
| C2 | **Every other run mounts the newest complete fill read-only.** Each tool reads it through its own read-only cache setting (Gradle's `GRADLE_RO_DEP_CACHE`, Maven's `maven.repo.local.tail`). What a tool must lock or write beside its cache (the Gradle and Maven wrappers, Gradle's JDKs, the npm cache) the box copies into a volume of its own at start, which goes with the box. A dependency a branch adds is downloaded into that volume. No run can change what a later run reads. |
| C3 | **A fill is a new folder; `current` is swapped in one rename.** A failed fill removes only its own folder, and runs go on reading the last good one. The fill before the newest is kept for a box that started before the swap. |
| C4 | **The fill runs again when its key changes, and by hand.** The key is a hash of the project file's cache section, the box image and the git blob of each `cache.keyFiles` path at the default branch's head. A pass computes it at its start under its lock; `agent-factory box cache <project>` fills whatever the key says. A fill that failed keeps its key, so a pass does not run the same failing fill again each poll; a new key or a fill by hand tries again. |
| C5 | **Images are tar files, loaded into each box's own engine.** No registry runs. A pull-through registry would fill during runs, so it would not be read-only, and Docker's mirror setting covers only Docker Hub. |

## Consequences

- A second run of a project downloads only what its branch added. A box start copies the wrappers and the npm cache
  and loads the image tars from local disk: seconds, not a download.
- The cache costs disk under the factory home, images included, twice while the previous fill is kept.
- The setup step runs the default branch's build scripts with the run's network, as the ready check already runs a
  branch's. The project file, never a repo file, names what it runs (ADR-0012 S12).
- Gradle's build cache and Kotlin script caches are not kept: they are rebuilt, not downloaded.
- **Today:** the `srt` runner ignores the cache, so its runs download as before. Only the `vm` runner mounts it (#1057).
