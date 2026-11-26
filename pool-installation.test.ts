/**
 * The pool's installation mode (pool-installation.ts): the signature as
 * the installation checks it, the report, what an answer is, which slot
 * takes which runner, and one request answered, with no Docker and no
 * network. `node --test` runs it.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  askInstallation,
  nextTime,
  poolAnswerOf,
  poolReport,
  poolSignature,
  slotsFor,
  statusText,
  type Held,
} from "./pool-installation.ts";

const KEY = "ab".repeat(32);
const ID = "org_1.house";

const heldOne = (over: Partial<Held>): Held => ({
  container: "delvona-job-0",
  name: "dr-a",
  slot: 0,
  repo: "o/r",
  state: "idle",
  madeAt: 0,
  ...over,
});

test("the signature is the HMAC of v1, the id, the time and the body", () => {
  const body = JSON.stringify({ pool: "house", free: 1, runners: [] });
  const expected = createHmac("sha256", Buffer.from(KEY, "hex"))
    .update(`v1\n${ID}\n1800000000000\n${body}`)
    .digest("hex");
  assert.equal(poolSignature(KEY, ID, 1_800_000_000_000, body), `v1=${expected}`);
  assert.throws(() => poolSignature("not-a-key", ID, 1, body), /64 hex digits/);
});

test("a time is never sent twice", () => {
  assert.equal(nextTime(0, 1000), 1000);
  assert.equal(nextTime(1000, 1000), 1001);
  assert.equal(nextTime(1500, 1000), 1501);
});

test("the report: free slots, and what ended reported gone", () => {
  const report = poolReport(ID, 3, [
    heldOne({ name: "dr-a", state: "busy" }),
    heldOne({ name: "dr-b", slot: 1, state: "ended" }),
  ]);
  assert.deepEqual(report, {
    pool: "house",
    free: 2,
    runners: [
      { name: "dr-a", state: "busy" },
      { name: "dr-b", state: "gone" },
    ],
  });
});

test("an answer is read to its fields, and refused when it is not one", () => {
  assert.deepEqual(
    poolAnswerOf({
      start: [{ name: "dr-a", repository: "o/r", config: "c" }],
      remove: ["dr-x", 7],
    }),
    { start: [{ name: "dr-a", repository: "o/r", config: "c" }], remove: ["dr-x"] },
  );
  assert.equal(
    poolAnswerOf({ start: [{ name: "../etc", repository: "o/r", config: "c" }], remove: [] }),
    null,
  );
  assert.equal(
    poolAnswerOf({ start: [{ name: "dr-a", repository: "o/r; rm", config: "c" }], remove: [] }),
    null,
  );
  assert.equal(poolAnswerOf({ start: [] }), null);
});

test("runners take the lowest free slots, and a name held is not started twice", () => {
  const answer = {
    start: [
      { name: "dr-a", repository: "o/r", config: "1" },
      { name: "dr-b", repository: "o/r", config: "2" },
      { name: "dr-c", repository: "o/r", config: "3" },
    ],
    remove: [],
  };
  const out = slotsFor(answer, [heldOne({ name: "dr-a", slot: 1 })], 3);
  assert.deepEqual(
    out.map((one) => [one.slot, one.runner.name]),
    [
      [0, "dr-b"],
      [2, "dr-c"],
    ],
  );
});

test("one request: signed headers out, the answer in; a refusal in words", async () => {
  const sent: { url: string; init: RequestInit }[] = [];
  const answer = { start: [{ name: "dr-a", repository: "o/r", config: "c" }], remove: [] };
  const asked = await askInstallation(
    {
      address: "https://example.test/inbound/plugins/github/pool",
      poolId: ID,
      key: KEY,
      fetch: async (url, init) => {
        sent.push({ url, init });
        return new Response(JSON.stringify(answer), { status: 200 });
      },
    },
    { pool: "house", free: 1, runners: [] },
    1_800_000_000_000,
  );
  assert.deepEqual(asked, { answer });
  const headers = sent[0]!.init.headers as Record<string, string>;
  assert.equal(headers["x-delvona-pool"], ID);
  assert.equal(headers["x-delvona-pool-time"], "1800000000000");
  assert.equal(
    headers["x-delvona-pool-signature"],
    poolSignature(KEY, ID, 1_800_000_000_000, String(sent[0]!.init.body)),
  );
  const refused = await askInstallation(
    {
      address: "https://example.test/x",
      poolId: ID,
      key: KEY,
      fetch: async () => new Response(null, { status: 401 }),
    },
    { pool: "house", free: 1, runners: [] },
    1,
  );
  assert.ok("refused" in refused && /refused the pool/.test(refused.refused));
});

test("what status shows says whether the installation was reached, and what runs", () => {
  const report = poolReport(ID, 2, [
    heldOne({ state: "busy" }),
    heldOne({ name: "dr-b", slot: 1 }),
  ]);
  const at = "2026-01-01T00:00:00Z";
  assert.equal(
    statusText(at, "https://delvona.example/pool", { answer: { start: [], remove: [] } }, report),
    `${at}: connected to https://delvona.example/pool\n2 runner(s), 1 with a job; 0 slot(s) free\n`,
  );
  assert.equal(
    statusText(
      at,
      "https://delvona.example/pool",
      { refused: "the installation answered 502" },
      report,
    ),
    `${at}: NOT CONNECTED to https://delvona.example/pool: the installation answered 502\n`,
  );
});
