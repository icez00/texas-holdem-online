FROM node:20-alpine
WORKDIR /app
COPY --chown=node:node package.json server.js ws-lite.js ./
COPY --chown=node:node engine ./engine
COPY --chown=node:node public ./public
USER node
ENV NODE_ENV=production
ENV PORT=7860
EXPOSE 7860
CMD ["node", "server.js"]
