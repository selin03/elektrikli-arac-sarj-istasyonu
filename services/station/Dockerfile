# station-service imajı
FROM node:20-alpine

WORKDIR /app

# Önce sadece package.json: kod değişince bağımlılıklar yeniden indirilmesin
COPY package.json ./
RUN npm install --omit=dev

COPY src ./src
COPY seed ./seed

ENV PORT=3002
EXPOSE 3002
CMD ["node", "src/index.js"]
