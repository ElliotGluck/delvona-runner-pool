#!/bin/sh
# What a job's container runs (the pool makes one such container for each
# waiting job and removes it when the job has ended). It is in the pool's
# image as /usr/local/bin/delvona-job-entry.
#
# The container is fresh: the runner program comes from the image, and
# nothing a job wrote outside the two volumes below is there for the next.
# What stays, per SLOT, because fetching it anew would cost every job
# minutes:
#   /var/lib/docker   this slot's Docker store: images and the build cache.
#                     Before a job begins every container, every volume and
#                     every network a job before it left is removed.
#   /slot             the work directory (/slot/_work, which the runner
#                     finds as its own _work: the checkouts, the tools the
#                     setup actions fetch), the pnpm store beside it
#                     (/slot/pnpm-store, named in the image's pnpm settings)
#                     and Go's caches (/slot/go, named in the image's
#                     environment).
#                     And /slot/run: where a workflow that runs a command
#                     for a Delvona session (delvona-run.yml, in the
#                     repository the job is of) keeps that repository's
#                     workspace from one command to the next, as
#                     /slot/run/<owner>/<repo>. The runner is told the place
#                     in its environment (DELVONA_RUN_WARM), and a word that
#                     changes when this image does (DELVONA_RUN_IMAGE), so
#                     that what was set up under another image is set up
#                     again. What a command left there that the job's user
#                     could not delete (/slot/run/.dead) is deleted here, as
#                     root.
# Two slots share nothing, so two jobs never write the same thing.
#
#   delvona-job-entry               the container's command
#   delvona-job-entry take-config   takes the one-job configuration on
#                                   standard input (the pool hands it over
#                                   with `docker exec -i`)
#   delvona-job-entry job-started   what the runner runs before a job's
#                                   first step: it waits until this slot's
#                                   Docker is up and empty
set -u

user=runner
home=/home/runner
slot=/slot
run=/run/delvona

case ${1:-} in
  take-config)
    # Readable by root alone, and removed as soon as it has been read.
    umask 077
    mkdir -p $run
    cat >$run/config.new && mv $run/config.new $run/config
    exit
    ;;
  job-started)
    # Docker starts while the runner connects to GitHub, so that a job does
    # not wait for both in turn. A job that comes first waits here.
    waited=0
    until [ -e $run/docker-ready ]; do
      if [ "$waited" -ge 600 ]; then
        echo "this slot's Docker did not come up in two minutes (docker logs of this job's container says why)"
        exit 1
      fi
      waited=$((waited + 1))
      sleep 0.2
    done
    exit 0
    ;;
esac

echo "job container: started"
mkdir -p $run
chmod 755 $run

# This slot's Docker. The container is privileged so that an engine can run
# in it; nothing of the machine's Docker is here.
#
# First, and before anything is started beside this script: where the
# machine groups processes the newer way (cgroup v2), an engine inside a
# container can give its own containers limits (memory, processors) only
# when this container's processes sit in a group below the top one, and the
# top one hands its controllers down. So every process here is moved into a
# group, then the controllers are handed down. A process that was born in
# between makes the kernel refuse; then it is done again.
hand_controllers_down() {
  [ -f /sys/fs/cgroup/cgroup.controllers ] || return 0
  mkdir -p /sys/fs/cgroup/init
  tries=0
  while [ "$tries" -lt 5 ]; do
    xargs -rn1 </sys/fs/cgroup/cgroup.procs >/sys/fs/cgroup/init/cgroup.procs 2>/dev/null || :
    if sed -e 's/ / +/g' -e 's/^/+/' </sys/fs/cgroup/cgroup.controllers \
      >/sys/fs/cgroup/cgroup.subtree_control 2>/dev/null; then
      return 0
    fi
    tries=$((tries + 1))
  done
  return 1
}
hand_controllers_down ||
  echo "job container: this container's processes could not be grouped: its Docker will not be able to limit its own containers"

start_docker() {
  # `container=docker` tells the engine it runs inside a container, so it
  # does not reach for the machine's AppArmor, which is not its to load.
  container=docker dockerd >/var/log/dockerd.log 2>&1 &
  waited=0
  until docker info >/dev/null 2>&1; do
    [ "$waited" -lt 60 ] || return 1
    waited=$((waited + 1))
    sleep 1
  done
}

# In the background, so that the runner connects to GitHub meanwhile: the
# engine is started, then emptied of what a job before left. Images and the
# build cache stay.
(
  if start_docker; then
    docker ps -aq | xargs -r docker rm -f -v >/dev/null 2>&1
    docker volume prune --all --force >/dev/null 2>&1
    docker network prune --force >/dev/null 2>&1
    touch $run/docker-ready
    echo "job container: this slot's Docker is up, with no container and no volume, and $(docker images -q | sort -u | wc -l) image(s) kept"
  else
    echo "job container: this slot's Docker did NOT come up: $(tail -n 1 /var/log/dockerd.log 2>/dev/null)"
  fi
) &

# A new volume comes up owned by root.
mkdir -p $slot/_work $slot/pnpm-store $slot/go $slot/run
rm -rf $slot/run/.dead
chown $user:$user $slot $slot/_work $slot/pnpm-store $slot/go $slot/run

# The pool hands the one-job configuration over within a second or two.
waited=0
until [ -s $run/config ]; do
  if [ "$waited" -ge 600 ]; then
    echo "job container: no configuration came in a minute"
    exit 1
  fi
  waited=$((waited + 1))
  sleep 0.1
done
config=$(cat $run/config)
rm -f $run/config

# The runner, as the job's user and with the umask 022 a person's shell has
# (`su` alone would give 002, and files a job makes would be writable by
# its group). It reads the configuration from its environment, so it is in
# no argument list; the runner takes it out of the environment it gives a
# job.
ACTIONS_RUNNER_INPUT_JITCONFIG=$config \
  ACTIONS_RUNNER_HOOK_JOB_STARTED=/usr/local/bin/delvona-job-started.sh \
  DELVONA_RUN_WARM=$slot/run \
  DELVONA_RUN_IMAGE="$(cat /etc/delvona-pool-image 2>/dev/null)" \
  su $user -c "umask 022 && cd $home/actions-runner && exec ./run.sh" &
runner=$!
unset config
# When the container is stopped the runner is told, and waited for.
stopped=0
trap 'stopped=1; kill -TERM $runner 2>/dev/null' TERM INT
wait $runner
code=$?
if [ $stopped = 1 ]; then
  wait $runner
  code=$?
fi
echo "job container: the runner ended with code $code"
exit $code
