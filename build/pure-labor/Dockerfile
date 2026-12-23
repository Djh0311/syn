ARG BASE_IMAGE=node:22-bookworm-slim
FROM ${BASE_IMAGE}

COPY bin/ /usr/local/bin/
COPY acp/ /opt/codex-acp/
COPY git-runtime/ /opt/syn-git/

RUN ["sh", "-ec", "node --version; git --version; git hash-object /dev/null; rg --version; printf fixture | rg -q fixture; codex --version; test -x /usr/local/bin/codex-acp; node --check /opt/codex-acp/node_modules/@agentclientprotocol/codex-acp/dist/index.js; mkdir -p /workspace; chmod 1777 /workspace"]

WORKDIR /workspace
USER node
