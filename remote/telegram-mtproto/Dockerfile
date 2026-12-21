FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server.mjs ./
RUN mkdir -p /data && chown node:node /data
USER node
ENV SESSION_DIRECTORY=/data PORT=8080
EXPOSE 8080
CMD ["node", "server.mjs"]
