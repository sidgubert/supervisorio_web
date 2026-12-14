# Implantação

Roteiro para instalar o TALOS numa máquina limpa, só com Docker, e protocolo
do teste de implantação por terceiros (item BL-007 do backlog). O README
descreve o ambiente de desenvolvimento; aqui está o caminho de implantação,
com login, broker MQTT com senha e HTTPS.

## 1. Pré-requisitos

- Docker com Docker Compose (Docker Desktop no Windows e no macOS; Docker
  Engine no Linux).
- Git, ou o código baixado como ZIP pelo GitHub.
- Portas livres: 443 e 80 (HTTPS), 1883 (MQTT, só se dispositivos da rede
  forem publicar).

Node.js não é necessário: a API roda em container.

## 2. Passo a passo

```bash
git clone https://github.com/sidgubert/supervisorio_web.git
cd supervisorio_web
cp .env.example .env
```

Edite o `.env` e preencha, no mínimo:

| Variável        | Valor                                                                 |
| --------------- | --------------------------------------------------------------------- |
| `DB_PASSWORD`   | uma senha nova para o banco (antes da primeira subida)                |
| `AUTH_ENABLED`  | `true`                                                                |
| `AUTH_USER`     | nome do primeiro administrador                                        |
| `AUTH_PASSWORD` | senha dele, com 8 caracteres ou mais                                  |
| `AUTH_SECRET`   | 32+ caracteres aleatórios (comando abaixo)                            |
| `MQTT_PASSWORD` | senha do broker (o usuário é `MQTT_USERNAME`, `talos` por padrão)     |
| `TRUST_PROXY`   | `uniquelocal`                                                         |
| `API_BIND`      | `127.0.0.1`                                                           |
| `TALOS_DOMAIN`  | o nome ou IP pelo qual o painel será aberto (padrão `localhost`)      |
| `TALOS_TLS`     | `internal`, um e-mail (Let's Encrypt) ou certificado próprio (README) |

Para gerar o `AUTH_SECRET` sem Node.js:

```bash
docker run --rm alpine sh -c "head -c 32 /dev/urandom | base64"
```

Suba tudo:

```bash
docker compose --profile app --profile https up -d --build
docker compose ps        # api "healthy", https e mosquitto "running"
```

Abra `https://<TALOS_DOMAIN>` e entre com `AUTH_USER`/`AUTH_PASSWORD`. Com
`TALOS_TLS=internal`, o navegador avisa sobre o certificado até a raiz do
Caddy ser importada (README, seção HTTPS). Depois do primeiro login, a
`AUTH_PASSWORD` pode sair do `.env`; os demais usuários são criados na tela
Conta.

Para dispositivos da rede publicarem no broker, acrescente `MQTT_BIND=0.0.0.0`
ao `.env` e rode `docker compose up -d mosquitto`. Sem `MQTT_PASSWORD`, o
broker se recusa a subir nesse modo.

## 3. Verificação

1. O painel abre por HTTPS e pede login.
2. Com `SIM_ENABLED=true` (padrão), os gráficos se mexem em até 5 s.
3. `docker logs talos-mosquitto` mostra "Broker MQTT com autenticação".
4. Uma publicação sem senha é recusada:
   `docker exec talos-mosquitto mosquitto_pub -t teste -m 1` responde
   "not authorised".
5. `curl -I http://<TALOS_DOMAIN>` redireciona para `https://`.

## 4. Atualização e cópia de segurança

```bash
git pull
docker compose --profile app --profile https up -d --build   # migrations na subida

# cópia do banco
docker exec talos-timescaledb pg_dump -U scada -Fc scada > talos.dump
```

## 5. Teste de implantação por terceiros (BL-007)

Objetivo: verificar se uma pessoa que não participou do desenvolvimento
implanta o TALOS só com este roteiro, e corrigir o que a travar.

- **Participantes:** dois ou três voluntários com conhecimento básico de
  terminal, sem contato anterior com o projeto.
- **Máquinas:** pelo menos uma com Windows e uma com Linux, sem o ambiente de
  desenvolvimento (Docker instalado pelo próprio voluntário, se preciso).
- **Material:** só este arquivo e o README. O pesquisador observa, sem
  ajudar; se o voluntário travar por mais de 10 minutos, a ajuda é dada e
  registrada como intervenção.
- **Término:** a seção 3 (Verificação) inteira cumprida.

Registro por participante:

| Campo                                   | Valor |
| --------------------------------------- | ----- |
| Sistema operacional e versão do Docker  |       |
| Docker já instalado? (sim / não)        |       |
| Início e fim (tempo total, em minutos)  |       |
| Tempo só da instalação do Docker        |       |
| Passos em que hesitou ou errou          |       |
| Intervenções do pesquisador (e por quê) |       |
| Itens da verificação cumpridos (1 a 5)  |       |
| Comentários livres do participante      |       |

Ao fim, corrija o roteiro onde houve hesitação ou intervenção, e relate no
artigo o tempo mediano, as intervenções e as correções feitas.
