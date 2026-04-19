# Deploy — Al-Fardan Q9 trading engine

Production pattern: a dedicated Linux VPS (Ubuntu 22.04+) running
Node 20 LTS and the Rust toolchain. The engine lives at
`/opt/al-fardan-trading`, runs as the unprivileged `alfardan` user,
and is managed by systemd.

Why not Vercel? The API layer is Fastify with a long-lived WebSocket.
Vercel's serverless platform doesn't host persistent sockets — the
CRM stays on Vercel (static + API routes only), this service stays
on the VPS.

## First-time provisioning

On the VPS (as root or with sudo):

```bash
curl -fsSL https://raw.githubusercontent.com/AbdulGhani002/al-fardan-trading/master/deploy/bootstrap.sh | sudo bash
```

This:
1. Installs Node 20 LTS + Rust + build toolchain
2. Creates the `alfardan` service user
3. Clones the repo into `/opt/al-fardan-trading`
4. Runs `npm ci && npm run build` (Rust + TS)
5. Drops `deploy/trading.service` into `/etc/systemd/system/` and
   enables it (but does NOT start it — you need to edit `.env` first)

## Configure + start

```bash
# 1. Edit the env — JWT_SECRET must match the CRM, MONGODB_URI powers
#    the hourly flush.
sudo -u alfardan vi /opt/al-fardan-trading/.env

# 2. Launch
sudo systemctl start trading
sudo journalctl -u trading -f    # watch logs
curl http://localhost:4010/health
```

## Updating after a git push

```bash
sudo -u alfardan bash -lc '
  cd /opt/al-fardan-trading &&
  git pull --ff-only &&
  source $HOME/.cargo/env &&
  npm ci &&
  npm run build
'
sudo systemctl restart trading
```

Or rerun the bootstrap (it's idempotent).

## Public exposure

Put nginx (or Caddy) in front and terminate TLS there:

```nginx
server {
    listen 443 ssl http2;
    server_name trading.alfardanq9.com;

    ssl_certificate     /etc/letsencrypt/live/trading.alfardanq9.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/trading.alfardanq9.com/privkey.pem;

    # REST
    location / {
        proxy_pass http://127.0.0.1:4010;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
    }

    # WebSocket — upgrade headers required
    location /ws {
        proxy_pass http://127.0.0.1:4010/ws;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 86400s;
    }
}
```

Then set the CRM's env to the public URLs:

```
NEXT_PUBLIC_TRADING_API_URL=https://trading.alfardanq9.com
NEXT_PUBLIC_TRADING_WS_URL=wss://trading.alfardanq9.com/ws
TRADING_API_URL=https://trading.alfardanq9.com
```

`TRADING_API_URL` (server-side, no NEXT_PUBLIC_) is what the
CRM's `/api/trade/*` proxy uses.

## Logs + health

```bash
sudo systemctl status trading        # running? last exit code?
sudo journalctl -u trading -f        # live tail
sudo journalctl -u trading --since "1 hour ago" | grep persistence
curl http://localhost:4010/health    # { ok, symbols, restingOrders, uptimeSeconds }
```
