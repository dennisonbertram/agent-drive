# Agent Drive sandbox image. Build from the repository root, for Fly's architecture:
#
#   docker build --platform linux/amd64 -f infra/sandbox-image/Dockerfile -t TAG .
#
# agent-drive and its mount helper come from this checkout, so they always match the daemon.

FROM rust:1.87.0-bookworm AS mount-helper
RUN apt-get update && apt-get install -y --no-install-recommends musl-tools \
  && rm -rf /var/lib/apt/lists/* \
  && rustup target add x86_64-unknown-linux-musl
WORKDIR /src
COPY scripts/build-linux-mount.sh scripts/
COPY native/mount native/mount
RUN CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=musl-gcc \
  bash scripts/build-linux-mount.sh x86_64-unknown-linux-musl

FROM node:24-trixie-slim AS cli
WORKDIR /src
RUN npm install -g pnpm@11.24.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/agent-drive packages/agent-drive
COPY skills/agent-drive skills/agent-drive
COPY --from=mount-helper /src/packages/agent-drive/native packages/agent-drive/native
# --ignore-scripts: the root `prepare` script needs the web app, which is not copied.
RUN pnpm install --frozen-lockfile --ignore-scripts --filter agent-drive --filter @dennisonbertram/agent-drive \
  && pnpm --filter @dennisonbertram/agent-drive build \
  && mkdir /out && npm pack ./packages/agent-drive --pack-destination /out

# Debian 13.
FROM node:24-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl fuse3 gh git jq less openssh-client python3 ripgrep tini tmux util-linux \
  && rm -rf /var/lib/apt/lists/* \
  && echo user_allow_other >> /etc/fuse.conf
COPY --from=cli /out /tmp/cli
RUN npm install -g /tmp/cli/*.tgz \
    @anthropic-ai/claude-code@2.1.358 @openai/codex@0.180.0 opencode-ai@1.19.6 \
  && npm cache clean --force \
  && rm -rf /tmp/cli \
  && test -x /usr/local/bin/agent-drive
# The base image's `node` user already has ID 1000.
RUN userdel --remove node \
  && groupadd --gid 1000 agent \
  && useradd --uid 1000 --gid 1000 --create-home --shell /bin/bash agent \
  && install -d -o agent -g agent -m 0755 /workspace \
  && install -d -o root -g root -m 0700 /drive /run/agent-drive
COPY infra/sandbox-image/motd.sh /etc/profile.d/agent-drive.sh
COPY infra/sandbox-image/daemon/ad-sandboxd.mjs infra/sandbox-image/daemon/pty.py /opt/ad-sandboxd/
WORKDIR /
EXPOSE 8080
# The daemon starts as root and runs every shell and command as `agent`. tini reaps the
# processes that tmux and background jobs leave behind.
ENTRYPOINT ["/usr/bin/tini", "-s", "--", "/usr/local/bin/node", "/opt/ad-sandboxd/ad-sandboxd.mjs"]
