ARG BASE_DIGEST

FROM joeblackwaslike/debian@${BASE_DIGEST} AS apt-base
ARG DEBIAN_SNAPSHOT
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
RUN : "${DEBIAN_SNAPSHOT:?DEBIAN_SNAPSHOT is required}" \
 && rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* \
 && echo "deb http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}/ trixie main" > /etc/apt/sources.list \
 && printf 'Acquire::Check-Valid-Until "false";\nAcquire::Retries "5";\n' > /etc/apt/apt.conf.d/99snapshot

FROM apt-base AS git-build
ARG GIT_VERSION
ARG GIT_SHA256
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential ca-certificates curl xz-utils libcurl4-openssl-dev zlib1g-dev
RUN : "${GIT_VERSION:?GIT_VERSION is required}" "${GIT_SHA256:?GIT_SHA256 is required}" \
 && curl -fsSL --retry 5 --retry-all-errors --connect-timeout 30 --max-time 600 -o /tmp/git.tar.xz "https://mirrors.edge.kernel.org/pub/software/scm/git/git-${GIT_VERSION}.tar.xz" \
 && echo "${GIT_SHA256}  /tmp/git.tar.xz" | sha256sum -c - \
 && tar -xJf /tmp/git.tar.xz -C /tmp \
 && make -C "/tmp/git-${GIT_VERSION}" -j"$(nproc)" prefix=/usr/local \
      NO_TCLTK=1 NO_GETTEXT=1 NO_PERL=1 NO_PYTHON=1 NO_RUST=1 NO_EXPAT=1 INSTALL_SYMLINKS=1 \
      DESTDIR=/out all strip install

FROM apt-base AS fetch
ARG NODE_VERSION
ARG NODE_SHA256
ARG UV_VERSION
ARG UV_SHA256
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl xz-utils
RUN : "${NODE_VERSION:?NODE_VERSION is required}" "${NODE_SHA256:?NODE_SHA256 is required}" "${UV_VERSION:?UV_VERSION is required}" "${UV_SHA256:?UV_SHA256 is required}" \
 && mkdir -p /out/node /out/uv \
 && curl -fsSL --retry 5 --retry-all-errors --connect-timeout 30 --max-time 600 -o /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
 && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
 && tar -xJf /tmp/node.tar.xz -C /out/node --no-same-owner --strip-components=1 --exclude='*/include' --exclude='*/share' \
 && rm -f /out/node/CHANGELOG.md /out/node/LICENSE /out/node/README.md \
 && curl -fsSL --retry 5 --retry-all-errors --connect-timeout 30 --max-time 600 -o /tmp/uv.tar.gz "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-unknown-linux-gnu.tar.gz" \
 && echo "${UV_SHA256}  /tmp/uv.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/uv.tar.gz -C /out/uv --no-same-owner --strip-components=1

FROM apt-base AS runner
ARG RIPGREP_VERSION
ARG COREUTILS_VERSION
ARG PNPM_VERSION
ARG PROCPS_VERSION
ARG UTIL_LINUX_VERSION
ARG PYTHON_3_11
ARG PYTHON_3_12
ARG PYTHON_3_13
RUN ! getent passwd 1000 && ! getent group 1000 \
 && echo 'vercel-sandbox:x:1000:1000::/home/vercel-sandbox:/bin/bash' >> /etc/passwd \
 && echo 'vercel-sandbox:x:1000:' >> /etc/group \
 && install -d -m 0700 -o vercel-sandbox -g vercel-sandbox /home/vercel-sandbox
RUN : "${RIPGREP_VERSION:?RIPGREP_VERSION is required}" "${COREUTILS_VERSION:?COREUTILS_VERSION is required}" "${PROCPS_VERSION:?PROCPS_VERSION is required}" "${UTIL_LINUX_VERSION:?UTIL_LINUX_VERSION is required}" \
 && apt-get update \
 && apt-get install -y --no-install-recommends "ripgrep=${RIPGREP_VERSION}" "coreutils=${COREUTILS_VERSION}" "procps=${PROCPS_VERSION}" "util-linux=${UTIL_LINUX_VERSION}" ca-certificates libcurl4t64 libatomic1 \
 && rm -f /usr/bin/su /usr/sbin/runuser /usr/bin/nsenter /usr/bin/unshare /usr/bin/setpriv /usr/sbin/agetty /usr/sbin/sulogin /usr/sbin/sysctl \
 && rm -rf /etc/pam.d \
 && find / -xdev -perm /6000 -type f -exec chmod a-s {} + \
 && rm -rf /var/lib/apt/lists/*
COPY --from=git-build --chown=root:root /out/usr/local/ /usr/local/
COPY --from=fetch --chown=root:root /out/node/ /usr/local/
COPY --from=fetch --chown=root:root /out/uv/uv /out/uv/uvx /usr/local/bin/
COPY --chown=root:root docker/runner/npm/pnpm/ /opt/ai-review-bot/pnpm/
RUN : "${PYTHON_3_11:?PYTHON_3_11 is required}" "${PYTHON_3_12:?PYTHON_3_12 is required}" "${PYTHON_3_13:?PYTHON_3_13 is required}" "${PNPM_VERSION:?PNPM_VERSION is required}" \
 && grep -qF "\"pnpm\": \"${PNPM_VERSION}\"" /opt/ai-review-bot/pnpm/package.json \
 && UV_PYTHON_INSTALL_DIR=/opt/ai-review-bot/python uv python install --no-bin "${PYTHON_3_11}" "${PYTHON_3_12}" "${PYTHON_3_13}" \
 && npm ci --prefix /opt/ai-review-bot/pnpm --no-audit --no-fund --registry=https://registry.npmjs.org/ \
 && ln -s /opt/ai-review-bot/pnpm/node_modules/.bin/pnpm /usr/local/bin/pnpm \
 && rm -rf /root/.npm /root/.cache \
 && chown -R root:root /opt/ai-review-bot \
 && find /tmp -mindepth 1 -delete \
 && chmod -R go-w,a+rX /opt/ai-review-bot
ARG SERENA_VERSION
ARG PYRIGHT_VERSION
ARG TYPESCRIPT_VERSION
ARG TYPESCRIPT_LANGUAGE_SERVER_VERSION
COPY --chown=root:root docker/runner/npm/pyright/ /opt/ai-review-bot/pyright/
RUN --mount=type=bind,source=docker/runner/serena-config.yml,target=/tmp/serena-config.yml \
    --mount=type=bind,source=docker/runner/serena-requirements.txt,target=/tmp/serena-requirements.txt \
    --mount=type=bind,source=docker/runner/serena-build-requirements.txt,target=/tmp/serena-build-requirements.txt \
    : "${SERENA_VERSION:?SERENA_VERSION is required}" "${PYRIGHT_VERSION:?PYRIGHT_VERSION is required}" "${TYPESCRIPT_VERSION:?TYPESCRIPT_VERSION is required}" "${TYPESCRIPT_LANGUAGE_SERVER_VERSION:?TYPESCRIPT_LANGUAGE_SERVER_VERSION is required}" "${PYTHON_3_12:?PYTHON_3_12 is required}" \
 && export UV_PYTHON_INSTALL_DIR=/opt/ai-review-bot/python UV_PYTHON_DOWNLOADS=never SERENA_HOME=/opt/ai-review-bot/serena-home \
 && sed -e "s/@TYPESCRIPT_VERSION@/${TYPESCRIPT_VERSION}/" -e "s/@TYPESCRIPT_LANGUAGE_SERVER_VERSION@/${TYPESCRIPT_LANGUAGE_SERVER_VERSION}/" /tmp/serena-config.yml > /tmp/serena-config.rendered \
 && uv venv --no-cache --python "${PYTHON_3_12}" /opt/ai-review-bot/serena \
 && grep -F "serena-agent==${SERENA_VERSION} " /tmp/serena-requirements.txt | grep -q "^serena-agent==" \
 && uv pip install --no-cache --python /opt/ai-review-bot/serena/bin/python --require-hashes --no-deps --only-binary :all: -r /tmp/serena-build-requirements.txt \
 && uv pip install --no-cache --compile-bytecode --python /opt/ai-review-bot/serena/bin/python --require-hashes --no-deps --only-binary :all: --no-binary proxy-tools --no-build-isolation-package proxy-tools -r /tmp/serena-requirements.txt \
 && uv pip uninstall --python /opt/ai-review-bot/serena/bin/python setuptools \
 && uv pip check --python /opt/ai-review-bot/serena/bin/python \
 && grep -qF "\"pyright\": \"${PYRIGHT_VERSION}\"" /opt/ai-review-bot/pyright/package.json \
 && npm ci --prefix /opt/ai-review-bot/pyright --no-audit --no-fund --ignore-scripts --registry=https://registry.npmjs.org/ \
 && mkdir -p "${SERENA_HOME}" \
 && cp /tmp/serena-config.rendered "${SERENA_HOME}/serena_config.yml" \
 && /opt/ai-review-bot/serena/bin/serena download-ls-dependencies typescript \
 && cp /tmp/serena-config.rendered "${SERENA_HOME}/serena_config.yml" \
 && rm -rf /root/.npm /root/.cache /tmp/serena-config.rendered \
 && find /tmp -mindepth 1 -maxdepth 1 ! -name serena-config.yml ! -name serena-requirements.txt ! -name serena-build-requirements.txt -exec rm -rf {} + \
 && chown -R root:root /opt/ai-review-bot/serena /opt/ai-review-bot/pyright /opt/ai-review-bot/serena-home \
 && chmod -R go-w,a+rX /opt/ai-review-bot/serena /opt/ai-review-bot/pyright /opt/ai-review-bot/serena-home
COPY --chown=root:root --chmod=0755 docker/runner/capdrop.py /usr/local/bin/capdrop
ENV SERENA_USAGE_REPORTING=false
USER vercel-sandbox
ENTRYPOINT []
CMD []

FROM runner AS test
ENV pnpm_config_pm_on_fail=ignore
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /repo /opt/hostile-fixtures/node-mirror/v17.9.1 \
 && chown -R vercel-sandbox /repo /opt/hostile-fixtures
USER vercel-sandbox
WORKDIR /repo
COPY --chown=vercel-sandbox . .
RUN pnpm install --frozen-lockfile
RUN curl -fsSL --output-dir /opt/hostile-fixtures/node-mirror/v17.9.1 -O https://nodejs.org/download/release/v17.9.1/SHASUMS256.txt -O https://nodejs.org/download/release/v17.9.1/SHASUMS256.txt.sig \
 && mkdir /tmp/seed \
 && cp docker/runner/hostile-seed/package.json /tmp/seed/ \
 && pnpm install --dir /tmp/seed --lockfile-only --ignore-scripts --ignore-pnpmfile --pm-on-fail=ignore --store-dir /tmp/seed-store \
 && cp /tmp/seed/pnpm-lock.yaml /opt/hostile-fixtures/runtime-seed.lock.yaml \
 && rm -rf /tmp/seed /tmp/seed-store
ENV HOSTILE_FIXTURE_DIR=/opt/hostile-fixtures

FROM runner AS shipping
