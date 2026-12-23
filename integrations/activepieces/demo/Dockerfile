FROM node:26-slim
RUN apt-get update && apt-get install --yes --no-install-recommends mosquitto && rm -rf /var/lib/apt/lists/*
WORKDIR /demo
# They are listed as development dependencies, so that `npx` on your machine does not install what only runs in here.
COPY package.json ./
RUN npm install --no-audit --no-fund
COPY . .
CMD ["node", "docker/start.mjs"]
