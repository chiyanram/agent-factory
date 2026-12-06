// gitlab — the GitLab adapter of the forge seam, through `glab api` (ADR-0009, ADR-0010). REST for single merge
// requests and writes, GraphQL for poll's lists, every list paged to its end. The project path and the label go in as
// GraphQL variables, never into the query text.
//
// GitLab filters merge requests by a source branch's exact name only, so poll lists the open ones' branches first
// and reads in full, notes and all, only those from the factory's branches. A merge request's head pipeline is read
// through GraphQL, where GitLab gives it only when it ran for the head (its sha, or the source sha of a merged-results
// pipeline); the REST head_pipeline can still be the previous push's.
//
// GitLab lists its own activity ("added ~label", "changed the description") as notes too, authored by whoever acted.
// Under the developer's login such a note would read as their reply and close an ask (#128), so the seam returns
// comments only: system notes are left out everywhere.
//
// GitLab records no reason for a close, so a closed issue counts as completed only when a merged merge request closes
// it or mentions it. Else it is closed with no merge seen, and a person looks at it.

import { BRANCH_PREFIX, plainBranch } from "../branch.js";
import type { Note } from "../notes.js";
import { graphql, rest, restText, type Client, type Done, type Result } from "./api.js";
import { reader, type Reader } from "./read.js";
import {
  after,
  branchStateOf,
  completeAll,
  done,
  labelledAt,
  logOf,
  nextCursor,
  nextPage,
  openOnce,
  pages,
  rendered,
  renderedBody,
  text,
  unanchored,
  withLogs,
  type Page,
  type RawOpen,
} from "./shared.js";
import type {
  CiConfig,
  CommitStatus,
  Change,
  ChangeRequest,
  ChangeState,
  Changes,
  FailedJob,
  Forge,
  Level,
  Mergeable,
  IssueState,
  Landed,
  MergedChange,
  OpenChange,
  Person,
  Pipeline,
  Waiting,
} from "./types.js";

const STATUS: Readonly<Record<string, Pipeline>> = {
  CREATED: { kind: "running" },
  WAITING_FOR_RESOURCE: { kind: "running" },
  PREPARING: { kind: "running" },
  WAITING_FOR_CALLBACK: { kind: "running" },
  PENDING: { kind: "running" },
  RUNNING: { kind: "running" },
  SCHEDULED: { kind: "running" },
  SUCCESS: { kind: "success" },
  FAILED: { kind: "failed" },
  CANCELED: { kind: "canceled" },
  CANCELING: { kind: "canceled" },
  SKIPPED: { kind: "skipped" },
  MANUAL: { kind: "manual" },
};

export type HeadPipeline = { readonly kind: "none" } | { readonly kind: "pipeline"; readonly status: string };

export function pipeline(head: HeadPipeline): Pipeline {
  return head.kind === "none"
    ? { kind: "none" }
    : (STATUS[head.status.toUpperCase()] ?? { kind: "unknown", raw: head.status });
}

export function mergeableOf(conflicts: unknown, status: unknown): Mergeable {
  if (conflicts === true) {
    return "conflict";
  }
  return status === "CAN_BE_MERGED" ? "clean" : "unknown";
}

function level(access: number): Level {
  return access >= 40 ? "maintainer" : access >= 30 ? "developer" : "guest";
}

const STATES: Readonly<Record<string, ChangeState>> = {
  opened: "opened",
  locked: "opened",
  merged: "merged",
  closed: "closed",
};

const COMMENT = "body createdAt author { username }";

const MEMBERS = `query($project: ID!, $after: String) { project(fullPath: $project) {
  projectMembers(relations: [DIRECT, INHERITED, INVITED_GROUPS, SHARED_INTO_ANCESTORS], first: 100, after: $after) {
    pageInfo { hasNextPage endCursor } nodes { user { username bot } accessLevel { integerValue } } } } }`;

const BRANCHES = `query($project: ID!, $after: String) { project(fullPath: $project) {
  mergeRequests(state: opened, first: 100, after: $after, sort: CREATED_ASC) {
    pageInfo { hasNextPage endCursor } nodes { iid sourceBranch } } } }`;

const OPEN = `query($project: ID!, $iid: String!) { project(fullPath: $project) {
  mergeRequest(iid: $iid) { iid draft diffHeadSha sourceBranch sourceProjectId targetProjectId conflicts mergeStatusEnum
    labels(first: 100) { pageInfo { hasNextPage } nodes { title } }
    headPipeline { status }
    notes(filter: ONLY_COMMENTS, last: 100) { pageInfo { hasPreviousPage startCursor } nodes { ${COMMENT} } } } } }`;

const HEAD = `query($project: ID!, $iid: String!) { project(fullPath: $project) {
  mergeRequest(iid: $iid) { diffHeadSha headPipeline { id } } } }`;

const EARLIER = `query($project: ID!, $iid: String!, $before: String) { project(fullPath: $project) {
  mergeRequest(iid: $iid) { notes(filter: ONLY_COMMENTS, last: 100, before: $before) {
    pageInfo { hasPreviousPage startCursor } nodes { ${COMMENT} } } } } }`;

function comment(r: Reader, node: unknown): Note {
  const name = r.absent(node, "author") ? "" : r.text(node, "author.username");
  return { body: r.text(node, "body"), author: { name }, at: r.text(node, "createdAt") };
}

// GitLab's add_labels and remove_labels are comma-separated, so a label with a comma would touch two labels.
// https://docs.gitlab.com/api/merge_requests/
function oneLabel(label: string): Done {
  return label.includes(",")
    ? { kind: "failed", reason: `gitlab: a label must not contain a comma, got ${JSON.stringify(label)}` }
    : { kind: "ok" };
}

function pipelineNumber(id: string): Result<number> {
  if (id === "") {
    return { kind: "ok", value: 0 };
  }
  const number = /^gid:\/\/gitlab\/Ci::Pipeline\/(\d+)$/.exec(id)?.[1];
  return number === undefined
    ? { kind: "failed", reason: `gitlab: not a pipeline id: ${JSON.stringify(id)}` }
    : { kind: "ok", value: Number(number) };
}

export function ciConfigOf(setting: string): CiConfig {
  const path = setting.trim().replace(/^\/+/, "");
  if (path === "") {
    return { kind: "file", path: ".gitlab-ci.yml" };
  }
  return path.includes("@") || /^[a-z]+:\/\//i.test(path)
    ? { kind: "none", why: `the CI config is kept outside this repository (${path})` }
    : { kind: "file", path };
}

export function gitlab(client: Client, project: string): Forge {
  const base = `projects/${encodeURIComponent(project)}`;
  const none = { kind: "none" } as const;

  async function query<T>(
    q: string,
    vars: Readonly<Record<string, ReturnType<typeof text>>>,
    read: (data: unknown, r: Reader) => T,
  ): Promise<Result<T>> {
    const data = await graphql(client, { query: q, variables: { project: text(project), ...vars } });
    if (data.kind === "failed") {
      return data;
    }
    const r = reader("gitlab");
    if (r.absent(data.value, "project")) {
      return { kind: "failed", reason: `gitlab: no project ${project}, or glab cannot see it` };
    }
    return r.done(read(data.value, r));
  }

  async function get(
    path: string,
    context: string,
    read: (value: unknown, r: Reader) => unknown,
  ): Promise<Result<unknown>> {
    const answer = await rest(client, { path, method: "GET", body: none });
    if (answer.kind === "failed") {
      return answer;
    }
    const r = reader(context);
    return r.done(read(answer.value, r));
  }

  async function mergedFor(issue: number, which: "closed_by" | "related_merge_requests"): Promise<Result<boolean>> {
    const found = await get(`${base}/issues/${issue}/${which}?per_page=100`, `gitlab issue ${which}`, (v, r) =>
      r.list(v, "").some((m) => r.text(m, "state") === "merged"),
    );
    return found.kind === "ok" ? { kind: "ok", value: found.value === true } : found;
  }

  async function closedState(issue: number): Promise<Result<IssueState>> {
    for (const which of ["closed_by", "related_merge_requests"] as const) {
      const merged = await mergedFor(issue, which);
      if (merged.kind === "failed" || merged.value) {
        return merged.kind === "failed" ? merged : { kind: "ok", value: "completed" };
      }
    }
    return { kind: "ok", value: "closed" };
  }

  async function change(input: { readonly number: number }): Promise<Result<Change>> {
    const answer = await rest(client, { path: `${base}/merge_requests/${input.number}`, method: "GET", body: none });
    if (answer.kind === "failed") {
      return answer;
    }
    const r = reader(`gitlab merge request ${input.number}`);
    const v = answer.value;
    const raw = r.text(v, "state");
    const state = STATES[raw];
    if (state === undefined) {
      return { kind: "failed", reason: `gitlab: !${input.number} is in a state the seam does not know: ${raw}` };
    }
    return r.done({
      number: input.number,
      state,
      sha: r.text(v, "sha"),
      sourceBranch: r.text(v, "source_branch"),
      targetBranch: r.text(v, "target_branch"),
      labels: r.list(v, "labels").map((l) => r.text(l, "")),
      description: r.absent(v, "description") ? "" : r.text(v, "description"),
      anchor: {
        kind: "gitlab",
        base: r.text(v, "diff_refs.base_sha"),
        start: r.text(v, "diff_refs.start_sha"),
        head: r.text(v, "diff_refs.head_sha"),
      },
    });
  }

  async function landedOf(input: { readonly number: number }): Promise<Result<Landed>> {
    const answer = await rest(client, { path: `${base}/merge_requests/${input.number}`, method: "GET", body: none });
    if (answer.kind === "failed") {
      return answer;
    }
    const r = reader(`gitlab merge request ${input.number}`);
    const v = answer.value;
    if (r.text(v, "state") !== "merged") {
      return { kind: "failed", reason: `gitlab: !${input.number} is not merged` };
    }
    const commit = ["merge_commit_sha", "squash_commit_sha", "sha"].find((k) => !r.absent(v, k)) ?? "sha";
    return r.done({
      at: r.text(v, "merged_at"),
      sha: r.text(v, commit),
      by: r.absent(v, "merge_user") ? "" : r.text(v, "merge_user.username"),
    });
  }

  async function discussion(number: number, value: unknown): Promise<Result<unknown>> {
    return rest(client, {
      path: `${base}/merge_requests/${number}/discussions`,
      method: "POST",
      body: { kind: "json", value },
    });
  }

  async function labels(
    input: { readonly number: number; readonly label: string },
    key: "add_labels" | "remove_labels",
  ): Promise<Result<readonly string[]>> {
    const one = oneLabel(input.label);
    if (one.kind === "failed") {
      return one;
    }
    const answer = await rest(client, {
      path: `${base}/merge_requests/${input.number}`,
      method: "PUT",
      body: { kind: "json", value: { [key]: input.label } },
    });
    if (answer.kind === "failed") {
      return answer;
    }
    const r = reader("gitlab labels");
    return r.done(r.list(answer.value, "labels").map((l) => r.text(l, "")));
  }

  async function team(): Promise<Result<readonly Person[]>> {
    const all = await pages((cursor) =>
      query(
        MEMBERS,
        after(cursor),
        (data, r): Page<Person | "none"> => ({
          items: r.list(data, "project.projectMembers.nodes").map((n) =>
            r.absent(n, "user")
              ? "none"
              : {
                  name: r.text(n, "user.username"),
                  level: level(r.int(n, "accessLevel.integerValue")),
                  bot: r.at(n, "user.bot") === true,
                },
          ),
          next: nextCursor(r, data, "project.projectMembers.pageInfo"),
        }),
      ),
    );
    return all.kind === "ok" ? { kind: "ok", value: all.value.filter((p): p is Person => p !== "none") } : all;
  }

  function openNode(r: Reader, node: unknown): RawOpen {
    const head = r.text(node, "diffHeadSha");
    const headPipeline: HeadPipeline = r.absent(node, "headPipeline")
      ? { kind: "none" }
      : { kind: "pipeline", status: r.text(node, "headPipeline.status") };
    return {
      change: {
        number: r.int(node, "iid"),
        branch: r.text(node, "sourceBranch"),
        fork: r.at(node, "sourceProjectId") !== r.at(node, "targetProjectId"),
        head,
        draft: r.bool(node, "draft"),
        labels: r.list(node, "labels.nodes").map((l) => r.text(l, "title")),
        pipeline: pipeline(headPipeline),
        mergeable: mergeableOf(r.at(node, "conflicts"), r.at(node, "mergeStatusEnum")),
        comments: r.list(node, "notes.nodes").map((n) => comment(r, n)),
      },
      more: r.bool(node, "notes.pageInfo.hasPreviousPage"),
      start: r.absent(node, "notes.pageInfo.startCursor") ? "" : r.text(node, "notes.pageInfo.startCursor"),
      manyLabels: r.bool(node, "labels.pageInfo.hasNextPage"),
    };
  }

  function factoryIids(): Promise<Result<readonly string[]>> {
    return pages((cursor) =>
      query(
        BRANCHES,
        after(cursor),
        (data, r): Page<string> => ({
          items: r
            .list(data, "project.mergeRequests.nodes")
            .filter((n) => r.text(n, "sourceBranch").startsWith(BRANCH_PREFIX))
            .map((n) => String(r.int(n, "iid"))),
          next: nextCursor(r, data, "project.mergeRequests.pageInfo"),
        }),
      ),
    );
  }

  async function openRaws(iids: readonly string[]): Promise<Result<readonly RawOpen[]>> {
    const raws: RawOpen[] = [];
    for (const iid of iids) {
      const one = await query(OPEN, { iid: text(iid) }, (data, r) =>
        r.absent(data, "project.mergeRequest") ? [] : [openNode(r, r.at(data, "project.mergeRequest"))],
      );
      if (one.kind === "failed") {
        return one;
      }
      raws.push(...one.value);
    }
    return { kind: "ok", value: raws };
  }

  async function open(): Promise<Result<readonly OpenChange[]>> {
    const iids = await factoryIids();
    const raws = iids.kind === "ok" ? await openRaws(iids.value) : iids;
    if (raws.kind === "failed") {
      return raws;
    }
    return completeAll(raws.value, "!", ({ number, before }) =>
      query(EARLIER, { iid: text(String(number)), ...after(before, "before") }, (data, r) => ({
        notes: r.list(data, "project.mergeRequest.notes.nodes").map((n) => comment(r, n)),
        more: r.bool(data, "project.mergeRequest.notes.pageInfo.hasPreviousPage"),
        start: r.bool(data, "project.mergeRequest.notes.pageInfo.hasPreviousPage")
          ? r.text(data, "project.mergeRequest.notes.pageInfo.startCursor")
          : "",
      })),
    );
  }

  async function note(input: {
    readonly number: number;
    readonly post: Parameters<Forge["note"]>[0]["post"];
  }): Promise<Done> {
    const body = rendered(input.post);
    if (body.kind === "failed") {
      return body;
    }
    return done(
      await rest(client, {
        path: `${base}/merge_requests/${input.number}/notes`,
        method: "POST",
        body: { kind: "json", value: { body: body.value } },
      }),
    );
  }

  async function setBody(input: {
    readonly number: number;
    readonly post: Parameters<Forge["setBody"]>[0]["post"];
  }): Promise<Done> {
    const body = renderedBody(input.post);
    if (body.kind === "failed") {
      return body;
    }
    return done(
      await rest(client, {
        path: `${base}/merge_requests/${input.number}`,
        method: "PUT",
        body: { kind: "json", value: { description: body.value } },
      }),
    );
  }

  async function labelled(input: {
    readonly state: "opened" | "merged";
    readonly label: string;
  }): Promise<Result<readonly MergedChange[]>> {
    const one = oneLabel(input.label);
    if (one.kind === "failed") {
      return one;
    }
    return pages(async (cursor): Promise<Result<Page<MergedChange>>> => {
      const page = cursor.kind === "after" ? Number(cursor.cursor) : 1;
      const path = `${base}/merge_requests?state=${input.state}&labels=${encodeURIComponent(input.label)}&per_page=100&page=${page}`;
      const answer = await rest(client, { path, method: "GET", body: none });
      if (answer.kind === "failed") {
        return answer;
      }
      const r = reader("gitlab merge requests");
      const batch = r.list(answer.value, "").map((m) => ({
        number: r.int(m, "iid"),
        branch: r.text(m, "source_branch"),
        fork: r.at(m, "source_project_id") !== r.at(m, "target_project_id"),
      }));
      return r.done({ items: batch, next: nextPage(batch.length === 100, page) });
    });
  }

  async function since(issue: number, label: string): Promise<Result<string>> {
    type Added = { readonly at: string; readonly label: string };
    const added = await pages(async (cursor): Promise<Result<Page<Added>>> => {
      const page = cursor.kind === "after" ? Number(cursor.cursor) : 1;
      const path = `${base}/issues/${issue}/resource_label_events?per_page=100&page=${page}`;
      const answer = await rest(client, { path, method: "GET", body: none });
      if (answer.kind === "failed") {
        return answer;
      }
      const r = reader("gitlab label events");
      const batch = r.list(answer.value, "");
      const items = batch
        .filter((e) => r.text(e, "action") === "add" && !r.absent(e, "label"))
        .map((e) => ({ at: r.text(e, "created_at"), label: r.text(e, "label.name") }));
      return r.done({ items, next: nextPage(batch.length === 100, page) });
    });
    return added.kind === "ok" ? { kind: "ok", value: labelledAt(added.value, label) } : added;
  }

  async function waiting(input: { readonly label: string }): Promise<Result<readonly Waiting[]>> {
    const one = oneLabel(input.label);
    if (one.kind === "failed") {
      return one;
    }
    const issues = await pages(async (cursor): Promise<Result<Page<{ number: number; title: string }>>> => {
      const page = cursor.kind === "after" ? Number(cursor.cursor) : 1;
      const path = `${base}/issues?state=opened&labels=${encodeURIComponent(input.label)}&order_by=created_at&sort=asc&per_page=100&page=${page}`;
      const answer = await rest(client, { path, method: "GET", body: none });
      if (answer.kind === "failed") {
        return answer;
      }
      const r = reader("gitlab issues");
      const batch = r.list(answer.value, "").map((i) => ({ number: r.int(i, "iid"), title: r.text(i, "title") }));
      return r.done({ items: batch, next: nextPage(batch.length === 100, page) });
    });
    if (issues.kind === "failed") {
      return issues;
    }
    const out: Waiting[] = [];
    for (const issue of issues.value) {
      const at = await since(issue.number, input.label);
      if (at.kind === "failed") {
        return at;
      }
      out.push({ ...issue, since: at.value });
    }
    return { kind: "ok", value: out };
  }

  async function openFrom(branch: string): Promise<Result<readonly number[]>> {
    const path = `${base}/merge_requests?state=opened&source_branch=${encodeURIComponent(branch)}&per_page=100`;
    const answer = await rest(client, { path, method: "GET", body: none });
    if (answer.kind === "failed") {
      return answer;
    }
    const r = reader("gitlab merge requests");
    const ours = r.list(answer.value, "").filter((m) => r.at(m, "source_project_id") === r.at(m, "target_project_id"));
    return r.done(ours.map((m) => r.int(m, "iid")));
  }

  async function openChange(request: ChangeRequest): Promise<Result<number>> {
    return openOnce({
      mark: "!",
      request,
      find: () => openFrom(request.branch),
      create: async (words) => {
        const value = {
          source_branch: request.branch,
          target_branch: request.base,
          title: words.title,
          description: words.body,
        };
        const answer = await rest(client, {
          path: `${base}/merge_requests`,
          method: "POST",
          body: { kind: "json", value },
        });
        if (answer.kind === "failed") {
          return answer;
        }
        const r = reader("gitlab merge request");
        return r.done(r.int(answer.value, "iid"));
      },
    });
  }

  type Job = { readonly id: number; readonly name: string; readonly reason?: string };

  function jobOf(r: ReturnType<typeof reader>, j: unknown): Job {
    const job = { id: r.int(j, "id"), name: r.text(j, "name") };
    return r.absent(j, "failure_reason") ? job : { ...job, reason: r.text(j, "failure_reason") };
  }

  async function failedOf(id: number): Promise<Result<readonly Job[]>> {
    const path = `${base}/pipelines/${id}/jobs?scope[]=failed&per_page=100`;
    const answer = await rest(client, { path, method: "GET", body: none });
    if (answer.kind === "failed") {
      return answer;
    }
    const r = reader("gitlab jobs");
    return r.done(r.list(answer.value, "").map((j) => jobOf(r, j)));
  }

  async function headPipelineOf(input: { readonly number: number; readonly head: string }): Promise<Result<number>> {
    const read = await query(HEAD, { iid: text(String(input.number)) }, (data, r) => {
      if (r.absent(data, "project.mergeRequest")) {
        return "gone";
      }
      const ours = r.text(data, "project.mergeRequest.diffHeadSha") === input.head;
      return ours && !r.absent(data, "project.mergeRequest.headPipeline")
        ? r.text(data, "project.mergeRequest.headPipeline.id")
        : "";
    });
    if (read.kind === "failed" || read.value === "gone") {
      return read.kind === "failed" ? read : { kind: "failed", reason: `gitlab: no merge request !${input.number}` };
    }
    return pipelineNumber(read.value);
  }

  async function failedJobs(input: {
    readonly number: number;
    readonly head: string;
  }): Promise<Result<readonly FailedJob[]>> {
    const headId = await headPipelineOf(input);
    if (headId.kind === "failed" || headId.value === 0) {
      return headId.kind === "failed" ? headId : { kind: "ok", value: [] };
    }
    const jobs = await failedOf(headId.value);
    if (jobs.kind === "failed") {
      return jobs;
    }
    const traced = await withLogs(jobs.value, async (j) => logOf(await restText(client, `${base}/jobs/${j.id}/trace`)));
    return { kind: "ok", value: traced };
  }

  // https://docs.gitlab.com/api/pipelines/#retry-jobs-in-a-pipeline
  async function retryJobs(input: { readonly number: number; readonly head: string }): Promise<Done> {
    const headId = await headPipelineOf(input);
    if (headId.kind === "failed" || headId.value === 0) {
      return headId.kind === "failed"
        ? headId
        : { kind: "failed", reason: `gitlab: no pipeline at ${input.head.slice(0, 8)} on !${input.number} to retry` };
    }
    return done(await rest(client, { path: `${base}/pipelines/${headId.value}/retry`, method: "POST", body: none }));
  }

  return {
    name: "gitlab",
    mark: "!",
    openChange,
    async me() {
      const login = await get("user", "gitlab user", (v, r) => r.text(v, "username"));
      return login.kind === "ok" ? { kind: "ok", value: String(login.value) } : login;
    },
    change,
    landed: landedOf,
    failedJobs,
    retryJobs,
    // ci_config_path is empty for .gitlab-ci.yml, path@group/project for a file in another project, or a URL.
    // https://docs.gitlab.com/ci/pipelines/settings/
    async ciConfig() {
      const set = await get(base, "gitlab project", (v, r) =>
        r.absent(v, "ci_config_path") ? "" : r.text(v, "ci_config_path"),
      );
      return set.kind === "ok" ? { kind: "ok", value: ciConfigOf(String(set.value)) } : set;
    },
    async defaultBranch() {
      const branch = await get(base, "gitlab project", (v, r) => r.text(v, "default_branch"));
      return branch.kind === "ok" ? { kind: "ok", value: String(branch.value) } : branch;
    },
    async branchExists(input) {
      if (!plainBranch(input.branch)) {
        return { kind: "failed", reason: `gitlab: not a plain branch name: ${JSON.stringify(input.branch)}` };
      }
      const search = encodeURIComponent(`^${input.branch}$`);
      const found = await get(`${base}/repository/branches?search=${search}&per_page=100`, "gitlab branches", (v, r) =>
        r.list(v, "").some((b) => r.text(b, "name") === input.branch),
      );
      return found.kind === "ok" ? { kind: "ok", value: found.value === true } : found;
    },
    async branchState(input) {
      if (!plainBranch(input.branch)) {
        return { kind: "failed", reason: `gitlab: not a plain branch name: ${JSON.stringify(input.branch)}` };
      }
      const path = `${base}/merge_requests?state=all&source_branch=${encodeURIComponent(input.branch)}&per_page=100`;
      const found = await get(path, "gitlab merge requests", (v, r) =>
        branchStateOf(
          r
            .list(v, "")
            .filter((m) => r.at(m, "source_project_id") === r.at(m, "target_project_id"))
            .map((m) => r.text(m, "state")),
        ),
      );
      return found.kind === "ok" ? { kind: "ok", value: branchStateOf([String(found.value)]) } : found;
    },
    async issueState(input) {
      const state = await get(`${base}/issues/${input.number}`, "gitlab issue", (v, r) => r.text(v, "state"));
      if (state.kind === "failed") {
        return state;
      }
      return state.value === "opened" ? { kind: "ok", value: "open" } : closedState(input.number);
    },
    async issueBody(input) {
      const body = await get(`${base}/issues/${input.number}`, "gitlab issue", (v, r) =>
        r.absent(v, "description") ? "" : r.text(v, "description"),
      );
      return body.kind === "ok" ? { kind: "ok", value: String(body.value) } : body;
    },
    // GitLab adds a commit status to a job in an external stage of a pipeline for that commit.
    // https://docs.gitlab.com/api/commits/
    async status(input: CommitStatus) {
      const value = {
        state: input.state,
        name: input.context,
        ref: input.ref,
        description: Array.from(input.description).slice(0, 140).join(""),
      };
      return done(
        await rest(client, { path: `${base}/statuses/${input.sha}`, method: "POST", body: { kind: "json", value } }),
      );
    },
    async addLabel(input) {
      const kept = await labels(input, "add_labels");
      if (kept.kind === "failed") {
        return kept;
      }
      return kept.value.includes(input.label)
        ? { kind: "ok" }
        : { kind: "failed", reason: `gitlab: !${input.number}: GitLab did not keep the label ${input.label}` };
    },
    async removeLabel(input) {
      const kept = await labels(input, "remove_labels");
      if (kept.kind === "failed") {
        return kept;
      }
      return kept.value.includes(input.label)
        ? { kind: "failed", reason: `gitlab: !${input.number}: GitLab did not remove the label ${input.label}` }
        : { kind: "ok" };
    },
    note,
    setBody,
    async setIssueBody(input) {
      return done(
        await rest(client, {
          path: `${base}/issues/${input.number}`,
          method: "PUT",
          body: { kind: "json", value: { description: input.text } },
        }),
      );
    },
    async notes(input) {
      return pages(async (cursor): Promise<Result<Page<Note>>> => {
        const page = cursor.kind === "after" ? Number(cursor.cursor) : 1;
        const path = `${base}/merge_requests/${input.number}/notes?sort=asc&order_by=created_at&per_page=100&page=${page}`;
        const answer = await rest(client, { path, method: "GET", body: none });
        if (answer.kind === "failed") {
          return answer;
        }
        const r = reader("gitlab notes");
        const batch = r.list(answer.value, "");
        const notes = batch
          .filter((n) => r.at(n, "system") !== true)
          .map((n) => ({
            body: r.text(n, "body"),
            author: { name: r.absent(n, "author") ? "" : r.text(n, "author.username") },
            at: r.text(n, "created_at"),
          }));
        return r.done({ items: notes, next: nextPage(batch.length === 100, page) });
      });
    },
    async lineFinding(input) {
      const body = rendered(input.post);
      if (body.kind === "failed") {
        return body;
      }
      const a = input.change.anchor;
      if (a.kind !== "gitlab") {
        return { kind: "failed", reason: "gitlab: the change was not read from GitLab, so it has no diff refs" };
      }
      const position = {
        position_type: "text",
        base_sha: a.base,
        start_sha: a.start,
        head_sha: a.head,
        new_path: input.at.file,
        new_line: input.at.line,
      };
      const anchored = await discussion(input.change.number, { body: body.value, position });
      if (anchored.kind === "ok") {
        return { kind: "ok" };
      }
      const plain = rendered(unanchored(input.post, input.at));
      return plain.kind === "ok" ? done(await discussion(input.change.number, { body: plain.value })) : plain;
    },
    async claimed(input) {
      const found = await labelled(input);
      return found.kind === "ok" ? { kind: "ok", value: found.value.map((c) => c.number) } : found;
    },
    waiting,
    async changes(input): Promise<Result<Changes>> {
      const people = await team();
      if (people.kind === "failed") {
        return people;
      }
      const opened = await open();
      if (opened.kind === "failed") {
        return opened;
      }
      const merged = await labelled({ state: "merged", label: input.label });
      return merged.kind === "ok"
        ? { kind: "ok", value: { team: people.value, open: opened.value, merged: merged.value } }
        : merged;
    },
  };
}
