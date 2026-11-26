/**
 * The pool's sign-in at GitHub and its requests. A GitHub App: the App's own
 * token (a JWT signed with the App's key) is exchanged for an installation
 * token that reaches ONLY the repositories the pool serves and holds ONLY
 * what the pool uses (Administration: write, to make and delete one-job
 * runners; Actions: read, to see waiting jobs).
 *
 * Nothing here prints or returns a token, the JWT, the key, or the body of a
 * request or an answer: an error names the method, the path, the status and
 * GitHub's own message, and nothing else.
 *
 * Reads are conditional (If-None-Match with the ETag of the answer before):
 * GitHub answers 304 to a look that finds nothing new, and a 304 does not
 * count against the hourly limit.
 */
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

const b64 = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * The App's own token: `header.payload.signature`, RS256. GitHub takes one
 * that ends at most ten minutes after it was made; it is made a minute in
 * the past, for a clock that runs a little ahead of GitHub's.
 */
export function appJwt(appId: string, keyPem: string, nowSeconds: number): string {
  const head = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
    iat: nowSeconds - 60,
    exp: nowSeconds + 540,
    iss: appId,
  })}`;
  return `${head}.${createSign("RSA-SHA256").update(head).sign(keyPem).toString("base64url")}`;
}

/** What the pool's installation token may do, and nothing more. */
export const POOL_PERMISSIONS = { administration: "write", actions: "read" } as const;

export class GitHubError extends Error {
  readonly status: number;
  constructor(method: string, path: string, status: number, message: string) {
    super(`GitHub answered ${status} to ${method} ${path}${message ? `: ${message}` : ""}`);
    this.status = status;
  }
}

export type GitHubOptions = {
  appId: string;
  installationId: string;
  /** The App's key, by its path: read when a token is made, never kept. */
  keyFile: string;
  /** Full names (`owner/repo`) of the repositories the token is narrowed to. */
  repos: readonly string[];
  fetch?: typeof fetch;
  api?: string;
  now?: () => number;
};

/** What the requests have cost, for the log and for `status`. */
export type Counts = {
  /** Requests sent. */
  sent: number;
  /** Of those, answered 304: nothing new, and nothing counted against the limit. */
  unchanged: number;
  /** GitHub's own count of this hour's requests, its limit, and when the hour ends (seconds). */
  used: number | null;
  limit: number | null;
  resetAt: number | null;
};

export class GitHub {
  readonly counts: Counts = { sent: 0, unchanged: 0, used: null, limit: null, resetAt: null };
  private readonly opts: GitHubOptions;
  private readonly fetch: typeof fetch;
  private readonly api: string;
  private readonly now: () => number;
  private token = "";
  private tokenEndsAt = 0;
  /** The last answer to each read, with its ETag and the look it was last asked in. */
  private readonly answers = new Map<string, { etag: string; body: unknown; look: number }>();
  private look = 0;

  constructor(opts: GitHubOptions) {
    this.opts = opts;
    this.fetch = opts.fetch ?? fetch;
    this.api = opts.api ?? "https://api.github.com";
    this.now = opts.now ?? Date.now;
  }

  /**
   * A new look begins: answers that the last two looks did not ask for again
   * are forgotten (the jobs of a run that has ended).
   */
  nextLook(): void {
    this.look += 1;
    for (const [path, answer] of this.answers) {
      if (answer.look < this.look - 2) this.answers.delete(path);
    }
  }

  /** A read. An answer of 304 gives back what the same read answered before. */
  async get<T>(path: string): Promise<T> {
    const before = this.answers.get(path);
    const res = await this.send("GET", path, undefined, before?.etag);
    if (res.status === 304 && before) {
      before.look = this.look;
      return before.body as T;
    }
    if (!res.ok) throw await this.error("GET", path, res);
    const body = (await res.json()) as T;
    const etag = res.headers.get("etag");
    if (etag) this.answers.set(path, { etag, body, look: this.look });
    return body;
  }

  async post<T>(path: string, body: object): Promise<T> {
    const res = await this.send("POST", path, body);
    if (!res.ok) throw await this.error("POST", path, res);
    return (await res.json()) as T;
  }

  /** A deletion. Answers the status: 204 done, 404 already gone, 422 refused (GitHub says why in the error). */
  async delete(path: string): Promise<number> {
    const res = await this.send("DELETE", path);
    if (res.status === 204 || res.status === 404) return res.status;
    throw await this.error("DELETE", path, res);
  }

  private async send(
    method: string,
    path: string,
    body?: object,
    etag?: string,
  ): Promise<Response> {
    const token = await this.installationToken();
    const res = await this.fetch(`${this.api}${path}`, {
      method,
      headers: {
        ...headers(token),
        ...(etag ? { "if-none-match": etag } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    this.count(res);
    return res;
  }

  /** The installation token, renewed ten minutes before it ends. */
  private async installationToken(): Promise<string> {
    if (this.token && this.now() < this.tokenEndsAt - 10 * 60_000) return this.token;
    const owners = new Set(this.opts.repos.map((full) => full.split("/")[0]));
    if (owners.size !== 1) throw new Error("the repositories of one pool belong to one owner");
    const jwt = appJwt(
      this.opts.appId,
      readFileSync(this.opts.keyFile, "utf8"),
      Math.floor(this.now() / 1000),
    );
    const path = `/app/installations/${this.opts.installationId}/access_tokens`;
    const res = await this.fetch(`${this.api}${path}`, {
      method: "POST",
      headers: { ...headers(jwt), "content-type": "application/json" },
      body: JSON.stringify({
        repositories: this.opts.repos.map((full) => full.split("/")[1]),
        permissions: POOL_PERMISSIONS,
      }),
    });
    if (!res.ok) throw await this.error("POST", path, res);
    const made = (await res.json()) as { token: string; expires_at: string };
    this.token = made.token;
    this.tokenEndsAt = Date.parse(made.expires_at);
    // An ETag belongs to the token that got it: start again with the new one.
    this.answers.clear();
    return this.token;
  }

  private count(res: Response): void {
    this.counts.sent += 1;
    if (res.status === 304) this.counts.unchanged += 1;
    const number = (name: string): number | null => {
      const value = res.headers.get(name);
      return value === null ? null : Number(value);
    };
    this.counts.used = number("x-ratelimit-used") ?? this.counts.used;
    this.counts.limit = number("x-ratelimit-limit") ?? this.counts.limit;
    this.counts.resetAt = number("x-ratelimit-reset") ?? this.counts.resetAt;
  }

  private async error(method: string, path: string, res: Response): Promise<GitHubError> {
    const body = (await res.json().catch(() => null)) as { message?: unknown } | null;
    const message = typeof body?.message === "string" ? body.message : "";
    return new GitHubError(method, path.split("?")[0] ?? path, res.status, message);
  }
}

function headers(token: string): Record<string, string> {
  return {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "ci-runner-pool",
    authorization: `Bearer ${token}`,
  };
}
