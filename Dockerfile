FROM node:20-alpine

ENV TZ=Asia/Shanghai \
    NODE_ENV=production \
    RELAY_HOST=0.0.0.0 \
    RELAY_WS_PORT=8080

WORKDIR /app

COPY server/package.json ./
COPY server/server.js ./
COPY server/wav_synth.js ./
COPY server/daily_report.js ./
COPY server/ai_assistant.js ./
COPY server/xlsx_export.js ./
COPY server/feishu_bot.py ./
COPY server/config.example.json ./
COPY server/public ./public

RUN mkdir -p /app/data && chmod 700 /app/data

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.RELAY_WS_PORT||8080)+'/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "server.js"]
