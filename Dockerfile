# Unlike ars-nova-gcloud-mcp, this server shells out to nothing at all - it
# speaks to GitHub over HTTPS with fetch(). So there is no CLI to install and
# no reason to start from google/cloud-sdk. A plain Node image is smaller,
# faster to build, and has a much smaller attack surface.
FROM node:20-slim

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src

ENV PORT=8080
ENV NODE_ENV=production

EXPOSE 8080
CMD ["node", "src/index.js"]
