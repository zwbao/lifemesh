# syntax=docker/dockerfile:1
# LifeMesh DAP aggregator image (docs/05 §1 `dap-deploy`). One image runs either role:
#   dap-aggregator leader … / dap-aggregator helper …
# The workspace TypeScript is bundled by tsdown, so the runtime image needs only Node — plus, for the
# Leader, a Python with OpenDP so the privacy gateway draws noise from OpenDP itself.

FROM node:24-slim AS build
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm --filter @lifemesh/dap-aggregator build

FROM node:24-slim AS runtime
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-pip ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && python3 -m pip install --no-cache-dir --break-system-packages 'opendp==0.17.0'
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /repo/server/dap-aggregator/dist ./dist
COPY --from=build /repo/node_modules ./node_modules
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8788 8789
ENTRYPOINT ["node", "dist/cli.mjs"]
