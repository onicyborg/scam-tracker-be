FROM node:24.24.0-trixie-slim AS build
WORKDIR /app
ENV COREPACK_HOME=/app/.corepack
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build && pnpm prune --prod

FROM node:24.24.0-trixie-slim
WORKDIR /app
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/* \
  /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node drizzle ./drizzle
COPY --chown=node:node assets ./assets
COPY --chown=node:node drizzle-vault ./drizzle-vault
USER node
# API by default; the worker runs the same image with: node dist/src/worker/main.js
CMD ["node", "dist/src/main.js"]
