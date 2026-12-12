FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm install --omit=dev
COPY server.js pcm-playout.js pcm-playout.test.js ./
RUN node --check server.js && node --test pcm-playout.test.js
ENV NODE_ENV=production
EXPOSE 8080
CMD ["npm","start"]
