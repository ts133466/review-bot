/**
 * Minimal GitLab REST v4 client: only the calls the bots need.
 * Uses Node's built-in fetch. For an internal CA, set NODE_EXTRA_CA_CERTS.
 */

export class GitLabError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
  get retryable(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}

export interface DiffRefs {
  base_sha: string;
  head_sha: string;
  start_sha: string;
}

export interface MergeRequest {
  id: number;
  iid: number;
  project_id: number;
  title: string;
  description: string | null;
  state: "opened" | "closed" | "merged" | "locked";
  draft: boolean;
  sha: string;
  source_branch: string;
  target_branch: string;
  web_url: string;
  updated_at: string;
  author: { username: string };
  diff_refs: DiffRefs | null;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  squash_commit_sha?: string | null;
  labels?: string[];
  /** Only on the single-MR endpoint. */
  head_pipeline?: { id: number; sha: string; status: PipelineStatus; web_url: string } | null;
}

export interface MrDiff {
  old_path: string;
  new_path: string;
  diff: string;
  new_file: boolean;
  renamed_file: boolean;
  deleted_file: boolean;
  generated_file?: boolean | null;
  collapsed?: boolean;
  too_large?: boolean;
}

export interface Note {
  id: number;
  body: string;
  system: boolean;
  created_at: string;
  author: { username: string };
}

export interface User {
  id: number;
  username: string;
}

export interface Project {
  id: number;
  path_with_namespace: string;
  default_branch: string;
  web_url: string;
}

export type PipelineStatus =
  | "created" | "waiting_for_resource" | "preparing" | "pending" | "running"
  | "success" | "failed" | "canceled" | "skipped" | "manual" | "scheduled";

export interface Pipeline {
  id: number;
  project_id: number;
  sha: string;
  ref: string;
  status: PipelineStatus;
  source?: string;
  web_url: string;
  updated_at: string;
  finished_at?: string | null;
  duration?: number | null;
}

export interface CiJob {
  id: number;
  name: string;
  stage: string;
  status: string; // created | pending | running | failed | success | canceled | skipped | manual | ...
  web_url: string;
  allow_failure: boolean;
  duration: number | null;
  failure_reason?: string;
}

export interface TestCase {
  status: "success" | "failed" | "skipped" | "error";
  name: string;
  classname: string;
  file?: string | null;
  execution_time: number;
  system_output?: string | null;
  stack_trace?: string | null;
  attachment_url?: string | null;
}

export interface TestSuite {
  name: string;
  total_time: number;
  total_count: number;
  success_count: number;
  failed_count: number;
  skipped_count: number;
  error_count: number;
  test_cases: TestCase[];
}

export interface TestReport {
  total_time: number;
  total_count: number;
  test_suites: TestSuite[];
}

export interface Deployment {
  id: number;
  sha: string;
  ref: string;
  status: string; // created | running | success | failed | canceled | blocked
  environment: { id: number; name: string; external_url?: string | null };
  deployable?: { id: number; name: string; pipeline?: { id: number } | null } | null;
}

export interface Tag {
  name: string;
  target: string;
  commit: { id: string; committed_date: string };
}

export interface Release {
  tag_name: string;
  name: string;
  description: string | null;
  _links?: { self?: string };
}

export interface Environment {
  id: number;
  name: string;
  state: string;
}

export interface InlinePosition {
  base_sha: string;
  start_sha: string;
  head_sha: string;
  old_path: string;
  new_path: string;
  new_line?: number;
  old_line?: number;
}

export class GitLabClient {
  private readonly api: string;

  constructor(
    baseUrl: string,
    private readonly token: string,
  ) {
    this.api = `${baseUrl}/api/v4`;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<{ data: T; res: Response }> {
    const res = await fetch(`${this.api}${path}`, {
      method,
      headers: {
        "PRIVATE-TOKEN": this.token,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new GitLabError(`GitLab ${method} ${path} -> ${res.status}: ${text.slice(0, 500)}`, res.status);
    }
    const ct = res.headers.get("content-type") ?? "";
    const data = (ct.includes("application/json") ? await res.json() : await res.text()) as T;
    return { data, res };
  }

  private async paginate<T>(path: string, maxPages = 50): Promise<T[]> {
    const out: T[] = [];
    const sep = path.includes("?") ? "&" : "?";
    let page = "1";
    for (let i = 0; i < maxPages && page; i++) {
      const { data, res } = await this.request<T[]>("GET", `${path}${sep}per_page=100&page=${page}`);
      out.push(...data);
      page = res.headers.get("x-next-page") ?? "";
    }
    return out;
  }

  private static pid(project: number | string): string {
    return encodeURIComponent(String(project));
  }

  async currentUser(): Promise<User> {
    return (await this.request<User>("GET", "/user")).data;
  }

  async getProjectId(project: number | string): Promise<number> {
    return (await this.request<{ id: number }>("GET", `/projects/${GitLabClient.pid(project)}`)).data.id;
  }

  async getMergeRequest(projectId: number, iid: number): Promise<MergeRequest> {
    return (await this.request<MergeRequest>("GET", `/projects/${projectId}/merge_requests/${iid}`)).data;
  }

  async listMergeRequestDiffs(projectId: number, iid: number): Promise<MrDiff[]> {
    return this.paginate<MrDiff>(`/projects/${projectId}/merge_requests/${iid}/diffs`);
  }

  async listOpenMergeRequests(projectId: number, updatedAfter?: string): Promise<MergeRequest[]> {
    const q = `state=opened&order_by=updated_at&sort=asc${updatedAfter ? `&updated_after=${encodeURIComponent(updatedAfter)}` : ""}`;
    return this.paginate<MergeRequest>(`/projects/${projectId}/merge_requests?${q}`);
  }

  /** Raw file content at a ref, or null if the file doesn't exist. */
  async getRawFile(projectId: number, filePath: string, ref: string): Promise<string | null> {
    try {
      const { data } = await this.request<string>(
        "GET",
        `/projects/${projectId}/repository/files/${encodeURIComponent(filePath)}/raw?ref=${encodeURIComponent(ref)}`,
      );
      return typeof data === "string" ? data : JSON.stringify(data);
    } catch (e) {
      if (e instanceof GitLabError && e.status === 404) return null;
      throw e;
    }
  }

  async listNotes(projectId: number, iid: number): Promise<Note[]> {
    return this.paginate<Note>(`/projects/${projectId}/merge_requests/${iid}/notes?sort=desc&order_by=created_at`, 5);
  }

  async createNote(projectId: number, iid: number, body: string): Promise<Note> {
    return (await this.request<Note>("POST", `/projects/${projectId}/merge_requests/${iid}/notes`, { body })).data;
  }

  async updateNote(projectId: number, iid: number, noteId: number, body: string): Promise<Note> {
    return (await this.request<Note>("PUT", `/projects/${projectId}/merge_requests/${iid}/notes/${noteId}`, { body }))
      .data;
  }

  async getProject(projectId: number): Promise<Project> {
    return (await this.request<Project>("GET", `/projects/${projectId}`)).data;
  }

  async getPipeline(projectId: number, pipelineId: number): Promise<Pipeline> {
    return (await this.request<Pipeline>("GET", `/projects/${projectId}/pipelines/${pipelineId}`)).data;
  }

  async listPipelines(projectId: number, updatedAfter?: string): Promise<Pipeline[]> {
    const q = `order_by=updated_at&sort=asc${updatedAfter ? `&updated_after=${encodeURIComponent(updatedAfter)}` : ""}`;
    return this.paginate<Pipeline>(`/projects/${projectId}/pipelines?${q}`, 10);
  }

  /** Latest attempt of each job (retried attempts left out). Jobs of child pipelines are not included. */
  async listPipelineJobs(projectId: number, pipelineId: number): Promise<CiJob[]> {
    return this.paginate<CiJob>(`/projects/${projectId}/pipelines/${pipelineId}/jobs?include_retried=false`, 10);
  }

  /** JUnit results that jobs uploaded with `artifacts:reports:junit`. Empty suites if none. */
  async getPipelineTestReport(projectId: number, pipelineId: number): Promise<TestReport> {
    return (await this.request<TestReport>("GET", `/projects/${projectId}/pipelines/${pipelineId}/test_report`)).data;
  }

  async getJobLog(projectId: number, jobId: number): Promise<string> {
    const { data } = await this.request<string>("GET", `/projects/${projectId}/jobs/${jobId}/trace`);
    return typeof data === "string" ? data : JSON.stringify(data);
  }

  async playJob(projectId: number, jobId: number): Promise<void> {
    await this.request("POST", `/projects/${projectId}/jobs/${jobId}/play`);
  }

  async retryJob(projectId: number, jobId: number): Promise<void> {
    await this.request("POST", `/projects/${projectId}/jobs/${jobId}/retry`);
  }

  /** Starts a new merge request pipeline (the project's CI must define MR pipelines). */
  async createMergeRequestPipeline(projectId: number, iid: number): Promise<Pipeline> {
    return (await this.request<Pipeline>("POST", `/projects/${projectId}/merge_requests/${iid}/pipelines`)).data;
  }

  async listMergeRequestsForCommit(projectId: number, sha: string): Promise<MergeRequest[]> {
    return (
      await this.request<MergeRequest[]>("GET", `/projects/${projectId}/repository/commits/${sha}/merge_requests`)
    ).data;
  }

  async listMergedMergeRequests(projectId: number, targetBranch: string | null, updatedAfter?: string): Promise<MergeRequest[]> {
    const q = `state=merged${targetBranch ? `&target_branch=${encodeURIComponent(targetBranch)}` : ""}&order_by=updated_at&sort=asc${updatedAfter ? `&updated_after=${encodeURIComponent(updatedAfter)}` : ""}`;
    return this.paginate<MergeRequest>(`/projects/${projectId}/merge_requests?${q}`, 20);
  }

  async listPipelinesForCommit(projectId: number, sha: string, ref: string): Promise<Pipeline[]> {
    return (
      await this.request<Pipeline[]>("GET", `/projects/${projectId}/pipelines?sha=${sha}&ref=${encodeURIComponent(ref)}&order_by=id&sort=desc`)
    ).data;
  }

  /** The most recent deployments (one page). */
  async listRecentDeployments(projectId: number): Promise<Deployment[]> {
    return (await this.request<Deployment[]>("GET", `/projects/${projectId}/deployments?order_by=id&sort=desc&per_page=100`)).data;
  }

  /** Tags, newest commit first (one page of 100). */
  async listTags(projectId: number): Promise<Tag[]> {
    return (await this.request<Tag[]>("GET", `/projects/${projectId}/repository/tags?order_by=updated&sort=desc&per_page=100`)).data;
  }

  async compareCommits(projectId: number, from: string, to: string): Promise<string[]> {
    const { data } = await this.request<{ commits: { id: string }[] }>(
      "GET",
      `/projects/${projectId}/repository/compare?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    );
    return data.commits.map((c) => c.id);
  }

  async getRelease(projectId: number, tag: string): Promise<Release | null> {
    try {
      return (await this.request<Release>("GET", `/projects/${projectId}/releases/${encodeURIComponent(tag)}`)).data;
    } catch (e) {
      if (e instanceof GitLabError && e.status === 404) return null;
      throw e;
    }
  }

  async createRelease(projectId: number, tag: string, name: string, description: string): Promise<Release> {
    return (await this.request<Release>("POST", `/projects/${projectId}/releases`, { tag_name: tag, name, description })).data;
  }

  async updateRelease(projectId: number, tag: string, description: string): Promise<Release> {
    return (await this.request<Release>("PUT", `/projects/${projectId}/releases/${encodeURIComponent(tag)}`, { description })).data;
  }

  async findEnvironment(projectId: number, name: string): Promise<Environment | null> {
    const { data } = await this.request<Environment[]>("GET", `/projects/${projectId}/environments?name=${encodeURIComponent(name)}`);
    return data.find((e) => e.name === name) ?? null;
  }

  async stopEnvironment(projectId: number, environmentId: number): Promise<void> {
    await this.request("POST", `/projects/${projectId}/environments/${environmentId}/stop`);
  }

  async createInlineDiscussion(projectId: number, iid: number, body: string, position: InlinePosition): Promise<void> {
    await this.request("POST", `/projects/${projectId}/merge_requests/${iid}/discussions`, {
      body,
      position: { position_type: "text", ...position },
    });
  }
}
