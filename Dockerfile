# The web app (API + UI) in one container. The orchestrator is not in here: it needs this machine's own
# gh/glab and Claude Code sign-ins and your repository's toolchain (see `npm run up` in README.md).
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# The self-contained package (bundled server + built UI) that the AWS deployment uses too.
RUN npm run package:aws

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8787
COPY --from=build /app/.aws-build ./
COPY demo ./demo
USER node
EXPOSE 8787
CMD ["node", "server/index.js"]
