FROM node:22-slim

WORKDIR /app

# Build tools needed only if better-sqlite3 prebuild isn't used
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY public ./public
COPY data ./data

RUN npm run build

ENV NODE_ENV=production
ENV PORT=3000
ENV DATABASE_PATH=/app/twiggy.db

EXPOSE 3000

CMD ["node", "dist/server.js"]
