#!/bin/sh
# Sobe o Mosquitto com ou sem senha, conforme o .env (docker compose):
#   - MQTT_PASSWORD preenchida: cria o arquivo de senhas com MQTT_USERNAME e
#     recusa conexões anônimas.
#   - Sem senha e MQTT_BIND=127.0.0.1 (padrão): aceita anônimos, só para
#     desenvolvimento nesta máquina.
#   - Sem senha e MQTT_BIND exposto à rede: não sobe.
set -eu
CONF=/tmp/mosquitto.conf
cp /mosquitto/config/mosquitto.conf "$CONF"

if [ -n "${MQTT_PASSWORD:-}" ]; then
  if [ -z "${MQTT_USERNAME:-}" ]; then
    echo "MQTT_PASSWORD definida sem MQTT_USERNAME: defina os dois no .env." >&2
    exit 1
  fi
  PASSWD=/tmp/mosquitto.passwd
  rm -f "$PASSWD"
  mosquitto_passwd -b -c "$PASSWD" "$MQTT_USERNAME" "$MQTT_PASSWORD" >/dev/null
  chown mosquitto:mosquitto "$PASSWD"
  chmod 0600 "$PASSWD"
  printf 'allow_anonymous false\npassword_file %s\n' "$PASSWD" >>"$CONF"
  echo "Broker MQTT com autenticação (usuário $MQTT_USERNAME)."
else
  case "${MQTT_BIND:-127.0.0.1}" in
    127.0.0.1 | localhost | ::1) ;;
    *)
      echo "MQTT_BIND=${MQTT_BIND} expõe o broker à rede sem senha." >&2
      echo "Defina MQTT_USERNAME e MQTT_PASSWORD no .env ou volte MQTT_BIND para 127.0.0.1." >&2
      exit 1
      ;;
  esac
  printf 'allow_anonymous true\n' >>"$CONF"
  echo "Broker MQTT SEM senha, aceito só porque MQTT_BIND=${MQTT_BIND:-127.0.0.1} (desenvolvimento)."
fi

exec mosquitto -c "$CONF"
