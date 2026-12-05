#!/bin/bash
set -e

mkdir -p /workspaces/panel/wings
cd /workspaces/panel

PANEL_URL="https://${CODESPACE_NAME}-8080.app.github.dev"

# 1. Buat file compose.yaml untuk Panel
cat << EOF > compose.yaml
services:
  database:
    image: mariadb:11.4
    restart: always
    command: --default-authentication-plugin=mysql_native_password
    volumes:
      - "./data/database:/var/lib/mysql"
    environment:
      MYSQL_DATABASE: "panel"
      MYSQL_USER: "pterodactyl"
      MYSQL_PASSWORD: "PasswordDatabasePtero123!"
      MYSQL_ROOT_PASSWORD: "PasswordRootPtero123!"

  cache:
    image: redis:7.4-alpine
    restart: always
    volumes:
      - "./data/redis:/data"

  panel:
    image: ghcr.io/pterodactyl/panel:latest
    restart: always
    ports:
      - "8080:80"
    links:
      - database
      - cache
    volumes:
      - "./data/var:/app/var"
      - "./data/nginx:/etc/nginx/http.d"
      - "./data/logs:/app/storage/logs"
    environment:
      APP_URL: "${PANEL_URL}"
      APP_TIMEZONE: "Asia/Jakarta"
      APP_SERVICE_AUTHOR: "admin@gmail.com"
      DB_HOST: "database"
      DB_PORT: "3306"
      DB_DATABASE: "panel"
      DB_USERNAME: "pterodactyl"
      DB_PASSWORD: "PasswordDatabasePtero123!"
      CACHE_DRIVER: "redis"
      SESSION_DRIVER: "redis"
      QUEUE_DRIVER: "redis"
      REDIS_HOST: "cache"
      QUEUE_WORKER_ENABLED: "true"
      SCHEDULER_ENABLED: "true"
      RECAPTCHA_ENABLED: "false"
      TRUSTED_PROXIES: "*"
EOF

# 2. Jalankan kontainer Panel
docker compose up -d

# 3. Tunggu database siap lalu buat akun admin otomatis
sleep 25
docker compose exec -T panel php artisan p:user:make \
  --email="admin@gmail.com" \
  --username="admin" \
  --name-first="Admin" \
  --name-last="Ptero" \
  --password="Admin12345" \
  --admin=1 || true

docker compose exec -T panel php artisan config:clear
echo "Instalasi Pterodactyl Panel Selesai di ${PANEL_URL}"
