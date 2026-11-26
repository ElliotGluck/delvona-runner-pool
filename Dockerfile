# The runner pool's image (pool.sh builds it, with this directory as the
# build's directory). One image for two things: the pool itself
# (/opt/delvona-pool/pool.ts) and every job's container
# (/usr/local/bin/delvona-job-entry).
#
# Everything in it comes from a public place: Debian by a dated tag, Docker's
# engine from Docker's own package repository, and Node, Go and GitHub's
# runner program each by its version and the checksum its makers publish.
# For x86-64 and arm64 Linux.
#
# WHAT A JOB'S CONTAINER HAS
#   the user   `runner` (uid 1000, home /home/runner), who runs the job and
#              may `sudo` anything without a password
#   Docker     the engine, the CLI, buildx and compose: a Docker of the
#              job's own, started inside the container (job-entry.sh), with
#              no container and no volume when a job begins
#   languages  Node 22 with npm and pnpm; Python 3 with pip and venv; Go
#   tools      git, make, a C and C++ compiler (build-essential), curl,
#              wget, jq, zip and unzip, xz, rsync, an ssh client
#   a browser  Debian's Chromium (/usr/bin/chromium) and a font
#   the runner GitHub's runner program, in /home/runner/actions-runner
# What a job keeps for the next job of its slot is on the slot's volume,
# /slot: the checkouts, the pnpm store and Go's module and build caches.
#
# To raise a version: change it AND its checksums here, then `./pool.sh build`.

FROM debian:bookworm-20261123-slim

ARG NODE_VERSION=22.23.5
ARG NODE_SHA256_AMD64=cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8
ARG NODE_SHA256_ARM64=2babb9eb5264860d540849f4b064a6fbdebcdc323657d9d382ce23d313fd5e09
ARG PNPM_VERSION=11.7.0
ARG GO_VERSION=1.27.4
ARG GO_SHA256_AMD64=7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840
ARG GO_SHA256_ARM64=3392582988a273a87ab5043ee1b2c9c17a2c3c00580bf9326c47a2e0aaaeac92
# A one-job runner cannot renew itself: when GitHub stops taking this
# version, raise it and its checksums (GitHub publishes them with a release).
ARG RUNNER_VERSION=2.338.2
ARG RUNNER_SHA256_AMD64=baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40
ARG RUNNER_SHA256_ARM64=670adb2f268fe21dcbb58b3db0e0aa9d5b3bddfe2c651481336e561ff86de945
# The key Docker signs its packages with, by its fingerprint.
ARG DOCKER_KEY=9DC858229FC7DD38854AE2D88D81803C0EBFCD88

ENV LANG=C.UTF-8 DEBIAN_FRONTEND=noninteractive
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]

# Debian's own packages: what a job's steps commonly call, and Chromium
# with a font to draw text with.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates curl wget gnupg git make build-essential \
        python3 python3-pip python3-venv \
        jq zip unzip xz-utils rsync openssh-client sudo procps iptables \
        chromium fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

# Docker, from Docker's own package repository for Debian.
RUN install -d -m 0755 /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
    && gpg --show-keys --with-colons /etc/apt/keyrings/docker.asc | grep -q "^fpr:.*:${DOCKER_KEY}:" \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" \
        >/etc/apt/sources.list.d/docker.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
        docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin \
    && rm -rf /var/lib/apt/lists/*

# Node (from nodejs.org) and Go (from go.dev), each checked against its
# published checksum; pnpm from the npm registry, by its version.
RUN case "$(dpkg --print-architecture)" in \
        amd64) node=x64; node_sum=${NODE_SHA256_AMD64}; go=amd64; go_sum=${GO_SHA256_AMD64} ;; \
        arm64) node=arm64; node_sum=${NODE_SHA256_ARM64}; go=arm64; go_sum=${GO_SHA256_ARM64} ;; \
        *) echo "this image is for x86-64 and arm64 machines" >&2; exit 1 ;; \
    esac; \
    file=node-v${NODE_VERSION}-linux-$node.tar.xz; \
    curl -fsSL -o /tmp/$file https://nodejs.org/dist/v${NODE_VERSION}/$file; \
    echo "$node_sum  /tmp/$file" | sha256sum -c -; \
    tar -xJf /tmp/$file -C /usr/local --strip-components=1 --no-same-owner \
        --exclude='*.md' --exclude=LICENSE; \
    rm /tmp/$file; \
    npm install -g pnpm@${PNPM_VERSION}; \
    npm cache clean --force; \
    file=go${GO_VERSION}.linux-$go.tar.gz; \
    curl -fsSL -o /tmp/$file https://go.dev/dl/$file; \
    echo "$go_sum  /tmp/$file" | sha256sum -c -; \
    tar -xzf /tmp/$file -C /usr/local --no-same-owner; \
    rm /tmp/$file; \
    ln -s /usr/local/go/bin/go /usr/local/go/bin/gofmt /usr/local/bin/
# Go keeps what it fetched and what it built on the slot's volume, as pnpm
# does below: there for the next job of the slot.
ENV GOMODCACHE=/slot/go/mod GOCACHE=/slot/go/build

# The user a job runs as. A job can be root whenever it likes (sudo, and
# the Docker of its own), which the README says to whoever starts a pool.
RUN useradd --create-home --uid 1000 --shell /bin/bash --groups docker runner \
    && echo "runner ALL=(ALL) NOPASSWD:ALL" >/etc/sudoers.d/runner \
    && chmod 0440 /etc/sudoers.d/runner

# The runner program, checked against the checksum GitHub publishes with it,
# and the system libraries it asks for. Its work directory is a link into
# the slot's volume.
RUN case "$(dpkg --print-architecture)" in \
        amd64) arch=x64; sum=${RUNNER_SHA256_AMD64} ;; \
        arm64) arch=arm64; sum=${RUNNER_SHA256_ARM64} ;; \
    esac; \
    file=actions-runner-linux-$arch-${RUNNER_VERSION}.tar.gz; \
    curl -fsSL -o /tmp/$file https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/$file; \
    echo "$sum  /tmp/$file" | sha256sum -c -; \
    mkdir -p /home/runner/actions-runner /slot/_work /slot/pnpm-store /slot/go; \
    tar -xzf /tmp/$file -C /home/runner/actions-runner --no-same-owner; \
    rm /tmp/$file; \
    apt-get update; \
    /home/runner/actions-runner/bin/installdependencies.sh; \
    rm -rf /var/lib/apt/lists/*; \
    ln -s /slot/_work /home/runner/actions-runner/_work; \
    chown -R runner:runner /home/runner/actions-runner /slot

# The pnpm store is on the slot's volume, beside the work directory: on the
# same filesystem as a checkout, so an install links files instead of
# copying them, and there for the next job of the slot.
RUN su runner -c "pnpm config set store-dir /slot/pnpm-store"

# A word that changes when anything above this line does (the base, a
# toolchain, the runner program, the browser): a rebuild with nothing
# changed takes this layer from the cache, and the word with it.
# job-entry.sh hands it to a job as DELVONA_RUN_IMAGE, so that a workflow
# that keeps a workspace from one job to the next can set it up again when
# the word is another.
RUN date -u +%Y%m%dT%H%M%SZ >/etc/delvona-pool-image

COPY --chmod=755 job-entry.sh /usr/local/bin/delvona-job-entry
# The runner's hook takes a path and no argument, and the path must end in .sh.
RUN printf '#!/bin/sh\nexec /usr/local/bin/delvona-job-entry job-started\n' >/usr/local/bin/delvona-job-started.sh \
    && chmod 755 /usr/local/bin/delvona-job-started.sh

COPY pool.ts pool-installation.ts decide.ts github.ts /opt/delvona-pool/
