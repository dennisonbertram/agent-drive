# The sandbox router. Build from this folder: fly deploy, or docker build infra/sandbox-router.
FROM node:24-trixie-slim
COPY server.mjs /app/server.mjs
USER node
EXPOSE 8080
CMD ["node", "/app/server.mjs"]
