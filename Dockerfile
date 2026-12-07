# Paper percobaan grok — image untuk Render (atau PaaS Docker mana pun)
FROM node:22-alpine
WORKDIR /app
COPY paper-trading-bot-template/package.json paper-trading-bot-template/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY paper-trading-bot-template/ ./
COPY oracle/state-sync.mjs ./state-sync.mjs
RUN npm run build && npm prune --omit=dev
ENV NODE_ENV=production
ENV PAPER_STATE_PATH=/data/state.json
ENV DECISION_LOG_DIR=/data/decisions
EXPOSE 8080
CMD ["sh","-c","mkdir -p /data/decisions && node state-sync.mjs pull && (node state-sync.mjs push &) && exec npx next start -p ${PORT:-8080}"]
