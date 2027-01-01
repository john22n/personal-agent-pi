FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
WORKDIR /app
RUN mkdir /data && chown node:node /data /app
USER node
COPY package.json package-lock.json .node-version ./
RUN test "$(node -p process.versions.node)" = "$(cat .node-version)" \
    && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm cache clean --force
COPY src/*.ts ./src/
COPY runtime-skills/ ./runtime-skills/
COPY public/ ./public/
CMD ["node", "src/runner.ts"]
