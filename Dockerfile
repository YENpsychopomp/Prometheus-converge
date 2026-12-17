FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
ENV PORT=9095 \
    CONVERGE_CONFIG=/data/config.json
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
EXPOSE 9095
USER node
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:9095/-/ready || exit 1
CMD ["node", "src/server.js"]
