FROM node:22-alpine

WORKDIR /app

COPY package.json ./
COPY packages/core ./packages/core
COPY packages/server-core ./packages/server-core
COPY packages/server-node ./packages/server-node

RUN mkdir -p /data && chown -R node:node /app /data

USER node

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DB_PATH=/data/agy-family.db

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/health || exit 1

CMD ["node", "packages/server-node/src/server.mjs"]
