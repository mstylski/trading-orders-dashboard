FROM node:24.21.0-alpine3.24@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1 AS base
WORKDIR /app
RUN apk upgrade --no-cache

FROM base AS build
RUN apk add --no-cache build-base ca-certificates python3
COPY package.json package-lock.json ./
RUN npm install --global npm@11.17.0 --no-audit --no-fund && npm ci --no-audit --no-fund && npm cache clean --force
COPY angular.json tsconfig*.json ./
COPY src ./src
COPY public ./public
COPY api/contracts ./api/contracts
RUN API_ORIGIN=http://api:3000 npm run build

FROM base AS runtime
ENV NODE_ENV=production PORT=4000
COPY --from=build --chown=node:node /app/dist/trading-orders-dashboard ./dist/trading-orders-dashboard
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
USER node
EXPOSE 4000
CMD ["node", "dist/trading-orders-dashboard/server/server.mjs"]
