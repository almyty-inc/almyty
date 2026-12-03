# Runs the published @almyty/mcp-server over stdio, for MCP catalogs that
# start servers from an image (Docker MCP Catalog). Set ALMYTY_TOKEN, and
# ALMYTY_URL for a self-hosted install.
FROM node:26-alpine
ARG MCP_SERVER_VERSION=1.5.18
RUN npm install -g @almyty/mcp-server@${MCP_SERVER_VERSION} && npm cache clean --force
ENV ALMYTY_START_WITHOUT_TOKEN=1
USER node
ENTRYPOINT ["almyty-mcp"]
