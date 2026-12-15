# Claimo demo in mock mode for a free Hugging Face Space (Docker SDK).
# Mock mode needs no npm packages: it only uses built-in Node modules.
FROM node:24-slim
WORKDIR /app
COPY package.json ./
COPY server ./server
COPY web ./web
ENV FIBER_MODE=mock PAYOUT_MODE=mock HOST=0.0.0.0 PORT=7860 TRUST_PROXY=true
EXPOSE 7860
USER node
CMD ["node", "--disable-warning=ExperimentalWarning", "server/src/index.ts"]
