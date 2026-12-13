FROM node:20-alpine

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY server.js ./server.js
COPY lib ./lib
COPY public ./public

ENV PORT=3000 \
    UPLOAD_DIR=/UPLOAD \
    DATA_DIR=/data
EXPOSE 3000

CMD ["node", "server.js"]
