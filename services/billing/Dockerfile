# billing-service imajı
FROM node:20-alpine

WORKDIR /app

# Önce sadece package.json: kod değişince bağımlılıklar yeniden indirilmesin
COPY package.json ./
RUN npm install --omit=dev

COPY src ./src

ENV PORT=3004
EXPOSE 3004
CMD ["node", "src/index.js"]
