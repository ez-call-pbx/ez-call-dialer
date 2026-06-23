# Dockerfile (prod) — imagem auto-contida.
#
# Contrato: tudo (código + node_modules) vive DENTRO da imagem.
# NÃO declarar `VOLUME /app` aqui nem `volumes:` no docker-compose.yaml (prod):
# qualquer mount sobrescreveria o /app montado pela imagem e introduziria o
# bug clássico do node_modules "congelado" entre rebuilds.
#
# Para dev (hot reload + node_modules do host) use Dockerfile.dev — apontado
# pelo docker-compose-dev.yaml.

FROM node:18-alpine

WORKDIR /app

COPY package*.json ./
RUN npm install --production

COPY . .

# ulimit -c 0 desabilita core dumps (evita encher disco se o processo crashar)
CMD ["sh", "-c", "ulimit -c 0 && node index.js"]
