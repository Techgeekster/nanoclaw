FROM node:22.12.0-alpine
WORKDIR /app
COPY server.mjs .
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
