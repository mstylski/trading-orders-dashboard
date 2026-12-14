FROM node:26.15.0-alpine3.24@sha256:5ad993aa6dbdfde1ee44f2e9d3cfba127e9985815965d4269b7ade77b54a8392 AS base
WORKDIR /app
RUN apk upgrade --no-cache && apk add --no-cache ca-certificates openssl zlib

FROM base AS dependencies
RUN apk add --no-cache build-base python3
COPY package.json package-lock.json ./
RUN npm install --global npm@11.17.0 --no-audit --no-fund && npm ci --no-audit --no-fund && npm cache clean --force

FROM dependencies AS build
COPY api ./api
COPY prisma.config.ts ./
# Prisma config requires a syntactically valid URL for generate, no connection.
RUN DATABASE_URL=postgresql://build@localhost/build npm run build:api

FROM base AS migrate
# Copy an allowlist into a new image: no destructive seed in any image layer.
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/api/prisma/generated ./api/prisma/generated
COPY --from=build --chown=node:node /app/api/prisma/migrations ./api/prisma/migrations
COPY --from=build --chown=node:node /app/api/prisma/schema.prisma /app/api/prisma/initialize.ts /app/api/prisma/client.ts /app/api/prisma/demo-users.ts /app/api/prisma/fixtures.ts ./api/prisma/
COPY --from=build --chown=node:node /app/api/data ./api/data
COPY --chown=node:node docker/prisma.production.config.ts ./prisma.config.ts
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
USER node
CMD ["node", "node_modules/prisma/build/index.js", "migrate", "deploy", "--config", "prisma.config.ts"]

FROM build AS production-dependencies
RUN npm prune --omit=dev && node -e "require('argon2'); require('@prisma/adapter-pg')"

FROM base AS runtime
ENV NODE_ENV=production API_PORT=3000
COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist/api ./dist/api
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
RUN node -e "const a=require('argon2'); require('./dist/api/prisma/generated/client.js'); a.hash('image-build-check').then(h=>a.verify(h,'image-build-check')).then(ok=>{if(!ok)process.exit(1)}).catch(()=>process.exit(1))"
USER node
EXPOSE 3000
CMD ["node", "dist/api/main.js"]
