FROM node:24-alpine

RUN addgroup -S bridge && adduser -S bridge -G bridge

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY src/ ./src/

USER bridge

EXPOSE 8080

CMD ["node", "src/server.js"]
