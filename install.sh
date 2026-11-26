#!/usr/bin/env bash
# Get the runner pool onto this machine and start it. Safe to run again:
# a second run fetches what is new, makes the image again only if the files
# changed, and leaves a pool that is up to date as it is.
#
#   CI_POOL_SETTINGS=<the pool's settings file> ./install.sh
#
# What it does:
#   1. It needs Docker (running, and yours to use) and git, and says so if
#      one is missing.
#   2. It puts this repository at ~/.local/share/delvona-runner-pool: a clone
#      the first time, an update after that.
#   3. It starts the pool with `pool.sh up`, which makes the image if there
#      is none or the files are newer than it, and starts the pool again
#      where it ran an older image.
#
# Settings, all from the environment:
#   CI_POOL_SETTINGS          the pool's settings file (pool.sh's head names what is in it). A
#                             pool that is started again keeps the file it was started with.
#   DELVONA_POOL_REPOSITORY   where this repository is fetched from the first time, an https
#                             address; by default where the copy this script is in came from
#   DELVONA_POOL_DIR          where it is put, in place of ~/.local/share/delvona-runner-pool
#
# It never asks for a key and never prints one: the settings file names the
# key's file, and only the pool's container reads that.
set -euo pipefail

say() { echo "delvona-runner-pool: $*"; }
die() {
  echo "delvona-runner-pool: $*" >&2
  exit 1
}

# In a function, so that the shell has read all of this file before an
# update replaces it.
main() {
  command -v docker >/dev/null 2>&1 ||
    die "this machine has no Docker, which the pool needs (https://docs.docker.com/engine/install/)"
  command -v git >/dev/null 2>&1 ||
    die "this machine has no git, which fetches the pool's program"
  docker info >/dev/null 2>&1 ||
    die "Docker is here but does not answer you: start it, or add yourself to its group (docker info says why)"
  if [ -n "${CI_POOL_SETTINGS:-}" ] && [ ! -r "$CI_POOL_SETTINGS" ]; then
    die "the settings file $CI_POOL_SETTINGS cannot be read"
  fi

  local dir=${DELVONA_POOL_DIR:-$HOME/.local/share/delvona-runner-pool}
  local repository=${DELVONA_POOL_REPOSITORY:-}
  local here=
  [ ! -f "${BASH_SOURCE[0]:-}" ] || here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

  if [ -d "$dir/.git" ]; then
    # It is here: look for a newer version, once.
    if [ -z "${DELVONA_POOL_FETCHED:-}" ]; then
      local before
      before=$(git -C "$dir" rev-parse HEAD 2>/dev/null || true)
      if GIT_TERMINAL_PROMPT=0 git -C "$dir" pull --quiet --ff-only >/dev/null 2>&1; then
        if [ "$(git -C "$dir" rev-parse HEAD 2>/dev/null || true)" != "$before" ]; then
          say "fetched a newer version of the pool's program to $dir"
          # The newer install.sh goes on from here.
          DELVONA_POOL_FETCHED=1 exec bash "$dir/install.sh"
        fi
        say "the pool's program is at $dir, and there is no newer version"
      else
        say "could not look for a newer version (no network, or the files in $dir were changed by hand): going on with what is there"
      fi
    fi
  elif [ -e "$dir" ] && [ -n "$(ls -A "$dir" 2>/dev/null)" ]; then
    die "$dir is there and is not a clone of the pool's repository: move it away, or name another place in DELVONA_POOL_DIR"
  else
    if [ -z "$repository" ] && [ -n "$here" ]; then
      repository=$(git -C "$here" config --get remote.origin.url 2>/dev/null || true)
    fi
    [ -n "$repository" ] ||
      die "say where the pool's repository is: DELVONA_POOL_REPOSITORY=<its https address> $0"
    mkdir -p "$(dirname "$dir")"
    # A public repository asks for no sign-in: where git would ask for one,
    # the address is wrong, and this says so in place of waiting.
    GIT_TERMINAL_PROMPT=0 git clone --quiet --depth 1 "$repository" "$dir" ||
      die "the pool's repository could not be fetched from $repository"
    say "fetched the pool's program to $dir"
  fi

  [ -x "$dir/pool.sh" ] || die "there is no pool.sh in $dir: it is not the pool's repository"
  exec "$dir/pool.sh" up
}

main "$@"
