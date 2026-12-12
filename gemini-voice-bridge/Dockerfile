FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm install --omit=dev
COPY server.js mcp-client.js voice-tools.js call-script.js call-script.test.js pcm-playout.js pcm-playout.test.js cobranca-context.md ./
RUN node --check server.js && node --check mcp-client.js && node --check voice-tools.js && node --check call-script.js && node --test pcm-playout.test.js call-script.test.js
ENV NODE_ENV=production
EXPOSE 8080
CMD ["npm","start"]
