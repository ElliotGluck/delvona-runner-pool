/**
 * The pool's sign-in at GitHub, against a key made here and a GitHub that is
 * a function. Run: node --test.
 */
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { GitHub, GitHubError, appJwt } from "./github.ts";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const keyPem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const dir = mkdtempSync(join(tmpdir(), "ci-pool-test-"));
const keyFile = join(dir, "key.pem");
writeFileSync(keyFile, keyPem, { mode: 0o600 });
after(() => rmSync(dir, { recursive: true, force: true }));

const decode = (part: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;

test("the App's token: three parts, RS256, the App as issuer, ten minutes at most", () => {
  const now = 1_800_000_000;
  const parts = appJwt("12345", keyPem, now).split(".");
  assert.equal(parts.length, 3);
  const [head, payload] = parts as [string, string, string];
  assert.deepEqual(decode(head), { alg: "RS256", typ: "JWT" });
  const claims = decode(payload) as { iat: number; exp: number; iss: string };
  assert.equal(claims.iss, "12345");
  assert.ok(claims.iat <= now, "made in the past, for a clock ahead of GitHub's");
  assert.ok(claims.exp > now);
  assert.ok(
    claims.exp - claims.iat <= 600,
    "GitHub refuses one that lasts longer than ten minutes",
  );
  for (const part of parts) assert.match(part, /^[A-Za-z0-9_-]+$/);
});

test("the App's token: the signature is the key's, over header.payload", () => {
  const [head, payload, signature] = appJwt("12345", keyPem, 1_800_000_000).split(".") as [
    string,
    string,
    string,
  ];
  const verifies = (signed: string): boolean =>
    createVerify("RSA-SHA256").update(signed).verify(publicKey, signature, "base64url");
  assert.equal(verifies(`${head}.${payload}`), true);
  assert.equal(verifies(`${head}.${payload}x`), false);
});

type Call = { method: string; path: string; headers: Record<string, string>; body: unknown };

/** A GitHub that answers from a table and remembers what it was asked. */
function fakeGitHub(answer: (call: Call) => Response): { calls: Call[]; fetch: typeof fetch } {
  const calls: Call[] = [];
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call: Call = {
      method: init?.method ?? "GET",
      path: String(input).replace("https://api.github.com", ""),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return answer(call);
  };
  return { calls, fetch: fake as typeof fetch };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(status === 304 || status === 204 ? null : JSON.stringify(body), { status, headers });

const TOKEN = "ghs_installation_token_of_the_test";
const tokenAnswer = (endsInMs: number, now: number): Response =>
  json(201, { token: TOKEN, expires_at: new Date(now + endsInMs).toISOString() });

function pool(github: { fetch: typeof fetch }, now: () => number): GitHub {
  return new GitHub({
    appId: "12345",
    installationId: "678",
    keyFile,
    repos: ["owner/one", "owner/two"],
    fetch: github.fetch,
    now,
  });
}

test("the installation token is narrowed to the served repositories and to what the pool uses", async () => {
  const now = 1_800_000_000_000;
  const github = fakeGitHub((call) =>
    call.path.endsWith("/access_tokens") ? tokenAnswer(3_600_000, now) : json(200, { ok: true }),
  );
  await pool(github, () => now).get("/repos/owner/one/actions/runs");
  const [mint, read] = github.calls as [Call, Call];
  assert.equal(mint.method, "POST");
  assert.equal(mint.path, "/app/installations/678/access_tokens");
  assert.deepEqual(mint.body, {
    repositories: ["one", "two"],
    permissions: { administration: "write", actions: "read" },
  });
  // The exchange is signed with the App's token; the read with the installation's.
  const jwt = (mint.headers.authorization ?? "").replace("Bearer ", "");
  const [head, payload, signature] = jwt.split(".") as [string, string, string];
  assert.ok(
    createVerify("RSA-SHA256")
      .update(`${head}.${payload}`)
      .verify(publicKey, signature, "base64url"),
  );
  assert.equal(read.headers.authorization, `Bearer ${TOKEN}`);
});

test("the token is kept until ten minutes before it ends, then made again", async () => {
  let now = 1_800_000_000_000;
  const github = fakeGitHub((call) =>
    call.path.endsWith("/access_tokens") ? tokenAnswer(3_600_000, now) : json(200, {}),
  );
  const gh = pool(github, () => now);
  const mints = (): number => github.calls.filter((c) => c.path.endsWith("/access_tokens")).length;
  await gh.get("/a");
  now += 49 * 60_000;
  await gh.get("/a");
  assert.equal(mints(), 1);
  now += 2 * 60_000;
  await gh.get("/a");
  assert.equal(mints(), 2);
});

test("a read is asked again with the ETag of its last answer; 304 gives that answer back", async () => {
  const now = 1_800_000_000_000;
  let reads = 0;
  const github = fakeGitHub((call) => {
    if (call.path.endsWith("/access_tokens")) return tokenAnswer(3_600_000, now);
    reads += 1;
    return reads === 1
      ? json(200, { jobs: [1] }, { etag: '"abc"', "x-ratelimit-used": "7" })
      : json(304, null, { "x-ratelimit-used": "7" });
  });
  const gh = pool(github, () => now);
  assert.deepEqual(await gh.get("/runs"), { jobs: [1] });
  assert.deepEqual(await gh.get("/runs"), { jobs: [1] });
  assert.equal(github.calls[1]?.headers["if-none-match"], undefined);
  assert.equal(github.calls[2]?.headers["if-none-match"], '"abc"');
  assert.deepEqual(
    { sent: gh.counts.sent, unchanged: gh.counts.unchanged, used: gh.counts.used },
    { sent: 2, unchanged: 1, used: 7 },
  );
});

test("an answer nobody asked for again in two looks is forgotten", async () => {
  const now = 1_800_000_000_000;
  const github = fakeGitHub((call) =>
    call.path.endsWith("/access_tokens")
      ? tokenAnswer(3_600_000, now)
      : json(200, {}, { etag: '"abc"' }),
  );
  const gh = pool(github, () => now);
  await gh.get("/jobs-of-a-run");
  for (let i = 0; i < 3; i++) gh.nextLook();
  await gh.get("/jobs-of-a-run");
  assert.equal(github.calls.at(-1)?.headers["if-none-match"], undefined);
});

test("an error names the method, the path and GitHub's message, and no token", async () => {
  const now = 1_800_000_000_000;
  const github = fakeGitHub((call) =>
    call.path.endsWith("/access_tokens")
      ? tokenAnswer(3_600_000, now)
      : json(403, { message: "Resource not accessible by integration", token: TOKEN }),
  );
  const failed = await pool(github, () => now)
    .post("/repos/owner/one/actions/runners/generate-jitconfig", { name: "x" })
    .catch((error: unknown) => error);
  assert.ok(failed instanceof GitHubError);
  assert.equal(failed.status, 403);
  assert.equal(
    failed.message,
    "GitHub answered 403 to POST /repos/owner/one/actions/runners/generate-jitconfig: Resource not accessible by integration",
  );
  assert.ok(!failed.message.includes(TOKEN));
});

test("a deletion answers 204 or 404 as they are, and throws on a refusal", async () => {
  const now = 1_800_000_000_000;
  const status = new Map([
    ["/gone", 404],
    ["/there", 204],
    ["/busy", 422],
  ]);
  const github = fakeGitHub((call) =>
    call.path.endsWith("/access_tokens")
      ? tokenAnswer(3_600_000, now)
      : json(status.get(call.path) ?? 500, { message: "Runner is busy" }),
  );
  const gh = pool(github, () => now);
  assert.equal(await gh.delete("/there"), 204);
  assert.equal(await gh.delete("/gone"), 404);
  await assert.rejects(gh.delete("/busy"), /422 to DELETE \/busy: Runner is busy/);
});

test("repositories of two owners are refused before anything is sent", async () => {
  const github = fakeGitHub(() => json(500, {}));
  const gh = new GitHub({
    appId: "1",
    installationId: "2",
    keyFile,
    repos: ["one/a", "two/b"],
    fetch: github.fetch,
  });
  await assert.rejects(gh.get("/x"), /one owner/);
  assert.equal(github.calls.length, 0);
});
