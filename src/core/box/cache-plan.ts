// cache-plan — where the project's dependency cache sits inside a vm box, and what each tool is told (ADR-0034). Pure:
// vm-plan.ts puts these mounts, variables and the start script on the box. Nothing here runs a command.
//
//   /cache/ro     a "read" box: the newest complete fill, bind-mounted read-only
//   /cache/fill   a "fill" box (the setup step): the new fill, bind-mounted read-write
//   /cache/rw     every box: a volume of its own, removed with the box, where a tool writes
//
//   Gradle   GRADLE_USER_HOME is writable; a read box also gets GRADLE_RO_DEP_CACHE, Gradle's read-only dependency cache,
//            the folder that holds modules-2
//   Maven    MAVEN_USER_HOME (the wrapper's distributions) and maven.repo.local are writable; a read box also gets
//            maven.repo.local.tail, Maven's read-only chained local repository (3.9 and later)
//   npm      npm_config_cache is writable; a read box prefers what it has to the registry
//
// Some parts a tool cannot read from a read-only folder: the Gradle wrapper takes a lock file in its distribution's
// folder, JDKs Gradle provisioned sit beside it, the Maven wrapper does the same, and npm has no read-only cache. So a
// read box starts with one fixed script, which names no project input, that copies those parts into /cache/rw and then
// loads each image tar into the box's own engine. A copy and a load read local disk; neither downloads.
// https://docs.gradle.org/current/userguide/dependency_caching.html#sec:shared-readonly-cache
// https://maven.apache.org/resolver/local-repository.html#chained-local-repository

import type { CacheUse } from "./types.js";

export const CACHE_RO = "/cache/ro";
export const CACHE_FILL = "/cache/fill";
export const CACHE_RW = "/cache/rw";
export const IMAGES = "images";
export const START_SECONDS = 900;

export const COPIED: readonly string[] = ["gradle/wrapper", "gradle/jdks", "m2/wrapper", "npm"];

function toolEnv(root: string): readonly string[] {
  return [`GRADLE_USER_HOME=${root}/gradle`, `MAVEN_USER_HOME=${root}/m2`, `npm_config_cache=${root}/npm`];
}

const mavenRepo = (root: string): string => `-Dmaven.repo.local=${root}/m2/repository`;

export function cacheEnv(use: CacheUse): readonly string[] {
  if (use.kind === "fill") {
    return [...toolEnv(CACHE_FILL), `MAVEN_ARGS=${mavenRepo(CACHE_FILL)}`];
  }
  const own = toolEnv(CACHE_RW);
  return use.kind === "none"
    ? [...own, `MAVEN_ARGS=${mavenRepo(CACHE_RW)}`]
    : [
        ...own,
        `MAVEN_ARGS=${mavenRepo(CACHE_RW)} -Dmaven.repo.local.tail=${CACHE_RO}/m2/repository`,
        `GRADLE_RO_DEP_CACHE=${CACHE_RO}/gradle/caches`,
        "npm_config_prefer_offline=true",
      ];
}

export function cacheMounts(use: CacheUse): readonly string[] {
  const own = `type=volume,dst=${CACHE_RW}`;
  if (use.kind === "none") {
    return [own];
  }
  return use.kind === "read"
    ? [`type=bind,src=${use.dir},dst=${CACHE_RO},readonly`, own]
    : [`type=bind,src=${use.dir},dst=${CACHE_FILL}`, own];
}

function parentOf(part: string): string {
  const at = part.lastIndexOf("/");
  return at < 0 ? CACHE_RW : `${CACHE_RW}/${part.slice(0, at)}`;
}

const copyLine = (part: string): string =>
  `if [ -e ${CACHE_RO}/${part} ]; then mkdir -p ${parentOf(part)} && cp -a ${CACHE_RO}/${part} ${CACHE_RW}/${part}; fi`;

export const START_SCRIPT: string = [
  "set -e",
  ...COPIED.map(copyLine),
  `for f in ${CACHE_RO}/${IMAGES}/*.tar; do [ -e "$f" ] || continue; docker load --quiet --input "$f" >/dev/null; done`,
].join("\n");

export function startArgv(use: CacheUse): readonly string[] {
  return use.kind === "read" ? ["timeout", String(START_SECONDS), "sh", "-c", START_SCRIPT] : [];
}

export const fillImage = (index: number): string => `${CACHE_FILL}/${IMAGES}/${index}.tar`;
