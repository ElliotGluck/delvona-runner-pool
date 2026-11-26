/**
 * The pool's deciding function, without GitHub or Docker.
 * Run: node --test.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, waitBeforeLook, type Limits, type Runner, type WaitingJob } from "./decide.ts";

const limits: Limits = { slots: 3, idleMs: 120_000, maxJobMs: 3_600_000, settleMs: 10_000 };
const now = 10_000_000;
const A = "owner/a";
const B = "owner/b";

const job = (repo: string, id: number, agoMs: number): WaitingJob => ({
  repo,
  id,
  since: now - agoMs,
});
const runner = (
  slot: number,
  repo: string,
  state: Runner["state"],
  madeAgoMs: number,
  busyAgoMs?: number,
): Runner => ({
  slot,
  repo,
  name: `r${slot}`,
  state,
  madeAt: now - madeAgoMs,
  ...(busyAgoMs === undefined ? {} : { busyAt: now - busyAgoMs }),
});

test("nothing waits, nothing runs: nothing to do", () => {
  assert.deepEqual(decide(now, [], [], limits), { remove: [], start: [] });
});

test("one waiting job gets the first free slot", () => {
  assert.deepEqual(decide(now, [job(A, 1, 1000)], [], limits).start, [{ repo: A, slot: 1 }]);
});

test("three jobs and two slots: two runners, the third waits", () => {
  const waiting = [job(A, 1, 3000), job(A, 2, 2000), job(A, 3, 1000)];
  const d = decide(now, waiting, [], { ...limits, slots: 2 });
  assert.deepEqual(d.start, [
    { repo: A, slot: 1 },
    { repo: A, slot: 2 },
  ]);
});

test("a runner that has no job yet answers one waiting job: no second runner for it", () => {
  const d = decide(now, [job(A, 1, 5000)], [runner(1, A, "idle", 3000)], limits);
  assert.deepEqual(d, { remove: [], start: [] });
});

test("an idle runner of another repository does not answer the job", () => {
  const d = decide(now, [job(A, 1, 5000)], [runner(1, B, "idle", 3000)], limits);
  assert.deepEqual(d.start, [{ repo: A, slot: 2 }]);
});

test("busy runners hold their slots; the free slot is the one given", () => {
  const runners = [runner(1, A, "busy", 60_000, 50_000), runner(3, A, "busy", 60_000, 50_000)];
  const d = decide(now, [job(A, 9, 1000)], runners, limits);
  assert.deepEqual(d.start, [{ repo: A, slot: 2 }]);
});

test("all slots busy: the job waits", () => {
  const runners = [1, 2, 3].map((slot) => runner(slot, A, "busy", 60_000, 50_000));
  assert.deepEqual(decide(now, [job(B, 9, 1000)], runners, limits).start, []);
});

test("two repositories share the slots: the job that has waited longest is served first", () => {
  const waiting = [job(A, 1, 1000), job(A, 2, 2000), job(B, 3, 9000), job(A, 4, 5000)];
  const d = decide(now, waiting, [runner(1, A, "busy", 60_000, 50_000)], limits);
  assert.deepEqual(d.start, [
    { repo: B, slot: 2 },
    { repo: A, slot: 3 },
  ]);
});

test("a repository's idle runner answers its OLDEST job; the younger one queues with the rest", () => {
  // A has an idle runner and two jobs (waiting 9 s and 1 s); B has one job waiting 5 s.
  // The runner answers A's 9-second job, so B's job is ahead of A's second.
  const waiting = [job(A, 1, 9000), job(A, 2, 1000), job(B, 3, 5000)];
  const d = decide(now, waiting, [runner(1, A, "idle", 2000)], { ...limits, slots: 2 });
  assert.deepEqual(d.start, [{ repo: B, slot: 2 }]);
});

test("a runner whose job began a moment ago answers one waiting job until GitHub lists its job", () => {
  // GitHub's list may show the job it took as waiting for a moment longer.
  const d = decide(now, [job(A, 1, 8000)], [runner(1, A, "busy", 6000, 2000)], limits);
  assert.deepEqual(d.start, []);
  // Once the list shows the job this runner took, a job that waits is another job.
  const listed = { ...runner(1, A, "busy", 6000, 2000), listed: true };
  assert.deepEqual(decide(now, [job(A, 2, 8000)], [listed], limits).start, [{ repo: A, slot: 2 }]);
  // And a list that never shows it holds a waiting job back for a moment only.
  const later = decide(now, [job(A, 1, 30_000)], [runner(1, A, "busy", 28_000, 24_000)], limits);
  assert.deepEqual(later.start, [{ repo: A, slot: 2 }]);
});

test("a runner whose container ended is removed, and its slot is given out at once", () => {
  const runners = [runner(1, A, "ended", 60_000, 50_000), runner(2, A, "busy", 60_000, 50_000)];
  const d = decide(now, [job(A, 7, 1000)], runners, { ...limits, slots: 2 });
  assert.deepEqual(d.remove, [{ name: "r1", slot: 1, why: "ended" }]);
  assert.deepEqual(d.start, [{ repo: A, slot: 1 }]);
});

test("a runner that got no job is removed after the idle time, not before", () => {
  assert.deepEqual(decide(now, [], [runner(1, A, "idle", 119_000)], limits).remove, []);
  assert.deepEqual(decide(now, [], [runner(1, A, "idle", 121_000)], limits).remove, [
    { name: "r1", slot: 1, why: "idle" },
  ]);
});

test("while a job of its repository waits an idle runner gets twice the time, then it is stuck", () => {
  const waiting = [job(A, 1, 200_000)];
  assert.deepEqual(decide(now, waiting, [runner(1, A, "idle", 200_000)], limits), {
    remove: [],
    start: [],
  });
  const d = decide(now, waiting, [runner(1, A, "idle", 241_000)], limits);
  assert.deepEqual(d.remove, [{ name: "r1", slot: 1, why: "stuck" }]);
  // The job still waits, so the freed slot gets a new runner in the same answer.
  assert.deepEqual(d.start, [{ repo: A, slot: 1 }]);
});

test("a job over the longest time is killed", () => {
  const d = decide(now, [], [runner(2, A, "busy", 3_700_000, 3_601_000)], limits);
  assert.deepEqual(d.remove, [{ name: "r2", slot: 2, why: "too-long" }]);
  const ok = decide(now, [], [runner(2, A, "busy", 3_700_000, 3_599_000)], limits);
  assert.deepEqual(ok.remove, []);
});

test("fewer slots than before: runners above the number finish, and no new one is made there", () => {
  const runners = [runner(3, A, "busy", 60_000, 50_000)];
  const d = decide(now, [job(A, 1, 3000), job(A, 2, 2000)], runners, { ...limits, slots: 1 });
  assert.deepEqual(d, { remove: [], start: [{ repo: A, slot: 1 }] });
});

test("more idle runners than jobs: the spare ones stay until the idle time", () => {
  const runners = [runner(1, A, "idle", 5000), runner(2, A, "idle", 5000)];
  assert.deepEqual(decide(now, [job(A, 1, 6000)], runners, limits), { remove: [], start: [] });
});

test("looks slow down as the hour's allowance of requests runs out", () => {
  assert.equal(waitBeforeLook(3000, null, null), 3000);
  assert.equal(waitBeforeLook(3000, 100, 5000), 3000);
  assert.equal(waitBeforeLook(3000, 4001, 5000), 15_000);
  assert.equal(waitBeforeLook(3000, 4800, 5000), 60_000);
  assert.equal(waitBeforeLook(3000, 5000, 5000), 60_000);
  // A pool told to look seldom is not made to look more often.
  assert.equal(waitBeforeLook(30_000, 4001, 5000), 30_000);
});

// ── a runner kept ready after a job (Limits.readyMs) ─────────────────────────
const keeps: Limits = { ...limits, readyMs: 600_000 };
const ready = (slot: number, repo: string, madeAgoMs: number): Runner => ({
  ...runner(slot, repo, "idle", madeAgoMs),
  ready: true,
});

test("a slot whose job has just ended keeps a runner of that repository ready, when asked to", () => {
  const ended = [runner(1, A, "ended", 60_000, 50_000)];
  assert.deepEqual(decide(now, [], ended, keeps), {
    remove: [{ name: "r1", slot: 1, why: "ended" }],
    start: [{ repo: A, slot: 1, ready: true }],
  });
  // Not asked to (the default): as before.
  assert.deepEqual(decide(now, [], ended, limits).start, []);
  assert.deepEqual(decide(now, [], ended, { ...limits, readyMs: 0 }).start, []);
});

test("a runner that ended without a job, or was removed for another reason, leaves none ready", () => {
  assert.deepEqual(decide(now, [], [runner(1, A, "ended", 60_000)], keeps).start, []);
  assert.deepEqual(decide(now, [], [runner(1, A, "idle", 121_000)], keeps).start, []);
  const tooLong = [runner(1, A, "busy", 4_000_000, 3_700_000)];
  assert.deepEqual(decide(now, [], tooLong, keeps).start, []);
});

test("a waiting job takes the slot of an ended job before a ready runner is made there", () => {
  const d = decide(now, [job(B, 7, 1000)], [runner(1, A, "ended", 60_000, 50_000)], {
    ...keeps,
    slots: 1,
  });
  assert.deepEqual(d.start, [{ repo: B, slot: 1 }]);
  // With a second slot free the job takes it, and the first stands ready.
  const two = decide(now, [job(B, 7, 1000)], [runner(2, A, "ended", 60_000, 50_000)], keeps);
  assert.deepEqual(two.start, [
    { repo: B, slot: 1 },
    { repo: A, slot: 2, ready: true },
  ]);
});

test("a ready runner answers the next job of its repository: no second runner", () => {
  assert.deepEqual(decide(now, [job(A, 1, 1000)], [ready(1, A, 300_000)], keeps), {
    remove: [],
    start: [],
  });
});

test("a ready runner waits the ready time, not the idle time", () => {
  assert.deepEqual(decide(now, [], [ready(1, A, 599_000)], keeps).remove, []);
  assert.deepEqual(decide(now, [], [ready(1, A, 601_000)], keeps), {
    remove: [{ name: "r1", slot: 1, why: "idle" }],
    start: [],
  });
});

test("a ready runner is not called stuck the moment a job comes: its time runs from the job's wait", () => {
  assert.deepEqual(decide(now, [job(A, 1, 1000)], [ready(1, A, 500_000)], keeps).remove, []);
  const stuck = decide(now, [job(A, 1, 241_000)], [ready(1, A, 500_000)], keeps);
  assert.deepEqual(stuck.remove, [{ name: "r1", slot: 1, why: "stuck" }]);
  assert.deepEqual(stuck.start, [{ repo: A, slot: 1 }]);
});

test("a ready runner gives its slot to another repository's job when no slot is free", () => {
  const runners = [ready(1, A, 30_000), runner(2, A, "busy", 60_000, 50_000)];
  const d = decide(now, [job(B, 7, 1000)], runners, { ...keeps, slots: 2 });
  assert.deepEqual(d.remove, [{ name: "r1", slot: 1, why: "idle" }]);
  assert.deepEqual(d.start, [{ repo: B, slot: 1 }]);
  // A free slot is taken first, and the ready runner stays.
  assert.deepEqual(decide(now, [job(B, 7, 1000)], [ready(1, A, 30_000)], keeps), {
    remove: [],
    start: [{ repo: B, slot: 2 }],
  });
  // One that is about to take a job of its own repository is not given away.
  const own = decide(now, [job(A, 1, 500), job(B, 7, 1000)], [ready(1, A, 30_000)], {
    ...keeps,
    slots: 1,
  });
  assert.deepEqual(own, { remove: [], start: [] });
});

test("with no slots (GitHub cannot be asked, or fewer slots than before) none is made ready", () => {
  const ended = [runner(1, A, "ended", 60_000, 50_000), runner(3, A, "ended", 60_000, 50_000)];
  assert.deepEqual(decide(now, [], ended, { ...keeps, slots: 0 }).start, []);
  assert.deepEqual(decide(now, [], ended, { ...keeps, slots: 2 }).start, [
    { repo: A, slot: 1, ready: true },
  ]);
});

test("a job GitHub has given to a runner of the pool's, and still calls waiting, gets no second runner", () => {
  // The runner says its job began, GitHub's list names the runner for the
  // job (so the runner is listed) and still calls the job queued.
  const taken: Runner = { ...runner(1, A, "busy", 30_000, 1000), listed: true };
  const given: WaitingJob = { ...job(A, 1, 3000), givenTo: "r1" };
  assert.deepEqual(decide(now, [given], [taken], limits), { remove: [], start: [] });
  // Without the name it is a second job, as before.
  assert.deepEqual(decide(now, [job(A, 1, 3000)], [taken], limits).start, [{ repo: A, slot: 2 }]);
  // Given to a runner that is gone, or to one that is not the pool's: it waits.
  const gone = [runner(1, A, "ended", 30_000, 20_000)];
  assert.deepEqual(decide(now, [given], gone, limits).start, [{ repo: A, slot: 1 }]);
  const other: WaitingJob = { ...job(A, 2, 3000), givenTo: "someone-elses" };
  assert.deepEqual(decide(now, [other], [], limits).start, [{ repo: A, slot: 1 }]);
});
