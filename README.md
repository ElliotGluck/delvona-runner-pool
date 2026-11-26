# Delvona runner pool

A pool that starts one-job GitHub Actions runners on your machine for a
[Delvona](#what-delvona-is-here) installation. Each job gets a fresh
container; when the job ends the runner takes itself off GitHub and the
container is removed. The pool holds **nothing of GitHub's**: no token and no
App key. It asks your Delvona installation, which makes each runner itself.

## Start a pool

In Delvona, open your space's **Repositories** tab and press **Register a
runner pool**. The page gives you one block, shown once, with the pool's key
in it. Paste it into a terminal on the machine that will run the jobs. It
looks like this, in short (yours has your address, your pool's id and its key):

```sh
bash <<'DELVONA_POOL'
...                                  # it checks that Docker and git are here
( umask 077; printf '%s\n' '<the pool's key>' > "$key" )
...                                  # it writes the settings, fitted to the machine's memory
git clone --quiet --depth 1 'https://github.com/ElliotGluck/delvona-runner-pool' "$pool"
CI_POOL_SETTINGS="$settings" bash "$pool/install.sh"
DELVONA_POOL
```

The block writes the pool's settings and its key file (readable by you only)
under `~/.config/delvona-pool`, fetches this repository to
`~/.local/share/delvona-runner-pool`, and runs [`install.sh`](install.sh),
which makes the image and starts the pool. The first time, making the image
takes some minutes. After that the space's page says the machine is
connected.

## What the machine needs

- Linux, x86-64 or arm64. (Made and tried on x86-64. The arm64 image takes the
  same steps and has not been tried.)
- Docker, running, and yours to use without `sudo`.
- git.
- About 4 GB of disk for the image, and memory for the jobs: the block gives
  the pool one job at a time for every 16 GB the machine has, three at the
  most, and 8 GB a job on a machine under 40 GB (12 GB otherwise).
- A way out to your Delvona installation and to GitHub. Nothing has to reach
  the machine from outside: the pool asks, and is never asked.

## What a job can do on it

**A job runs whatever the pushed branch says, as root in a privileged
container, which is as good as root on the machine.** So use a machine you
trust every collaborator of the repository with, and private repositories
only. Never serve a public repository from it.

What the pool itself holds: the machine's Docker socket (it starts and
removes the job containers), and its key file, read-only. Whoever gets the
key gets the one-job runners your installation hands out for this pool, and
nothing else. The key opens nothing at GitHub. To end it, revoke the pool on
the page that registered it.

What a job's container holds of the machine: nothing. No directory, no
socket, no sign-in.

## What a job's container has

Debian 12, and:

|           |                                                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Docker    | the engine, the CLI, buildx and compose: a Docker of the job's own, inside its container, empty of containers and volumes when a job begins |
| Node      | 22, with npm and pnpm                                                                                                                       |
| Python    | 3.11, with pip and venv                                                                                                                     |
| Go        | 1.27                                                                                                                                        |
| Tools     | git, make, a C and C++ compiler, curl, wget, jq, zip and unzip, xz, rsync, an ssh client                                                    |
| A browser | Chromium (`/usr/bin/chromium`) and a font                                                                                                   |

The job runs as the user `runner`, who may `sudo` without a password. The
exact versions are at the top of the [`Dockerfile`](Dockerfile); everything
comes from a public place, by its version and, where its makers publish one,
its checksum.

A job's container is thrown away when the job ends. Two things stay for the
next job of the same slot, because fetching them again would cost every job
minutes: the job's Docker images and build cache, and a work directory with
the checkouts, the pnpm store and Go's module and build caches. They are the
volumes `delvona-pool-slot<n>-docker` and `delvona-pool-slot<n>-work`. Two
slots share nothing.

## Looking at it, and stopping it

```sh
cd ~/.local/share/delvona-runner-pool
./pool.sh status        # is it running, does it reach the installation, which jobs run
./pool.sh logs          # what it did last, one line for each event
./pool.sh down          # stop it; jobs under way finish (--wait waits for them, --now ends them)
./pool.sh up            # start it again
```

`./pool.sh` alone prints all of this and every setting.

## The settings

The block writes them to `~/.config/delvona-pool/<name>.settings`, one
`NAME=value` on a line. `./pool.sh status` names the file a running pool was
started with. To change one: edit the file, then `./pool.sh down` and
`CI_POOL_SETTINGS=<the file> ./pool.sh up`.

| Setting                 |                        |                                                                        |
| ----------------------- | ---------------------- | ---------------------------------------------------------------------- |
| `CI_POOL_MODE`          | `installation`         | the pool asks a Delvona installation                                   |
| `CI_POOL_ADDRESS`       |                        | the installation's address, `<origin>/inbound/plugins/github/pool`     |
| `CI_POOL_ID`            |                        | the pool's id, as the installation shows it                            |
| `CI_POOL_KEY_FILE`      |                        | the file that holds the pool's key                                     |
| `CI_POOL_SLOTS`         | 3                      | how many jobs at once                                                  |
| `CI_POOL_MEMORY`        | 12g                    | memory for each job, for everything in its container                   |
| `CI_POOL_CPUS`          | 6                      | processors for each job (the machine's own number, where it has fewer) |
| `CI_POOL_JOB_MINUTES`   | 60                     | the longest a job may run before its container is killed               |
| `CI_POOL_LOOK_SECONDS`  | 3                      | how often the pool asks the installation                               |
| `CI_POOL_DOCKER_SOCKET` | `/var/run/docker.sock` | the machine's Docker socket, where it is elsewhere                     |

## Updating

```sh
~/.local/share/delvona-runner-pool/install.sh
```

It fetches what is new, makes the image again if the files changed, and
starts the pool again from the new image with the settings it had. Jobs under
way go on in their own containers to their end. Run when nothing is new, it
says so and changes nothing.

## Removing everything

```sh
cd ~/.local/share/delvona-runner-pool
./pool.sh down --now                                                   # the pool and its job containers
docker volume ls -q --filter name=delvona-pool-slot | xargs -r docker volume rm   # what the slots kept
docker image rm delvona-pool:local                                     # the image
cd && rm -rf ~/.local/share/delvona-runner-pool ~/.config/delvona-pool # the program, the settings, the key
```

Then revoke the pool on the Delvona page that registered it.

## By hand, without the block

```sh
git clone https://github.com/ElliotGluck/delvona-runner-pool ~/.local/share/delvona-runner-pool
CI_POOL_SETTINGS=<your settings file> ~/.local/share/delvona-runner-pool/install.sh
```

`install.sh` needs Docker and git and says so if one is missing. It never
asks for a key and never prints one.

## Without a Delvona installation

The pool can also sign in to GitHub itself, as a GitHub App of yours that has
Administration (write) and Actions (read) on the repositories and nothing
else. It then looks for waiting jobs there, and a job names the pool by a
label: `runs-on: [self-hosted, <label>]`. The settings for that are in the
head of [`pool.sh`](pool.sh). In this mode the pool holds the App's key file.

## What is in this repository

| File                                |                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------ |
| `install.sh`                        | gets the pool onto a machine and starts it; safe to run again                        |
| `pool.sh`                           | `build`, `up`, `status`, `logs`, `down`; its head names every setting                |
| `Dockerfile`                        | the image, for the pool and for every job's container                                |
| `job-entry.sh`                      | what a job's container runs: its own Docker, the slot's volumes, the runner          |
| `pool-installation.ts`              | the pool for a Delvona installation                                                  |
| `pool.ts`, `decide.ts`, `github.ts` | the pool that signs in to GitHub itself                                              |
| `*.test.ts`                         | their tests: `node --test` (Node 22.18 or newer; they need no network and no Docker) |

## What Delvona is, here

Delvona is a product in which people and AI sessions work together in
spaces. A session that works on a GitHub repository runs its commands (a
build, the tests) as GitHub Actions jobs, so that they run on a machine you
choose and not inside Delvona. This pool is that machine's part.
