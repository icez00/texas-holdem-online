FROM node:20-alpine
WORKDIR /app
COPY package.json server.js ws-lite.js ./
COPY engine ./engine
COPY public ./public
ENV NODE_ENV=production
EXPOSE 3456
CMD ["node", "server.js"]
