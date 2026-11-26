/**
 * The runner pool for a Delvona installation: `pool.ts` runs it when
 * `CI_POOL_MODE=installation`.
 *
 * In the other mode (`pool.ts`) the pool signs in to GitHub as an App with
 * a key file and asks GitHub what waits. In this mode THE POOL HOLDS
 * NOTHING OF GITHUB'S: an address of a Delvona installation and the pool's
 * key, which the installation derived and showed once to the person who
 * registered the pool. The installation holds the runners' App and makes
 * each one-job configuration itself.
 *
 * What it does, every few seconds and at once on start: it reads its job
 * containers (by their label, as `pool.ts` does), tells the installation
 * what it has (`{ pool, free, runners: [{ name, state }] }`), signed, and
 * does what it is answered: `start` a container for each configuration
 * (handed to the container on its standard input, kept nowhere), and
 * `remove` the containers of names the installation no longer knows. A
 * container whose job ended is removed and reported `gone` once.
 *
 * What a thief of the key gets is what the installation hands out and no
 * more: configurations for runs it started, for the repositories this pool
 * serves. The key opens nothing of GitHub's.
 *
 * Settings (from the environment; `pool.sh` passes them):
 *   CI_POOL_MODE          installation
 *   CI_POOL_ADDRESS       the installation's address, `<origin>/inbound/plugins/github/pool`
 *   CI_POOL_ID            the pool's id, `<organization id>.<name>`, as its page shows it
 *   CI_POOL_KEY_FILE      the file holding the pool's key (64 hex digits)
 *   CI_POOL_SLOTS, CI_POOL_CPUS, CI_POOL_MEMORY, CI_POOL_LOOK_SECONDS,
 *   CI_POOL_JOB_MINUTES   as in the first mode
 *
 * The pure parts (the signature, the report, what an answer is, which
 * slot takes which runner) are exported for `pool-installation.test.ts`.
 */
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";

export const POOL_PATH = "/inbound/plugins/github/pool";
/** The most a request may be, as the installation bounds it. */
export const POOL_BODY_MAX_BYTES = 16 * 1024;

export type ReportedState = "starting" | "idle" | "busy" | "gone";
export interface PoolReport {
  pool: string;
  free: number;
  runners: { name: string; state: ReportedState }[];
}
export interface PoolStart {
  name: string;
  repository: string;
  config: string;
}
export interface PoolAnswer {
  start: PoolStart[];
  remove: string[];
}

/** A job container this pool holds, as its label and its log say. */
export interface Held {
  container: string;
  name: string;
  slot: number;
  repo: string;
  state: "idle" | "busy" | "ended";
  madeAt: number;
  busyAt?: number;
}

const KEY = /^[0-9a-f]{64}$/;
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const POOL_ID = /^[A-Za-z0-9_-]{1,64}\.[a-z][a-z0-9-]{0,31}$/;

/** `v1=<hex>`: the HMAC-SHA256, with the pool's key, of `v1`, the pool's
 *  id, the time and the body, a newline between (as the installation
 *  checks it). */
export function poolSignature(keyHex: string, poolId: string, time: number, body: string): string {
  if (!KEY.test(keyHex)) throw new Error("a pool's key is 64 hex digits");
  const mac = createHmac("sha256", Buffer.from(keyHex, "hex"))
    .update(`v1\n${poolId}\n${time}\n`)
    .update(body)
    .digest("hex");
  return `v1=${mac}`;
}

/** The time of the next request: now, and always above the last one sent,
 *  because the installation takes a time once and only above the last. */
export const nextTime = (last: number, now: number): number => Math.max(now, last + 1);

/** What the pool tells the installation. The pool's name is the part of
 *  its id after the organization's. */
export function poolReport(poolId: string, slots: number, held: readonly Held[]): PoolReport {
  const living = held.filter((h) => h.state !== "ended");
  return {
    pool: poolId.slice(poolId.indexOf(".") + 1),
    free: Math.max(0, slots - living.length),
    runners: held.map((h) => ({ name: h.name, state: h.state === "ended" ? "gone" : h.state })),
  };
}

/** An answer of the installation's, or null when it is not one. */
export function poolAnswerOf(value: unknown): PoolAnswer | null {
  if (typeof value !== "object" || value === null) return null;
  const o = value as Record<string, unknown>;
  if (!Array.isArray(o.start) || !Array.isArray(o.remove)) return null;
  const start: PoolStart[] = [];
  for (const entry of o.start as unknown[]) {
    const r = (entry ?? {}) as Record<string, unknown>;
    if (
      typeof r.name !== "string" ||
      !NAME.test(r.name) ||
      typeof r.repository !== "string" ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r.repository) ||
      typeof r.config !== "string" ||
      r.config.length === 0
    ) {
      return null;
    }
    start.push({ name: r.name, repository: r.repository, config: r.config });
  }
  const remove = (o.remove as unknown[]).filter(
    (name): name is string => typeof name === "string" && NAME.test(name),
  );
  return { start, remove };
}

/** Which free slot takes which runner: the lowest free slots, in the
 *  answer's order; a name already held is not started twice. */
export function slotsFor(
  answer: PoolAnswer,
  held: readonly Held[],
  slots: number,
): { slot: number; runner: PoolStart }[] {
  const taken = new Set(held.filter((h) => h.state !== "ended").map((h) => h.slot));
  const names = new Set(held.map((h) => h.name));
  const out: { slot: number; runner: PoolStart }[] = [];
  let slot = 0;
  for (const runner of answer.start) {
    if (names.has(runner.name)) continue;
    while (slot < slots && taken.has(slot)) slot += 1;
    if (slot >= slots) break;
    taken.add(slot);
    out.push({ slot, runner });
  }
  return out;
}

export interface Asking {
  address: string;
  poolId: string;
  key: string;
  fetch: (input: string, init: RequestInit) => Promise<Response>;
}

/** One request to the installation: the answer, or why there is none. */
export async function askInstallation(
  asking: Asking,
  report: PoolReport,
  time: number,
): Promise<{ answer: PoolAnswer } | { refused: string }> {
  const body = JSON.stringify(report);
  if (Buffer.byteLength(body) > POOL_BODY_MAX_BYTES) return { refused: "the report is too long" };
  let res: Response;
  try {
    res = await asking.fetch(asking.address, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-delvona-pool": asking.poolId,
        "x-delvona-pool-time": String(time),
        "x-delvona-pool-signature": poolSignature(asking.key, asking.poolId, time, body),
      },
      body,
      redirect: "manual",
    });
  } catch (error) {
    // What lies under "fetch failed" is what a person needs: the name was
    // not found, the connection was refused, the certificate is not trusted.
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    const why = cause?.code ?? cause?.message ?? String(error);
    return { refused: `the installation could not be reached (${why.slice(0, 200)})` };
  }
  if (res.status === 401) {
    return {
      refused:
        "the installation refused the pool (401): its key, its id, its clock, or the pool was revoked",
    };
  }
  if (res.status !== 200) return { refused: `the installation answered ${res.status}` };
  const answer = poolAnswerOf(await res.json().catch(() => null));
  return answer ? { answer } : { refused: "the installation's answer was not one" };
}

// ── the loop, with Docker ────────────────────────────────────────────────────

const LABEL = "delvona.pool";
const ENTRY = "/usr/local/bin/delvona-job-entry";
/** What `pool.sh status` prints: what the last look found. */
const STATUS_FILE = "/tmp/delvona-pool-status.txt";

/** What the last look found, in a line or two, for a person who asks
 *  whether the pool reaches its installation. */
export function statusText(
  at: string,
  address: string,
  asked: { answer: PoolAnswer } | { refused: string },
  report: PoolReport,
): string {
  if ("refused" in asked) return `${at}: NOT CONNECTED to ${address}: ${asked.refused}\n`;
  const living = report.runners.filter((r) => r.state !== "gone");
  const busy = living.filter((r) => r.state === "busy").length;
  return (
    `${at}: connected to ${address}\n` +
    `${living.length} runner(s), ${busy} with a job; ${report.free} slot(s) free\n`
  );
}

type Done = { code: number; out: string; err: string };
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

async function held(): Promise<Held[]> {
  const listed = await docker(["ps", "-aq", "--filter", `label=${LABEL}=job`]);
  if (listed.code !== 0) throw new Error("docker ps failed");
  const ids = listed.out.split("\n").filter(Boolean);
  if (ids.length === 0) return [];
  const format = "{{.Name}}\t{{.State.Status}}\t{{.Created}}\t{{json .Config.Labels}}";
  const inspected = await docker(["inspect", "--format", format, ...ids]);
  const found: Held[] = [];
  for (const line of inspected.out.split("\n").filter(Boolean)) {
    const [name, status, created, labels] = line.split("\t");
    if (!name || !labels) continue;
    const label = JSON.parse(labels) as Record<string, string>;
    const container = name.replace(/^\//, "");
    const printed = await docker(["logs", "--tail", "200", container]);
    const began = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)Z: Running job: /m.exec(printed.out);
    found.push({
      container,
      name: label[`${LABEL}.runner`] ?? container,
      slot: Number(label[`${LABEL}.slot`]),
      repo: label[`${LABEL}.repo`] ?? "",
      state: status !== "running" ? "ended" : began ? "busy" : "idle",
      madeAt: Date.parse(created ?? ""),
      ...(began ? { busyAt: Date.parse(`${began[1]}T${began[2]}Z`) } : {}),
    });
  }
  return found;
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

/** Run the pool in this mode until it is sent SIGTERM or SIGINT. */
export async function runInstallationPool(): Promise<void> {
  const address = setting("CI_POOL_ADDRESS");
  const poolId = setting("CI_POOL_ID");
  if (!POOL_ID.test(poolId))
    fail("CI_POOL_ID is <organization id>.<name>, as the pool's page shows it");
  // Read once, kept in this process only; never in a log or an argument.
  const key = readFileSync(
    setting("CI_POOL_KEY_FILE", "/run/delvona-pool/pool-key"),
    "utf8",
  ).trim();
  if (!KEY.test(key))
    fail("the file CI_POOL_KEY_FILE names does not hold a pool's key (64 hex digits)");
  const image = setting("CI_POOL_IMAGE", "delvona-pool:local");
  const slots = Number(setting("CI_POOL_SLOTS", "3"));
  const cpus = setting("CI_POOL_CPUS", "6");
  const memory = setting("CI_POOL_MEMORY", "12g");
  const lookMs = Number(setting("CI_POOL_LOOK_SECONDS", "3")) * 1000;
  const maxJobMs = Number(setting("CI_POOL_JOB_MINUTES", "60")) * 60_000;
  const log = (message: string): void =>
    console.log(`${new Date().toISOString().slice(11, 19)} ${message}`);
  const asking: Asking = { address, poolId, key, fetch: (input, init) => fetch(input, init) };
  let last = 0;
  let complained = "";

  const look = async (): Promise<void> => {
    const found = await held();
    // A job over its time is stopped; its runner is reported gone.
    for (const h of found) {
      if (h.state === "busy" && h.busyAt !== undefined && Date.now() - h.busyAt > maxJobMs) {
        await docker(["kill", h.container]);
        h.state = "ended";
        log(
          `slot ${h.slot}: KILLED the job of ${h.repo}: it ran past ${maxJobMs / 60_000} minutes`,
        );
      }
    }
    last = nextTime(last, Date.now());
    const report = poolReport(poolId, slots, found);
    const asked = await askInstallation(asking, report, last);
    try {
      const at = `${new Date().toISOString().slice(0, 19)}Z`;
      writeFileSync(`${STATUS_FILE}.new`, statusText(at, address, asked, report));
      renameSync(`${STATUS_FILE}.new`, STATUS_FILE);
    } catch {
      // The status file is for a person's eyes; the pool goes on without it.
    }
    if ("refused" in asked) {
      if (asked.refused !== complained) log(asked.refused);
      complained = asked.refused;
      return;
    }
    complained = "";
    // Told once: a container that ended is removed now.
    for (const h of found.filter((one) => one.state === "ended")) {
      await docker(["rm", "-f", "-v", h.container]);
      log(`slot ${h.slot}: runner ${h.name} of ${h.repo} is over; container removed`);
    }
    for (const name of asked.answer.remove) {
      const h = found.find((one) => one.name === name && one.state !== "ended");
      if (!h) continue;
      await docker(["rm", "-f", "-v", h.container]);
      log(`slot ${h.slot}: the installation no longer knows runner ${name}; removed`);
    }
    for (const { slot, runner } of slotsFor(asked.answer, found, slots)) {
      const container = `delvona-job-${slot}`;
      await docker(["rm", "-f", "-v", container]);
      const ran = await docker([
        ...["run", "-d", "--name", container, "--hostname", container, "--privileged", "--init"],
        ...["--cpus", cpus, "--memory", memory, "--memory-swap", memory],
        ...["--label", `${LABEL}=job`, "--label", `${LABEL}.slot=${slot}`],
        ...[
          "--label",
          `${LABEL}.repo=${runner.repository}`,
          "--label",
          `${LABEL}.runner=${runner.name}`,
        ],
        ...["--label", `${LABEL}.runner-id=0`],
        ...["-v", `delvona-pool-slot${slot}-docker:/var/lib/docker`],
        ...["-v", `delvona-pool-slot${slot}-work:/slot`],
        ...["--log-opt", "max-size=5m", "--log-opt", "max-file=2"],
        ...["--entrypoint", ENTRY, image],
      ]);
      if (ran.code !== 0) {
        // Docker's own last line says why (the machine has fewer
        // processors than CI_POOL_CPUS, there is no image). The
        // configuration is not in the arguments, so it is not in it.
        const why = ran.err.trim().split("\n").pop() ?? "";
        log(
          `slot ${slot}: the container for ${runner.repository} could not be made: ${why.slice(0, 300)}`,
        );
        continue;
      }
      // The one-job configuration goes in on standard input: in no
      // argument, no environment `docker inspect` shows, and no log.
      const handed = await docker(["exec", "-i", container, ENTRY, "take-config"], runner.config);
      if (handed.code !== 0) {
        await docker(["rm", "-f", "-v", container]);
        log(`slot ${slot}: the container did not take its configuration; removed`);
        continue;
      }
      log(`slot ${slot}: runner ${runner.name} started for ${runner.repository}`);
    }
  };

  let stopping = false;
  let wake = (): void => {};
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      stopping = true;
      wake();
    });
  }
  log(
    `the pool started in installation mode: ${slots} slots; it asks ${address} every ${lookMs / 1000} s`,
  );
  while (!stopping) {
    try {
      await look();
    } catch (error) {
      log(`a look failed (${error instanceof Error ? error.message : String(error)})`);
    }
    if (stopping) break;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, lookMs);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
  // Stopping: a runner with no job is removed here; the installation,
  // which no longer hears of it, removes it at GitHub within two minutes.
  // A job under way is left to finish.
  const left = await held().catch(() => [] as Held[]);
  for (const h of left) if (h.state === "idle") await docker(["rm", "-f", "-v", h.container]);
  log("the pool stopped");
}
