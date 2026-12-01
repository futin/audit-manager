# Dev image shared by both Node processes (Nest API and Vite). It carries only the dependency install: the source arrives at run time through a bind mount
# so --watch stays useful, and there is nothing to rebuild for a code change.
#
# node_modules lives in the image rather than in the bind mount because the host's copy is built for macOS — mounting it over /app would hand the container
# the wrong binaries for esbuild and friends. Compose masks /app/node_modules with a named volume, which Docker seeds from this layer.
# node:24 because pnpm declares an `engines.node` floor of 22.13 and genuinely means it: on 20 it dies during its own module init, before it reads the lockfile.
FROM node:24-slim

WORKDIR /app

# procps, for `ps`. The Nest CLI's watch mode restarts the app by walking the process tree with `ps -A -o pid,ppid` and killing what it finds — and the helper
# swallows a missing `ps`, returning an empty child list rather than failing. Without it a restart kills only the CLI's direct child; the real server survives
# as an orphan holding :4323, every rebuild after that dies with EADDRINUSE, and the container goes on serving the stale build in silence. The dev script also
# passes --no-shell, which is what actually fixes that; this is the second layer, so the failure cannot come back silently.
#
# git, so the skill's own scripts (census walks `git ls-files`) work when run by hand inside the container, and so the board's API can read this
# checkout's release tags (`GET /api/releases`). `safe.directory '*'` because the mounts are owned by the host uid and the container runs as root, and git
# refuses a repository owned by someone else ("dubious ownership"). Every repo this container can see
# is a read of the developer's own checkout, so trusting all of them widens nothing.
# Installed before the dependency layers so a package.json edit does not redo it.
RUN apt-get update \
  && apt-get install -y --no-install-recommends procps git \
  && rm -rf /var/lib/apt/lists/* \
  && git config --system --add safe.directory '*'

# pnpm, via corepack, so the version the image installs with is the one package.json's `packageManager` field names rather than whatever npm ships. The prompt
# has to be disabled explicitly: corepack asks for confirmation before fetching a version it has not seen, and a build has no one to answer it.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

# Copied on their own so editing source does not invalidate the install layer. pnpm-workspace.yaml belongs here too: it holds the allowBuilds list, and without
# it esbuild installs with its postinstall skipped — which shows up much later as Vite failing to start rather than as an install error.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
