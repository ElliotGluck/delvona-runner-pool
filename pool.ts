/**
 * The runner pool: it looks at the repositories it serves, and for each job
 * that waits it makes a runner that takes exactly ONE job, in a fresh
 * container, up to a fixed number at once (slots). When the job ends the
 * runner takes itself off GitHub and the container is removed.
 *
 * It runs in the container `delvona-pool` (pool.sh makes it), which holds
 * the machine's Docker socket and the App's key file, read-only. Its
 * settings are in its environment (pool.sh's header names them).
 *
 * It keeps nothing that matters in its own memory: every look starts from
 * the job containers Docker has (found by their label, their state read from
 * what the runner in them printed) and from GitHub's lists. So it can be
 * stopped and started at any moment.
 *
 * What a job's container is, and what it keeps from one job to the next, is
 * in job-entry.sh. What the pool decides from what it sees is in decide.ts.
 *
 * ANOTHER MODE, `CI_POOL_MODE=installation`: the pool holds nothing of
 * GitHub's, and asks a Delvona installation for one-job configurations
 * instead (pool-installation.ts says how). Nothing below runs in that mode.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import {
  decide,
  waitBeforeLook,
  type Limits,
  type Removal,
  type Runner,
  type WaitingJob,
} from "./decide.ts";
import { GitHub, GitHubError } from "./github.ts";

/** The label job containers are found by, and the prefix their runners are found by at GitHub. */
const LABEL = "delvona.pool";
const PREFIX = "delvona-pool-";
const ENTRY = "/usr/local/bin/delvona-job-entry";
const STATUS_FILE = "/tmp/delvona-pool-status.txt";

type Repo = { full: string; label: string };

if (process.env.CI_POOL_MODE === "installation") {
  const { runInstallationPool } = await import("./pool-installation.ts");
  await runInstallationPool();
  process.exit(0);
}

function fail(message: string): never {
  console.error(`pool: ${message}`);
  process.exit(2);
}
function setting(name: string, fallback?: string): string {
  const value = process.env[name] || fallback;
  if (value === undefined) fail(`${name} is not set (pool.sh names the settings)`);
  return value;
}
function number(name: string, fallback: string): number {
  const value = Number(setting(name, fallback));
  if (!Number.isFinite(value) || value <= 0) fail(`${name} must be a number above 0`);
  return value;
}

const repos: Repo[] = setting("CI_POOL_REPOS")
  .split(/[\s,]+/)
  .filter(Boolean)
  .map((entry) => {
    const found = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)=([A-Za-z0-9_.-]+)$/.exec(entry);
    if (!found) fail(`CI_POOL_REPOS: "${entry}" is not <owner>/<repo>=<label>`);
    return { full: found[1]!, label: found[2]! };
  });
if (repos.length === 0) fail("CI_POOL_REPOS names no repository");
const image = setting("CI_POOL_IMAGE", "delvona-pool:local");
const cpus = setting("CI_POOL_CPUS", "6");
const memory = setting("CI_POOL_MEMORY", "12g");
const lookMs = number("CI_POOL_LOOK_SECONDS", "3") * 1000;
// 0, the default: no runner is kept ready after a job (decide.ts says what one is).
const readySeconds = Number(process.env.CI_POOL_READY_SECONDS || "0");
if (!Number.isFinite(readySeconds) || readySeconds < 0) {
  fail("CI_POOL_READY_SECONDS must be a number, 0 or above");
}
const limits: Limits = {
  slots: number("CI_POOL_SLOTS", "3"),
  idleMs: number("CI_POOL_IDLE_SECONDS", "120") * 1000,
  maxJobMs: number("CI_POOL_JOB_MINUTES", "60") * 60_000,
  settleMs: 10_000,
  readyMs: readySeconds * 1000,
};
const gh = new GitHub({
  appId: setting("CI_POOL_APP_ID"),
  installationId: setting("CI_POOL_INSTALLATION_ID"),
  keyFile: setting("CI_POOL_APP_KEY_FILE", "/run/delvona-pool/app-key.pem"),
  repos: repos.map((repo) => repo.full),
});

const clock = (ms: number): string => new Date(ms).toISOString().slice(11, 19);
const seconds = (ms: number): number => Math.round(ms / 1000);
function log(message: string): void {
  console.log(`${new Date().toISOString().slice(0, 19)}Z ${message}`);
}
/** The same complaint is logged once a minute at most. */
const complained = new Map<string, number>();
function complain(message: string): void {
  const now = Date.now();
  if ((complained.get(message) ?? 0) > now - 60_000) return;
  complained.set(message, now);
  log(message);
}
const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

type Done = { code: number; out: string; err: string };
/** One docker command. What goes in on standard input appears nowhere else. */
function docker(args: string[], input?: string): Promise<Done> {
  return new Promise((resolve) => {
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
    child.on("error", (error) => resolve({ code: 127, out, err: String(error) }));
    child.on("close", (code) => resolve({ code: code ?? 1, out, err }));
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}
const firstLine = (text: string): string => text.trim().split("\n")[0] ?? "";

/** A job's container: what decide() needs, and what the log says of it. */
type Container = Runner & {
  container: string;
  runnerId: number;
  exitCode: number;
  outOfMemory: boolean;
  endedAt: number;
  /** The job's name and its result, as the runner printed them. */
  job?: string;
  result?: string;
};

async function containers(): Promise<Container[]> {
  const listed = await docker(["ps", "-aq", "--filter", `label=${LABEL}=job`]);
  if (listed.code !== 0) throw new Error(`docker ps failed: ${firstLine(listed.err)}`);
  const ids = listed.out.split("\n").filter(Boolean);
  if (ids.length === 0) return [];
  const format =
    "{{.Name}}\t{{.State.Status}}\t{{.State.ExitCode}}\t{{.State.OOMKilled}}\t{{.Created}}\t{{.State.FinishedAt}}\t{{json .Config.Labels}}";
  const inspected = await docker(["inspect", "--format", format, ...ids]);
  const found: Container[] = [];
  for (const line of inspected.out.split("\n").filter(Boolean)) {
    const [name, status, exitCode, oom, created, finished, labels] = line.split("\t");
    if (!name || !labels) continue;
    const label = JSON.parse(labels) as Record<string, string>;
    const container = name.replace(/^\//, "");
    // What the runner printed: when its job began, and how it ended.
    const printed = await docker(["logs", "--tail", "200", container]);
    const began = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)Z: Running job: (.*)$/m.exec(printed.out);
    const ended = /Z: Job .* completed with result: (\w+)/.exec(printed.out);
    found.push({
      container,
      slot: Number(label[`${LABEL}.slot`]),
      repo: label[`${LABEL}.repo`] ?? "",
      name: label[`${LABEL}.runner`] ?? container,
      runnerId: Number(label[`${LABEL}.runner-id`]),
      state: status !== "running" ? "ended" : began ? "busy" : "idle",
      madeAt: Date.parse(created ?? ""),
      ...(began ? { busyAt: Date.parse(`${began[1]}T${began[2]}Z`), job: began[3] } : {}),
      ...(label[`${LABEL}.ready`] === "1" ? { ready: true } : {}),
      ...(ended ? { result: ended[1] } : {}),
      exitCode: Number(exitCode),
      outOfMemory: oom === "true",
      endedAt: Date.parse(finished ?? ""),
    });
  }
  return found.sort((a, b) => a.slot - b.slot);
}

type Run = { id: number; status: string };
type Job = {
  id: number;
  run_id: number;
  name: string;
  status: string;
  labels: string[];
  created_at: string;
  runner_name: string | null;
};
type Waiting = WaitingJob & { name: string; run: number };

/**
 * The jobs of one repository that wait for a runner of the pool's, and the
 * runners GitHub's lists show a job as given to.
 */
async function waitingOf(repo: Repo): Promise<{ waiting: Waiting[]; taken: string[] }> {
  const gives = new Set(["self-hosted", repo.label.toLowerCase()]);
  // The runs that are waiting or under way. GitHub's lists by status are
  // complete, and show a new run a second or two after the plain list of
  // the newest runs does (measured), so that one is read as well.
  const pages = await Promise.all(
    ["per_page=10", "status=queued&per_page=100", "status=in_progress&per_page=100"].map((query) =>
      gh.get<{ workflow_runs: Run[] }>(`/repos/${repo.full}/actions/runs?${query}`),
    ),
  );
  const runs = new Set<number>();
  for (const page of pages) {
    for (const run of page.workflow_runs) if (run.status !== "completed") runs.add(run.id);
  }
  // A run that is seconds old may be in the list before its jobs can be
  // asked for (GitHub answers 404): it has none yet.
  const lists = await Promise.all(
    [...runs].map((run) =>
      gh
        .get<{
          jobs: Job[];
        }>(`/repos/${repo.full}/actions/runs/${run}/jobs?filter=latest&per_page=100`)
        .catch((error: unknown) => {
          if (error instanceof GitHubError && error.status === 404) return { jobs: [] };
          throw error;
        }),
    ),
  );
  const jobs = lists.flatMap((list) => list.jobs);
  const waiting = jobs
    .filter((job) => job.status === "queued" && job.labels.every((l) => gives.has(l.toLowerCase())))
    .map((job) => ({
      repo: repo.full,
      id: job.id,
      since: Date.parse(job.created_at),
      name: job.name,
      run: job.run_id,
      ...(job.runner_name ? { givenTo: job.runner_name } : {}),
    }));
  return { waiting, taken: jobs.flatMap((job) => (job.runner_name ? [job.runner_name] : [])) };
}

const runnerPath = (c: { repo: string; runnerId: number }): string =>
  `/repos/${c.repo}/actions/runners/${c.runnerId}`;

/** When GitHub's runners are next compared with the containers (0: now). */
let sweepAt = 0;

/** Delete a runner's registration, if it is still there. Says whether it is gone. */
async function deregister(c: Container, say: boolean): Promise<boolean> {
  try {
    const status = await gh.delete(runnerPath(c));
    if (status === 204 && say) log(`slot ${c.slot}: runner ${c.name} deleted at GitHub`);
    return true;
  } catch (error) {
    // GitHub does not let go of a runner while it still counts its job as
    // running: the sweep tries again until it does.
    complain(`slot ${c.slot}: runner ${c.name} is still registered (${reason(error)})`);
    sweepAt = Math.min(sweepAt, Date.now() + 20_000);
    return false;
  }
}

async function remove(c: Container, why: Removal["why"]): Promise<void> {
  const where = `slot ${c.slot}`;
  if (why === "idle" || why === "stuck") {
    // At GitHub first. Once it is gone there no job can be given to it; and
    // if GitHub refuses, a job is being given to it right now: it stays.
    if (!(await deregister(c, false))) return;
    await docker(["rm", "-f", "-v", c.container]);
    const waited = seconds(Date.now() - c.madeAt);
    log(
      why === "idle"
        ? `${where}: removed runner ${c.name} of ${c.repo}, here and at GitHub: no job came in ${waited} s`
        : `${where}: removed runner ${c.name} of ${c.repo}, here and at GitHub: jobs wait and it took none in ${waited} s`,
    );
    return;
  }
  const ran = seconds((why === "ended" ? c.endedAt : Date.now()) - (c.busyAt ?? c.madeAt));
  await docker(["rm", "-f", "-v", c.container]);
  if (why === "too-long") {
    log(
      `${where}: KILLED the job "${c.job}" of ${c.repo}: it ran ${ran} s, and the longest a job may run is ${seconds(limits.maxJobMs)} s`,
    );
  } else if (c.result) {
    log(
      `${where}: job "${c.job}" of ${c.repo} ended (${c.result}) after ${ran} s; container removed`,
    );
    return; // The runner took itself off GitHub when its job ended.
  } else {
    const how = `exit code ${c.exitCode}${c.outOfMemory ? ", out of memory" : ""}`;
    log(
      c.job
        ? `${where}: the container DIED while the job "${c.job}" of ${c.repo} ran, ${ran} s into it (${how}); removed`
        : `${where}: the container of runner ${c.name} ended before a job began (${how}); removed`,
    );
  }
  await deregister(c, true);
}

async function start(repo: Repo, slot: number, ready = false): Promise<void> {
  const began = Date.now();
  const name = `${PREFIX}s${slot}-${randomBytes(3).toString("hex")}`;
  const container = `delvona-job-${slot}`;
  let made: { runner: { id: number }; encoded_jit_config: string };
  try {
    made = await gh.post(`/repos/${repo.full}/actions/runners/generate-jitconfig`, {
      name,
      runner_group_id: 1,
      labels: ["self-hosted", repo.label],
    });
  } catch (error) {
    complain(`slot ${slot}: no runner could be made for ${repo.full} (${reason(error)})`);
    return;
  }
  const registered = { slot, name, repo: repo.full, runnerId: made.runner.id } as Container;
  const ran = await docker([
    ...["run", "-d", "--name", container, "--hostname", container, "--privileged", "--init"],
    ...["--cpus", cpus, "--memory", memory, "--memory-swap", memory],
    ...["--label", `${LABEL}=job`, "--label", `${LABEL}.slot=${slot}`],
    ...["--label", `${LABEL}.repo=${repo.full}`, "--label", `${LABEL}.runner=${name}`],
    ...["--label", `${LABEL}.runner-id=${made.runner.id}`],
    ...(ready ? ["--label", `${LABEL}.ready=1`] : []),
    ...["-v", `delvona-pool-slot${slot}-docker:/var/lib/docker`],
    ...["-v", `delvona-pool-slot${slot}-work:/slot`],
    ...["--log-opt", "max-size=5m", "--log-opt", "max-file=2"],
    ...["--entrypoint", ENTRY, image],
  ]);
  if (ran.code !== 0) {
    complain(`slot ${slot}: the container could not be made (${firstLine(ran.err)})`);
    await deregister(registered, false);
    return;
  }
  // The one-job configuration goes in on standard input: it is in no
  // argument, no environment that `docker inspect` shows, and no log.
  const handed = await docker(
    ["exec", "-i", container, ENTRY, "take-config"],
    made.encoded_jit_config,
  );
  if (handed.code !== 0) {
    complain(`slot ${slot}: the container did not take its configuration; removed`);
    await docker(["rm", "-f", "-v", container]);
    await deregister(registered, false);
    return;
  }
  known.set(name, "idle");
  log(
    `slot ${slot}: runner ${name} made for ${repo.full} in ${Date.now() - began} ms${ready ? `, to stand ready ${readySeconds} s for the next job` : ""}`,
  );
}

/**
 * GitHub's runners against the containers: a runner of the pool's (by its
 * name) that has no container is deleted there. This is what cleans up
 * after a container that died, and after a pool that stopped halfway.
 */
async function sweep(live: ReadonlySet<string>): Promise<void> {
  let left = 0;
  for (const repo of repos) {
    const list = await gh.get<{ runners: { id: number; name: string }[] }>(
      `/repos/${repo.full}/actions/runners?per_page=100`,
    );
    for (const runner of list.runners) {
      if (!runner.name.startsWith(PREFIX) || live.has(runner.name)) continue;
      try {
        if ((await gh.delete(runnerPath({ repo: repo.full, runnerId: runner.id }))) === 204) {
          log(`runner ${runner.name} of ${repo.full} had no container: deleted at GitHub`);
        }
      } catch (error) {
        left += 1;
        complain(
          `runner ${runner.name} of ${repo.full} has no container and is still registered (${reason(error)})`,
        );
      }
    }
  }
  // One that GitHub will not let go of yet is asked for again every two minutes.
  sweepAt = Date.now() + (left > 0 ? 2 : 10) * 60_000;
}

/** What the pool last saw of each runner, to say once that a job began. In memory only. */
const known = new Map<string, Runner["state"]>();
const seen = new Set<number>();
let first = true;

function note(found: Container[]): void {
  for (const c of found) {
    const before = known.get(c.name);
    if (first) {
      const what = c.state === "busy" ? `the job "${c.job}" runs` : c.state;
      log(`slot ${c.slot}: found runner ${c.name} of ${c.repo} (${what}): taken up`);
    } else if (c.state === "busy" && before !== "busy") {
      const after = seconds((c.busyAt ?? Date.now()) - c.madeAt);
      log(
        `slot ${c.slot}: job "${c.job}" of ${c.repo} began, ${after} s after its runner was made`,
      );
    }
    known.set(c.name, c.state);
  }
  const names = new Set(found.map((c) => c.name));
  for (const name of known.keys()) if (!names.has(name)) known.delete(name);
  first = false;
}

function noteWaiting(waiting: Waiting[]): void {
  const ids = new Set(waiting.map((job) => job.id));
  for (const job of waiting) {
    if (seen.has(job.id)) continue;
    seen.add(job.id);
    log(
      `job seen: "${job.name}" of ${job.repo} (run ${job.run}, job ${job.id}), waiting since ${clock(job.since)}`,
    );
  }
  for (const id of seen) if (!ids.has(id)) seen.delete(id);
}

function writeStatus(found: Container[], waiting: Waiting[] | null): void {
  const now = Date.now();
  const lines = [
    `looked at ${clock(now)} UTC; ${limits.slots} slots of ${cpus} processors and ${memory}; serves ${repos.map((r) => `${r.full} (label ${r.label})`).join(", ")}`,
  ];
  for (let slot = 1; slot <= Math.max(limits.slots, ...found.map((c) => c.slot)); slot++) {
    const c = found.find((one) => one.slot === slot);
    if (!c) lines.push(`slot ${slot}: free`);
    else if (c.state === "busy") {
      lines.push(
        `slot ${slot}: ${c.repo}, job "${c.job}" since ${clock(c.busyAt ?? c.madeAt)} (${seconds(now - (c.busyAt ?? c.madeAt))} s), runner ${c.name}`,
      );
    } else {
      lines.push(
        `slot ${slot}: ${c.repo}, runner ${c.name} ${c.state === "idle" ? "has no job yet" : "ended"}, made ${clock(c.madeAt)} (${seconds(now - c.madeAt)} s ago)`,
      );
    }
  }
  if (waiting === null) lines.push("waiting: GitHub could not be asked at the last look");
  else if (waiting.length === 0) lines.push("waiting: nothing");
  for (const job of waiting ?? []) {
    lines.push(
      `waiting: "${job.name}" of ${job.repo} (job ${job.id}) since ${clock(job.since)} (${seconds(now - job.since)} s)`,
    );
  }
  const { sent, unchanged, used, limit } = gh.counts;
  lines.push(
    `GitHub: ${sent} requests since the pool started, ${unchanged} of them answered "nothing new"; ${used ?? "?"} of ${limit ?? "?"} counted this hour`,
  );
  writeFileSync(`${STATUS_FILE}.new`, `${lines.join("\n")}\n`);
  renameSync(`${STATUS_FILE}.new`, STATUS_FILE);
}

/** Every ten minutes: what the looks cost. */
let counted = { at: Date.now(), sent: 0, unchanged: 0, used: null as number | null };
function noteCost(): void {
  const now = Date.now();
  counted.used ??= gh.counts.used;
  if (now - counted.at < 10 * 60_000) return;
  const { sent, unchanged, used, limit } = gh.counts;
  const cost =
    used !== null && counted.used !== null && used >= counted.used ? `${used - counted.used}` : "?";
  log(
    `GitHub, last ${Math.round((now - counted.at) / 60_000)} minutes: ${sent - counted.sent} requests, ${unchanged - counted.unchanged} answered "nothing new", ${cost} counted against the limit (${used ?? "?"} of ${limit ?? "?"} this hour)`,
  );
  counted = { at: now, sent, unchanged, used };
}

async function look(): Promise<void> {
  gh.nextLook();
  const found = await containers();
  note(found);

  let waiting: Waiting[] | null = null;
  try {
    const answers = await Promise.all(repos.map(waitingOf));
    waiting = answers.flatMap((answer) => answer.waiting);
    noteWaiting(waiting);
    const taken = new Set(answers.flatMap((answer) => answer.taken));
    for (const c of found) c.listed = taken.has(c.name);
    if (Date.now() >= sweepAt) await sweep(new Set(found.map((c) => c.name)));
  } catch (error) {
    complain(`GitHub could not be asked (${reason(error)}): looking again in ${lookMs / 1000} s`);
  }

  // Without GitHub's answer nothing is started and no idle runner is given
  // up; a container that ended, or a job over its time, is still removed.
  const decision = waiting
    ? decide(Date.now(), waiting, found, limits)
    : decide(Date.now(), [], found, {
        ...limits,
        slots: 0,
        idleMs: Infinity,
        readyMs: Infinity,
      });
  for (const removal of decision.remove) {
    const c = found.find((one) => one.name === removal.name);
    if (c) await remove(c, removal.why);
  }
  await Promise.all(
    decision.start.map(async ({ repo, slot, ready }) => {
      // A runner that stood for a repository the pool no longer serves
      // leaves no ready one behind.
      const served = repos.find((r) => r.full === repo);
      if (served) await start(served, slot, ready === true);
    }),
  );
  writeStatus(found, waiting);
  noteCost();
}

let stopping = false;
let waited = lookMs;
let wake = (): void => {};
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    stopping = true;
    wake();
  });
}

log(
  `the pool started: ${limits.slots} slots of ${cpus} processors and ${memory}; it looks every ${lookMs / 1000} s; a runner waits ${limits.idleMs / 1000} s for a job${readySeconds > 0 ? `, and one stands ready ${readySeconds} s after a job has ended` : ""}; a job may run ${limits.maxJobMs / 60_000} minutes; serves ${repos.map((r) => `${r.full} (label ${r.label})`).join(", ")}`,
);
while (!stopping) {
  try {
    await look();
  } catch (error) {
    if (error instanceof GitHubError || error instanceof Error)
      complain(`a look failed (${error.message})`);
  }
  if (stopping) break;
  const wait = waitBeforeLook(lookMs, gh.counts.used, gh.counts.limit);
  if (wait !== waited) {
    waited = wait;
    log(
      wait === lookMs
        ? `looking every ${lookMs / 1000} s again`
        : `GitHub has counted ${gh.counts.used} of this hour's ${gh.counts.limit} requests: looking every ${wait / 1000} s until the hour ends`,
    );
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, wait);
    wake = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}

// Stopping: a runner that has no job is taken away, here and at GitHub, so
// that no job is given to a runner nobody watches. A job under way is left
// to finish: its runner takes itself off GitHub, and the next pool that
// starts removes its container.
const left = await containers().catch(() => [] as Container[]);
for (const c of left) if (c.state === "idle") await remove(c, "idle");
const busy = left.filter((c) => c.state === "busy");
log(
  busy.length === 0
    ? "the pool stopped: no job was under way"
    : `the pool stopped: ${busy.length} job(s) under way are left to finish (${busy.map((c) => `slot ${c.slot}: "${c.job}" of ${c.repo}`).join("; ")})`,
);
