#!/usr/bin/env bash
# The runner pool for GitHub Actions: several jobs at once, each on a runner
# made for that ONE job in a fresh container. A small container, delvona-pool,
# learns which jobs wait; for each it starts a one-job runner in a container
# of its own (delvona-job-<slot>), up to a fixed number at once. When the job
# ends the runner takes itself off GitHub and the container is removed.
#
# Run it on the machine that is to run the jobs. It needs Docker.
#
#   ./pool.sh build            make the image (again)
#   ./pool.sh up               make the image if there is none or the files here changed since it
#                              was made, and start the pool, with the settings the last pool here
#                              had unless others are named; a pool that runs an older image is
#                              started again from the new one
#   ./pool.sh status           the pool, each job container and since when, what waits
#   ./pool.sh logs [lines]     what the pool did last, one line for each event
#   ./pool.sh down             stop the pool: runners that have no job are removed; jobs under
#                              way are left to finish and are named
#   ./pool.sh down --wait      the same, and wait until those jobs have ended
#   ./pool.sh down --now       the same, and remove their containers (those jobs fail)
#
# ITS SETTINGS, read when `up` makes the pool: from the environment, or from
# the file CI_POOL_SETTINGS names (default ~/.config/delvona-pool/settings),
# one NAME=value on a line.
#
# For a Delvona installation (the usual use: the installation's page for a
# space's repositories writes this file for you). The pool holds NOTHING of
# GitHub's: it asks the installation, which makes each one-job runner itself.
#   CI_POOL_MODE=installation
#   CI_POOL_ADDRESS          the installation's address, <origin>/inbound/plugins/github/pool
#   CI_POOL_ID               the pool's id, <organization id>.<name>, as the installation shows it
#   CI_POOL_KEY_FILE         the file holding the pool's key (shown once when the pool is
#                            registered), by its path on this machine
#   CI_POOL_SLOTS         3    how many jobs at once
#   CI_POOL_CPUS          6    processors for each job (the machine's own number, where it has fewer)
#   CI_POOL_MEMORY        12g  memory for each job, for everything in its container
#   CI_POOL_LOOK_SECONDS  3    how often it asks the installation
#   CI_POOL_JOB_MINUTES   60   the longest a job may run before its container is killed
#   CI_POOL_DOCKER_SOCKET /var/run/docker.sock   this machine's Docker socket, where it is elsewhere
#
# Without a Delvona installation (CI_POOL_MODE unset): the pool signs in to
# GitHub itself, as a GitHub App that has Administration (write) and Actions
# (read) on the repositories and nothing else, and looks for waiting jobs
# there. A job names the pool by its label, runs-on: [self-hosted, <label>].
# In place of the four settings above: CI_POOL_REPOS ("<owner>/<repo>=<label>
# <owner>/<other>=<label>", one owner), CI_POOL_APP_ID,
# CI_POOL_INSTALLATION_ID and CI_POOL_APP_KEY (the App's key file, by its
# path). Also CI_POOL_IDLE_SECONDS (120: how long a runner waits for a job
# before it is removed) and CI_POOL_READY_SECONDS (0: how long a slot keeps a
# runner ready after a job, for the next job of the same repository).
#
# WHAT IT HOLDS: the pool's container holds this machine's Docker socket (it
# starts and removes the job containers) and its key file, read-only. The
# socket is as good as root on the machine. A Delvona pool's key opens
# nothing of GitHub's: whoever has it gets the one-job runners the
# installation hands out for this pool and no more. (An App's key, in the
# other mode, makes and deletes runners in the repositories the App is
# installed on.) A job's container holds nothing of the machine's: no
# directory, no socket, no sign-in; it is privileged, because a Docker of its
# own runs in it, and what it keeps from one job to the next is two volumes
# of its slot (delvona-pool-slot<n>-docker: its Docker's images and build
# cache; delvona-pool-slot<n>-work: the checkouts and the package caches).
# job-entry.sh says how.
#
# WHO MAY USE IT: a job runs whatever the pushed branch says, as root in a
# privileged container, which is as good as root on the machine. So this is
# for PRIVATE repositories whose every collaborator may be trusted with the
# machine, and never for a public one.
set -euo pipefail

NAME=delvona-pool
IMAGE=delvona-pool:local
JOBS=label=delvona.pool=job
HERE=$(cd "$(dirname "$0")" && pwd)
# What the image is made from. A word made of these files is kept on the
# image, so that `up` can tell an image older than the files.
SOURCES=(Dockerfile job-entry.sh pool.ts pool-installation.ts decide.ts github.ts)
# Which settings file the last pool here was started with: its path, no more.
LAST=$HOME/.config/delvona-pool/started-with

say() { echo "delvona-pool: $*"; }
die() {
  echo "delvona-pool: $*" >&2
  exit 1
}
exists() { docker inspect "$NAME" >/dev/null 2>&1; }
running() { [ "$(docker inspect "$NAME" --format '{{.State.Running}}' 2>/dev/null)" = true ]; }
label() { docker inspect "$1" --format "{{index .Config.Labels \"$2\"}}" 2>/dev/null || true; }
files_word() { (cd "$HERE" && cat "${SOURCES[@]}") | sha256sum | cut -c1-16; }
image_id() { docker image inspect "$IMAGE" --format '{{.Id}}' 2>/dev/null || true; }

build() {
  local log
  log=$(mktemp)
  say "making the image $IMAGE (the first time it fetches Debian's packages, Docker, Node, Go, Chromium and GitHub's runner program: some minutes)"
  if ! docker build --label "delvona.pool.files=$(files_word)" --tag "$IMAGE" "$HERE" >"$log" 2>&1; then
    tail -n 25 "$log" >&2
    rm -f "$log"
    die "the image $IMAGE could not be made (the lines above are the end of what docker build said)"
  fi
  rm -f "$log"
  say "made $IMAGE"
}

# Stop the pool and remove its container. The pool, told to stop, removes
# the runners that have no job; jobs under way go on in their containers.
stop_pool() {
  docker stop --time 90 "$NAME" >/dev/null
  docker rm "$NAME" >/dev/null
}

case ${1:-} in
  build)
    build
    ;;
  up)
    [ "$(label "$IMAGE" delvona.pool.files)" = "$(files_word)" ] || build
    older=
    if exists; then
      if [ "$(docker inspect "$NAME" --format '{{.Image}}')" = "$(image_id)" ]; then
        running || docker start "$NAME" >/dev/null
        say "the pool $NAME is there and running (to change its settings: $0 down, then $0 up)"
        exit 0
      fi
      older=yes
    fi
    # The settings file: the one named; or the one the pool that is replaced
    # was started with; or the one the last pool here was started with (so
    # that `down`, then `up`, starts the same pool); or the usual place.
    settings=${CI_POOL_SETTINGS:-}
    [ -n "$settings" ] || [ -z "$older" ] || settings=$(label "$NAME" delvona.pool.settings)
    [ -n "$settings" ] || settings=$(cat "$LAST" 2>/dev/null || true)
    [ -n "$settings" ] || settings=$HOME/.config/delvona-pool/settings
    if [ -f "$settings" ]; then
      set -a
      # shellcheck disable=SC1090
      . "$settings"
      set +a
    fi
    if [ "${CI_POOL_MODE:-}" = installation ]; then
      needed=(CI_POOL_ADDRESS CI_POOL_ID CI_POOL_KEY_FILE)
      keyfile=${CI_POOL_KEY_FILE:-}
      mount=/run/delvona-pool/pool-key
      serves="the installation at ${CI_POOL_ADDRESS:-}"
    else
      needed=(CI_POOL_REPOS CI_POOL_APP_ID CI_POOL_INSTALLATION_ID CI_POOL_APP_KEY)
      keyfile=${CI_POOL_APP_KEY:-}
      mount=/run/delvona-pool/app-key.pem
      serves=${CI_POOL_REPOS:-}
    fi
    # Everything is checked before a pool that runs is touched.
    for name in "${needed[@]}"; do
      [ -n "${!name:-}" ] || die "$name is not set (in the environment or in $settings; the head of $0 names the settings)"
    done
    [ -r "$keyfile" ] || die "the key file $keyfile cannot be read"
    socket=${CI_POOL_DOCKER_SOCKET:-/var/run/docker.sock}
    [ -e "$socket" ] || die "there is no Docker socket at $socket (CI_POOL_DOCKER_SOCKET names another place)"
    # A job is given six processors unless the settings say; Docker refuses
    # more than the machine has, so a smaller machine gives what it has.
    if [ -z "${CI_POOL_CPUS:-}" ]; then
      have=$(docker info --format '{{.NCPU}}' 2>/dev/null || echo 0)
      case $have in [1-5]) CI_POOL_CPUS=$have ;; esac
    fi
    pass=()
    for name in CI_POOL_REPOS CI_POOL_APP_ID CI_POOL_INSTALLATION_ID CI_POOL_SLOTS CI_POOL_CPUS \
      CI_POOL_MEMORY CI_POOL_LOOK_SECONDS CI_POOL_IDLE_SECONDS CI_POOL_READY_SECONDS CI_POOL_JOB_MINUTES \
      CI_POOL_MODE CI_POOL_ADDRESS CI_POOL_ID; do
      [ -z "${!name:-}" ] || pass+=(-e "$name=${!name}")
    done
    if [ -f "$settings" ]; then
      pass+=(--label "delvona.pool.settings=$(realpath "$settings")")
      mkdir -p "$(dirname "$LAST")"
      realpath "$settings" >"$LAST"
    fi
    if [ -n "$older" ]; then
      stop_pool
      say "the pool that ran was of an older image: stopped, to start again from the new one"
    fi
    # As the person who starts it, so that it can read the key file, and in
    # the group that owns the Docker socket. It has no home of its own.
    docker run -d --name "$NAME" --hostname "$NAME" --init --restart unless-stopped \
      --cpus 1 --memory 384m --memory-swap 384m \
      --user "$(id -u):$(id -g)" --group-add "$(stat -c %g "$socket")" \
      -e HOME=/tmp -e "CI_POOL_IMAGE=$IMAGE" "${pass[@]}" \
      -v "$socket:/var/run/docker.sock" \
      -v "$(realpath "$keyfile"):$mount:ro" \
      --log-opt max-size=10m --log-opt max-file=3 \
      --entrypoint node "$IMAGE" /opt/delvona-pool/pool.ts >/dev/null
    say "started $NAME for $serves ($0 status, $0 logs)"
    ;;
  status)
    exists || die "there is no pool: $0 up"
    docker inspect "$NAME" --format 'delvona-pool: {{.Name}}: running={{.State.Running}}, started {{.State.StartedAt}}, restart {{.HostConfig.RestartPolicy.Name}}'
    settings=$(label "$NAME" delvona.pool.settings)
    [ -z "$settings" ] || say "its settings were read from $settings"
    [ "$(docker inspect "$NAME" --format '{{.Image}}')" = "$(image_id)" ] ||
      say "it runs an older image than the one made last: $0 up starts it again from the new one"
    if running; then
      docker stats --no-stream --format 'delvona-pool: the pool uses {{.MemUsage}}' "$NAME"
      docker exec "$NAME" cat /tmp/delvona-pool-status.txt 2>/dev/null | sed 's/^/delvona-pool: /' ||
        say "the pool has not looked yet"
    fi
    docker ps -a --filter "$JOBS" --format 'delvona-pool: container {{.Names}}: {{.Status}}, {{.Label "delvona.pool.repo"}}'
    ;;
  logs)
    docker logs --tail "${2:-40}" "$NAME"
    ;;
  down)
    how=${2:-}
    case $how in "" | --wait | --now) ;; *) die "usage: $0 down [--wait | --now]" ;; esac
    if exists; then
      stop_pool
      say "stopped the pool"
    fi
    under_way() { docker ps --filter "$JOBS" --format '{{.Names}} ({{.Label "delvona.pool.repo"}}, {{.Status}})'; }
    if [ -n "$(under_way)" ]; then
      case $how in
        --wait)
          say "waiting for the jobs under way: $(under_way | paste -sd ';')"
          while [ -n "$(under_way)" ]; do sleep 5; done
          ;;
        --now)
          echo "delvona-pool: WARNING: removing the containers of jobs under way; these jobs fail: $(under_way | paste -sd ';'). Their runners stay registered at GitHub until the pool is started again or GitHub drops them" >&2
          docker ps -q --filter "$JOBS" | xargs -r docker rm -f -v >/dev/null
          ;;
        *)
          echo "delvona-pool: WARNING: jobs are still under way and are left to finish: $(under_way | paste -sd ';'). Their containers are removed when the pool is started again, or by: $0 down --wait" >&2
          ;;
      esac
    fi
    docker ps -aq --filter "$JOBS" --filter status=exited | xargs -r docker rm -v >/dev/null
    say "the image and the slots' volumes stay (docker volume ls --filter name=delvona-pool-slot)"
    ;;
  *)
    # The head of this file, as it is written.
    awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"
    exit 2
    ;;
esac
