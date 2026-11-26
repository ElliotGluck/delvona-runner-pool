/**
 * install.sh and pool.sh on a made-up machine: a home of its own, a `git`
 * and a `docker` that record how they were called and keep the little
 * state the scripts ask about (is there an image, is there a pool, which
 * image was it made from), and no other program a real machine might have.
 * So nothing is fetched, built or started. `node --test` runs it.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

const SOURCE = import.meta.dirname;
// A made-up key: sixty-four hex digits that open nothing.
const KEY = "0123456789abcdef".repeat(4);
const REPOSITORY = "https://git.example/delvona-runner-pool";

/** Where a program of the real machine is, for the made-up machine's PATH. */
function tool(name: string): string {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir && existsSync(join(dir, name))) return join(dir, name);
  }
  throw new Error(`this machine has no ${name}`);
}

const DOCKER = `#!/bin/sh
S="$FAKE_STATE"
echo "docker $*" >>"$S/calls"
case "$1" in
  info)
    case "$*" in *NCPU*) echo 4 ;; esac
    ;;
  image)
    [ -f "$S/image.id" ] || exit 1
    cat "$S/image.id"
    ;;
  inspect)
    case "$2" in
      delvona-pool:local)
        [ -f "$S/image.word" ] || exit 1
        cat "$S/image.word"
        ;;
      delvona-pool)
        [ -f "$S/pool.image" ] || exit 1
        case "$*" in
          *State.Running*) echo true ;;
          *delvona.pool.settings*) cat "$S/pool.settings" ;;
          *.Image*) cat "$S/pool.image" ;;
        esac
        ;;
      *) exit 1 ;;
    esac
    ;;
  build)
    for a in "$@"; do
      case "$a" in delvona.pool.files=*) echo "\${a#delvona.pool.files=}" >"$S/image.word" ;; esac
    done
    n=$(($(cat "$S/builds" 2>/dev/null || echo 0) + 1))
    echo "$n" >"$S/builds"
    echo "sha256:image$n" >"$S/image.id"
    ;;
  run)
    cat "$S/image.id" >"$S/pool.image"
    : >"$S/pool.settings"
    for a in "$@"; do
      case "$a" in delvona.pool.settings=*) echo "\${a#delvona.pool.settings=}" >"$S/pool.settings" ;; esac
    done
    ;;
  rm) rm -f "$S/pool.image" "$S/pool.settings" ;;
esac
exit 0
`;

const GIT = `#!/bin/sh
S="$FAKE_STATE"
echo "git $*" >>"$S/calls"
case "$1" in
  clone)
    for last in "$@"; do :; done
    mkdir -p "$last/.git"
    cp -p "$FAKE_SOURCE"/* "$last"/
    ;;
  -C)
    case "$3" in
      rev-parse) cat "$S/head" 2>/dev/null || echo one ;;
      pull)
        [ ! -f "$S/pull-fails" ] || exit 1
        [ ! -f "$S/newer" ] || mv "$S/newer" "$S/head"
        ;;
      config) echo "${REPOSITORY}" ;;
    esac
    ;;
esac
exit 0
`;

/** A machine: which of Docker and git it has is the caller's to say. */
function machine(has: { docker?: boolean; git?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "delvona-install-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const state = join(root, "state");
  for (const dir of [home, bin, state, join(home, ".config", "delvona-pool")]) {
    mkdirSync(dir, { recursive: true });
  }
  // Only what the scripts call, so that a real docker or git is not found.
  for (const name of [
    ...["bash", "sh", "env", "cat", "cp", "mv", "rm", "ls", "mkdir", "mktemp", "dirname"],
    ...["sha256sum", "cut", "tail", "realpath", "stat", "id", "awk", "sed", "paste", "xargs"],
  ]) {
    symlinkSync(tool(name), join(bin, name));
  }
  if (has.docker !== false) writeFileSync(join(bin, "docker"), DOCKER, { mode: 0o755 });
  if (has.git !== false) writeFileSync(join(bin, "git"), GIT, { mode: 0o755 });
  const keyFile = join(home, ".config", "delvona-pool", "house.key");
  const settings = join(home, ".config", "delvona-pool", "house.settings");
  writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
  writeFileSync(
    settings,
    [
      "CI_POOL_MODE=installation",
      "CI_POOL_ADDRESS=https://delvona.example/inbound/plugins/github/pool",
      "CI_POOL_ID=org_1.house",
      `CI_POOL_KEY_FILE="${keyFile}"`,
      "CI_POOL_SLOTS=1",
      "CI_POOL_MEMORY=8g",
      "",
    ].join("\n"),
  );
  const socket = join(root, "docker.sock");
  writeFileSync(socket, "");
  const dir = join(home, ".local", "share", "delvona-runner-pool");
  const run = (script: string, args: string[], env: Record<string, string> = {}) => {
    const ran = spawnSync(join(bin, "bash"), [script, ...args], {
      encoding: "utf8",
      env: {
        HOME: home,
        PATH: bin,
        FAKE_STATE: state,
        FAKE_SOURCE: SOURCE,
        CI_POOL_DOCKER_SOCKET: socket,
        ...env,
      },
    });
    return { ...ran, said: ran.stdout + ran.stderr };
  };
  const calls = (): string[] =>
    existsSync(join(state, "calls"))
      ? readFileSync(join(state, "calls"), "utf8").split("\n").filter(Boolean)
      : [];
  const forget = (): void => rmSync(join(state, "calls"), { force: true });
  return { root, home, state, dir, settings, keyFile, run, calls, forget };
}

test("it says which of Docker and git the machine lacks, and fetches nothing", () => {
  const noDocker = machine({ docker: false });
  const first = noDocker.run(join(SOURCE, "install.sh"), [], {
    DELVONA_POOL_REPOSITORY: REPOSITORY,
  });
  assert.equal(first.status, 1);
  assert.match(first.stderr, /this machine has no Docker/);
  assert.deepEqual(noDocker.calls(), []);

  const noGit = machine({ git: false });
  const second = noGit.run(join(SOURCE, "install.sh"), [], { DELVONA_POOL_REPOSITORY: REPOSITORY });
  assert.equal(second.status, 1);
  assert.match(second.stderr, /this machine has no git/);
  assert.equal(existsSync(noGit.dir), false);
});

test("the first time it fetches the repository, makes the image and starts the pool; again, it changes nothing", () => {
  const m = machine();
  const first = m.run(join(SOURCE, "install.sh"), [], {
    CI_POOL_SETTINGS: m.settings,
    DELVONA_POOL_REPOSITORY: REPOSITORY,
  });
  assert.equal(first.status, 0, first.said);
  assert.ok(m.calls().includes(`git clone --quiet --depth 1 ${REPOSITORY} ${m.dir}`));
  const built = m.calls().filter((call) => call.startsWith("docker build "));
  assert.equal(built.length, 1);
  assert.match(built[0]!, new RegExp(`--tag delvona-pool:local ${m.dir}$`));
  const started = m.calls().filter((call) => call.startsWith("docker run "));
  assert.equal(started.length, 1);
  for (const part of [
    "--name delvona-pool ",
    "-e CI_POOL_MODE=installation ",
    "-e CI_POOL_ADDRESS=https://delvona.example/inbound/plugins/github/pool ",
    "-e CI_POOL_ID=org_1.house ",
    "-e CI_POOL_SLOTS=1 ",
    "-e CI_POOL_MEMORY=8g ",
    // The made-up machine has four processors: a job is given four, not six.
    "-e CI_POOL_CPUS=4 ",
    `--label delvona.pool.settings=${m.settings} `,
    `-v ${m.keyFile}:/run/delvona-pool/pool-key:ro `,
    "--entrypoint node delvona-pool:local /opt/delvona-pool/pool.ts",
  ]) {
    assert.ok(started[0]!.includes(part), `the pool was started without: ${part}`);
  }
  assert.match(first.stdout, /fetched the pool's program to /);
  assert.match(first.stdout, /made delvona-pool:local/);
  assert.match(
    first.stdout,
    /started delvona-pool for the installation at https:\/\/delvona\.example/,
  );
  // The key is in its file and nowhere else: not said, not in an argument.
  assert.ok(!first.said.includes(KEY));
  assert.ok(!m.calls().join("\n").includes(KEY));

  // Again, as a person would: the installed copy, with nothing named.
  m.forget();
  const again = m.run(join(m.dir, "install.sh"), []);
  assert.equal(again.status, 0, again.said);
  assert.ok(m.calls().includes(`git -C ${m.dir} pull --quiet --ff-only`));
  assert.equal(m.calls().filter((call) => /^docker (build|run|stop|rm) /.test(call)).length, 0);
  assert.match(again.stdout, /there is no newer version/);
  assert.match(again.stdout, /the pool delvona-pool is there and running/);

  // Stopped, then started with nothing named: the same pool, from the
  // settings file the last one here was started with.
  assert.equal(m.run(join(m.dir, "pool.sh"), ["down"]).status, 0);
  m.forget();
  const up = m.run(join(m.dir, "pool.sh"), ["up"]);
  assert.equal(up.status, 0, up.said);
  const restarted = m.calls().filter((call) => call.startsWith("docker run "));
  assert.equal(restarted.length, 1);
  assert.ok(restarted[0]!.includes("-e CI_POOL_ID=org_1.house "));
});

test("a newer version is fetched, the image made again, and the pool started again with the settings it had", () => {
  const m = machine();
  const first = m.run(join(SOURCE, "install.sh"), [], {
    CI_POOL_SETTINGS: m.settings,
    DELVONA_POOL_REPOSITORY: REPOSITORY,
  });
  assert.equal(first.status, 0, first.said);
  // What a pull brings: another commit, and a file the image is made from changed.
  writeFileSync(join(m.state, "newer"), "two\n");
  appendFileSync(join(m.dir, "pool.ts"), "// a newer version\n");
  m.forget();
  const again = m.run(join(m.dir, "install.sh"), []);
  assert.equal(again.status, 0, again.said);
  assert.match(again.stdout, /fetched a newer version/);
  const did = m.calls().filter((call) => /^docker (build|run|stop|rm) /.test(call));
  assert.deepEqual(
    did.map((call) => call.split(" ")[1]),
    ["build", "stop", "rm", "run"],
  );
  // No settings file was named: the pool that ran said which was its own.
  assert.ok(did[3]!.includes(`--label delvona.pool.settings=${m.settings} `));
  assert.ok(did[3]!.includes("-e CI_POOL_ID=org_1.house "));
  assert.match(again.stdout, /stopped, to start again from the new one/);
  // The update was looked for once, not again by the newer install.sh.
  assert.equal(m.calls().filter((call) => call.includes(" pull ")).length, 1);
});

test("a pool that runs is not stopped when what it would be started again from is not at hand", () => {
  const m = machine();
  const first = m.run(join(SOURCE, "install.sh"), [], {
    CI_POOL_SETTINGS: m.settings,
    DELVONA_POOL_REPOSITORY: REPOSITORY,
  });
  assert.equal(first.status, 0, first.said);
  appendFileSync(join(m.dir, "pool.ts"), "// a newer version\n");
  rmSync(m.keyFile);
  m.forget();
  const up = m.run(join(m.dir, "pool.sh"), ["up"]);
  assert.equal(up.status, 1);
  assert.match(up.stderr, /the key file .* cannot be read/);
  assert.equal(m.calls().filter((call) => /^docker (run|stop|rm) /.test(call)).length, 0);
});

test("a place that holds something else is left alone", () => {
  const m = machine();
  mkdirSync(m.dir, { recursive: true });
  writeFileSync(join(m.dir, "notes.txt"), "mine\n");
  const ran = m.run(join(SOURCE, "install.sh"), [], { DELVONA_POOL_REPOSITORY: REPOSITORY });
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, /is not a clone of the pool's repository/);
  assert.equal(readFileSync(join(m.dir, "notes.txt"), "utf8"), "mine\n");
  assert.equal(m.calls().filter((call) => call.startsWith("git clone")).length, 0);
});

test("where no address is named, it is the one the copy it is run from came from", () => {
  const m = machine();
  const copy = join(m.root, "copy");
  mkdirSync(copy);
  writeFileSync(join(copy, "install.sh"), readFileSync(join(SOURCE, "install.sh")));
  chmodSync(join(copy, "install.sh"), 0o755);
  const ran = m.run(join(copy, "install.sh"), [], { CI_POOL_SETTINGS: m.settings });
  assert.equal(ran.status, 0, ran.said);
  assert.ok(m.calls().includes(`git -C ${copy} config --get remote.origin.url`));
  assert.ok(m.calls().includes(`git clone --quiet --depth 1 ${REPOSITORY} ${m.dir}`));
});

test("pool.sh alone prints its head: the commands and every setting", () => {
  const m = machine();
  const ran = m.run(join(SOURCE, "pool.sh"), []);
  assert.equal(ran.status, 2);
  for (const word of [
    "./pool.sh up",
    "CI_POOL_MODE=installation",
    "CI_POOL_KEY_FILE",
    "WHO MAY USE IT",
  ]) {
    assert.ok(ran.stdout.includes(word), word);
  }
  assert.ok(!ran.stdout.includes("set -euo pipefail"));
});
