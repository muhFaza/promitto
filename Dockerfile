### ---- frontend-builder ----
FROM node:20-alpine AS frontend-builder
WORKDIR /app/frontend
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

### ---- backend-builder ----
FROM node:20-alpine AS backend-builder
RUN apk add --no-cache python3 make g++ sqlite
WORKDIR /app/backend
COPY backend/package*.json ./
RUN npm ci
COPY backend/ ./
# test:signal-tx runs here as well as in CI so an image built by hand is covered
# too: it fails the build if the Baileys being shipped creates an
# AsyncLocalStorage per socket (a heap leak on Node 20) or lets one session's
# Signal keys reach another's store. It needs tsx, so it goes before the prune,
# which only removes dev packages.
RUN npm run build && npm run test:signal-tx && npm prune --production

### ---- runtime ----
FROM node:20-alpine AS runtime
RUN apk add --no-cache sqlite tzdata

WORKDIR /app
RUN mkdir -p /app/backend/data && chown -R node:node /app

COPY --chown=node:node --from=backend-builder /app/backend/dist /app/backend/dist
COPY --chown=node:node --from=backend-builder /app/backend/drizzle /app/backend/drizzle
COPY --chown=node:node --from=backend-builder /app/backend/node_modules /app/backend/node_modules
COPY --chown=node:node --from=backend-builder /app/backend/package.json /app/backend/package.json
COPY --chown=node:node --from=frontend-builder /app/frontend/dist /app/frontend/dist

COPY deploy/entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh

USER node
WORKDIR /app/backend
ENV NODE_ENV=production

# Injected by CI so a running instance can report exactly which commit it is.
# Declared last on purpose: it changes on every push, and anything below a
# build arg is rebuilt when that arg changes.
ARG GIT_SHA=""
ENV GIT_SHA=$GIT_SHA

EXPOSE 3000
ENTRYPOINT ["/app/entrypoint.sh"]
