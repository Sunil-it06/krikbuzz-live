FROM node:22-slim
WORKDIR /app
COPY package.json server.js cricket.js redis-bus.js summaries.js auth.js ./
COPY public ./public
ENV PORT=3000
ENV DB_PATH=/data/live.sqlite
EXPOSE 3000
CMD ["node", "server.js"]
