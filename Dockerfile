# Arbitron engine + signer in one container (Railway or any Docker host).
# The launcher runs as root only to start the two processes as separate unprivileged users:
#   signer  - holds the key (handed over on stdin, never in its environment)
#   engine  - talks to RPCs; cannot read the signer's or the launcher's memory/environment
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npx tsc -p tsconfig.build.json && npm prune --omit=dev --ignore-scripts

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
RUN groupadd --system arbitron \
 && useradd --system --gid arbitron --no-create-home --shell /usr/sbin/nologin signer \
 && useradd --system --gid arbitron --no-create-home --shell /usr/sbin/nologin engine
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# Do NOT add ARG lines for secrets: Railway only passes variables into a Docker build when they are
# declared with ARG, and the key must never be baked into an image layer.
CMD ["node", "dist/launch.js"]
