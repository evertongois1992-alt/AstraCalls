FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm install --omit=dev
COPY openai-config.js openai-live.js server.js mcp-client.js voice-tools.js call-script.js rules.js capacity.js eligibility.js test-scenarios.js test-mode.js pcm-playout.js conversation-control.js voice-style.js agente-prompt.md cobranca-context.md *.test.js ./
RUN node --check openai-config.js && node --check openai-live.js && node --test openai-live.test.js && node --check server.js && node --check mcp-client.js && node --check voice-tools.js && node --check call-script.js && node --check rules.js && node --check capacity.js && node --check eligibility.js && node --check test-scenarios.js && node --check test-mode.js && node --check conversation-control.js && node --check voice-style.js && node --test --test-reporter=spec pcm-playout.test.js call-script.test.js voice-style.test.js conversa-15-12.test.js silencio-15-12.test.js silencio-continuo-15-12.test.js rules.test.js capacity.test.js eligibility.test.js conversation-control.test.js && node --experimental-test-module-mocks --test --test-reporter=spec voice-tools.test.js
ENV NODE_ENV=production
EXPOSE 8080
CMD ["npm","start"]
