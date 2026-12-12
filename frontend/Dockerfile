# Arayüz imajı: 1) Node ile derle (vite build)  2) çıkan statik dosyaları nginx ile sun.
FROM node:20-alpine AS build
WORKDIR /app
COPY package.json ./
RUN npm install --no-audit --no-fund
COPY . .
# Tarayıcı gateway'e bu adresten ulaşır (arayüz sadece gateway'e konuşur)
ARG VITE_GATEWAY_URL=http://localhost:8080
ENV VITE_GATEWAY_URL=$VITE_GATEWAY_URL
RUN npm run build

FROM nginx:1.27-alpine
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
