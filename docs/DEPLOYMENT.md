# Deployment guide

## Start the service

The Compose file works with no configuration:

```bash
curl -fsSLO https://raw.githubusercontent.com/muhammad-sho/ai_studio_proxy/main/docker-compose.yml
docker compose up -d
```

It stores the SQLite database in `./volumes` on the host and exposes the dashboard on port `9009` and API on port `9008`.

## Keep it safe

- Terminate TLS at a reverse proxy.
- On a fresh internet-facing instance, set `SETUP_TOKEN` before starting and enter it when creating the first administrator; also complete setup before exposing other users.
- When proxying API requests, preserve the public `Host` and set `X-Forwarded-Proto` (and `X-Forwarded-Host` if it differs). The API uses these headers to return resumable-upload URLs on the public origin.
- Keep `./volumes` private and back it up regularly.

## Verify and operate

```bash
docker compose ps
curl --fail http://127.0.0.1:9009/health
curl --fail http://127.0.0.1:9008/health
docker compose logs --tail=100 ai-studio-proxy
```

The container reports healthy only when both the dashboard and API listeners respond.

## Upgrade

```bash
docker compose pull
docker compose up -d
```

## Backup

Stop the service before copying the bind-mounted `./volumes` directory so the SQLite database and WAL sidecars remain consistent:

```bash
docker compose stop
tar -czf ai-studio-proxy-volumes-backup.tgz volumes
docker compose start
```
