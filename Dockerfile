FROM node:26.15.1-bookworm-slim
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
