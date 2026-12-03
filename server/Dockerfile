FROM node:22-alpine
WORKDIR /app
COPY server/package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY server/server.mjs ./
# Web app: served as static files; js/lap.js is also imported by the server.
COPY index.html ./web/
COPY js ./web/js
ENV PORT=8787 DATA_DIR=/data
EXPOSE 8787
CMD ["node", "server.mjs"]
