/**
 * What the pool does next, from what it sees: which repositories get a new
 * one-job runner in which slot, and which runners are removed. A pure
 * function (no GitHub, no Docker, no clock of its own), so it is tested as
 * it is (decide.test.ts). pool.ts gathers what it is given and carries out
 * what it answers.
 */

/** A job that waits for a runner: queued at GitHub, and every label it asks for is one the pool gives. */
export type WaitingJob = {
  repo: string;
  id: number;
  /** When it began to wait (milliseconds). */
  since: number;
  /** The runner GitHub names for it, while GitHub still calls the job waiting. */
  givenTo?: string;
};

/** A job's container, as the pool finds it on the machine. */
export type Runner = {
  slot: number;
  repo: string;
  name: string;
  /**
   * idle: made, and no job has begun in it (it starts, or it listens).
   * busy: a job runs in it. ended: its container is no longer running.
   */
  state: "idle" | "busy" | "ended";
  /** When the container was made (milliseconds). */
  madeAt: number;
  /** When its job began, once it has. */
  busyAt?: number;
  /** Whether GitHub's list of jobs shows the job it took (as given to this runner). */
  listed?: boolean;
  /** Made to stand ready after a job ended in its slot, and not for a job that waited. */
  ready?: boolean;
};

export type Limits = {
  /** How many jobs at once, over all repositories. Slots are numbered from 1. */
  slots: number;
  /** How long a runner may wait for a job before it is removed. */
  idleMs: number;
  /** The longest a job may run before its container is killed. */
  maxJobMs: number;
  /**
   * The runner itself says at once that a job began; GitHub's list of jobs
   * may show that job as waiting a moment longer, and the pool would make a
   * second runner for it. So a busy runner still answers one waiting job of
   * its repository until GitHub's list shows the job it took, and for this
   * long at most.
   */
  settleMs: number;
  /**
   * How long a slot keeps a runner ready after a job has ended in it (0 or
   * absent: it keeps none). A job waits about seven seconds for a runner
   * to be made and to start; the next job of the same repository finds
   * this one listening, in the slot that holds its kept workspace.
   */
  readyMs?: number;
};

export type Removal = {
  name: string;
  slot: number;
  /**
   * ended: the container stopped (its job ended, or it died).
   * idle: no job came within the idle time, and none of its repository waits.
   * stuck: jobs of its repository wait and it took none in twice the idle time.
   * too-long: its job ran past the longest time.
   */
  why: "ended" | "idle" | "stuck" | "too-long";
};

export type Decision = {
  /** Removed first: the slot of a removed runner may be given out again in the same answer. */
  remove: Removal[];
  /** `ready`: no job waits for it; it stands ready for the next (`Limits.readyMs`). */
  start: { repo: string; slot: number; ready?: true }[];
};

export function decide(
  now: number,
  queued: readonly WaitingJob[],
  runners: readonly Runner[],
  limits: Limits,
): Decision {
  // GitHub names a job's runner a moment before it calls the job begun
  // (seen with a runner that stood ready: the job was taken at once). A
  // job given to a runner of the pool's that is still there waits for none.
  const here = new Set(runners.filter((r) => r.state !== "ended").map((r) => r.name));
  const waiting = queued.filter((job) => job.givenTo === undefined || !here.has(job.givenTo));
  const waits = new Set(waiting.map((job) => job.repo));
  const remove: Removal[] = [];
  const kept: Runner[] = [];
  // When each repository's oldest waiting job began to wait.
  const waitsSince = new Map<string, number>();
  for (const job of waiting) {
    waitsSince.set(job.repo, Math.min(job.since, waitsSince.get(job.repo) ?? Infinity));
  }
  for (const runner of runners) {
    const why = whyRemove(now, runner, waitsSince.get(runner.repo), limits);
    if (why) remove.push({ name: runner.name, slot: runner.slot, why });
    else kept.push(runner);
  }

  // GitHub gives a waiting job to any idle runner that has its labels, so a
  // repository's runners answer its jobs by number, the oldest first.
  const answers = new Map<string, number>();
  for (const runner of kept) {
    const settling =
      runner.state === "busy" &&
      !runner.listed &&
      now - (runner.busyAt ?? runner.madeAt) < limits.settleMs;
    if (runner.state === "idle" || settling) {
      answers.set(runner.repo, (answers.get(runner.repo) ?? 0) + 1);
    }
  }
  // One queue for all repositories: the job that has waited longest is served first.
  const unmet: WaitingJob[] = [];
  for (const job of [...waiting].sort((a, b) => a.since - b.since || a.id - b.id)) {
    const left = answers.get(job.repo) ?? 0;
    if (left > 0) answers.set(job.repo, left - 1);
    else unmet.push(job);
  }

  const held = new Set(kept.map((runner) => runner.slot));
  const free: number[] = [];
  for (let slot = 1; slot <= limits.slots; slot++) if (!held.has(slot)) free.push(slot);

  // A job that finds no free slot takes the slot of a runner that only
  // stands ready for a repository of which nothing waits.
  const spare = kept.filter(
    (runner) =>
      runner.ready === true &&
      runner.state === "idle" &&
      !waits.has(runner.repo) &&
      runner.slot <= limits.slots,
  );
  while (unmet.length > free.length && spare.length > 0) {
    const given = spare.shift()!;
    remove.push({ name: given.name, slot: given.slot, why: "idle" });
    free.push(given.slot);
  }

  const start: Decision["start"] = [];
  for (const [i, slot] of free.entries()) {
    const job = unmet[i];
    if (!job) break;
    start.push({ repo: job.repo, slot });
  }

  // A slot whose job has just ended, and which no waiting job took, keeps
  // a runner of that repository ready: the next command of the session
  // that ran there does not wait for one to be made.
  if ((limits.readyMs ?? 0) > 0) {
    const given = new Set(start.map((one) => one.slot));
    for (const runner of runners) {
      const ranAJob = runner.state === "ended" && runner.busyAt !== undefined;
      if (!ranAJob || runner.slot > limits.slots || held.has(runner.slot)) continue;
      if (given.has(runner.slot)) continue;
      given.add(runner.slot);
      start.push({ repo: runner.repo, slot: runner.slot, ready: true });
    }
  }
  return { remove, start };
}

function whyRemove(
  now: number,
  runner: Runner,
  /** When the oldest waiting job of its repository began to wait, if one waits. */
  repoWaitsSince: number | undefined,
  limits: Limits,
): Removal["why"] | null {
  if (runner.state === "ended") return "ended";
  if (runner.state === "busy") {
    return now - (runner.busyAt ?? runner.madeAt) > limits.maxJobMs ? "too-long" : null;
  }
  const idleFor = now - runner.madeAt;
  // A runner whose repository has a waiting job is about to take it: it is
  // given twice the time, and after that it is not taking jobs at all. One
  // that stood ready is old when the job comes: its time is counted from
  // when the job began to wait.
  if (repoWaitsSince !== undefined) {
    const waited = runner.ready ? now - Math.max(runner.madeAt, repoWaitsSince) : idleFor;
    return waited > 2 * limits.idleMs ? "stuck" : null;
  }
  return idleFor > (runner.ready ? (limits.readyMs ?? 0) : limits.idleMs) ? "idle" : null;
}

/**
 * How long to wait before the next look. Looks that find nothing new cost
 * nothing, but an hour in which everything changes at every look could use
 * the whole allowance, and then no runner could be made at all. So the
 * looks slow down as GitHub's count for the hour nears its limit.
 */
export function waitBeforeLook(lookMs: number, used: number | null, limit: number | null): number {
  if (used === null || limit === null) return lookMs;
  const left = limit - used;
  if (left < limit / 20) return Math.max(lookMs, 60_000);
  if (left < limit / 5) return Math.max(lookMs, 15_000);
  return lookMs;
}
