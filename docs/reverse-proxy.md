# Reverse proxy

ODW speaks plain HTTP on port 3000 and publishes it on `127.0.0.1` only. To reach it from other machines, put a
reverse proxy that terminates TLS in front of it. The ready-made option is the Caddy overlay; nginx and Traefik
examples follow for setups that already run one of those.

Whatever proxy you use, ODW needs four things:

1. **`ODW_PUBLIC_URL`** set to the external `https://` URL, for example `https://odw.example.com`. It is the origin
   for the CSRF check and for Better Auth, and it switches cookies to `__Host-` names with `Secure`. With an
   `https://` public URL, ODW also sends `Strict-Transport-Security: max-age=31536000`.
   Connecting a provider with OAuth needs an `https://` public URL (or a loopback one such as
   `http://localhost:3000`). The OAuth start is a GET navigation, and ODW only accepts it when the browser shows it
   came from ODW itself. On a plain-`http://` non-loopback URL browsers send no `Sec-Fetch-Site` header and, with
   `Referrer-Policy: no-referrer`, no `Referer` either, so a request without `Sec-Fetch-Site`, `Origin` or `Referer`
   is refused and the connections page shows `?error=csrf`. Token and device-flow connections are not affected.
2. **`ODW_ALLOWED_HOSTS`** containing the host name the browser uses (`odw.example.com`). It defaults to the host of
   `ODW_PUBLIC_URL`. Requests with any other `Host` header get `400 {"error":"invalid_host"}`.
3. The proxy **passes the `Host` header unchanged** and sets **`X-Forwarded-For`**.
4. **`ODW_TRUSTED_PROXIES`** set to **only the proxy's own address**, as ODW sees it. ODW then reads the client
   address from `X-Forwarded-For` (used for the per-client login lockout and the session IP). Without it, every
   client behind the proxy shares one lockout: five wrong passwords from anyone lock everyone out for 15 minutes. Do
   not list whole network ranges that untrusted clients can connect from, and never `0.0.0.0/0` or `::/0`: a trusted
   address can choose any client address it likes.

The rules behind these settings are in [env-reference.md](env-reference.md) ("Client address and login lockout",
"Host allow-list and `/healthz`").

**Never set `ODW_BIND=0.0.0.0` without a firewall in front.** It publishes ODW on every interface over plain HTTP,
and Docker-published ports bypass host firewalls such as ufw. With a proxy in a container on the same Docker network,
ODW needs no published port at all.

## Caddy overlay (recommended)

```sh
ODW_DOMAIN=odw.example.com docker compose -f docker/compose.yaml -f docker/compose.caddy.yaml up -d
```

`docker/compose.caddy.yaml` adds a Caddy container that obtains certificates automatically, puts Caddy and ODW on a
dedicated network with fixed addresses, removes ODW's host port, and sets `ODW_PUBLIC_URL`, `ODW_ALLOWED_HOSTS` and
`ODW_TRUSTED_PROXIES` (Caddy's address) for you. Point DNS for the domain at the host and open ports 80 and 443. The
Caddy configuration is `docker/Caddyfile`. If the overlay's fixed subnet clashes with a network you use, change the
subnet and both addresses together in `docker/compose.caddy.yaml`.

**Check the client address after deploying.** The per-client login lockout works only if Caddy sees each client's
real address. Depending on the Docker daemon (userland proxy, IPv6 into the IPv4-only overlay network) and on Docker
Desktop or OrbStack, published-port traffic can instead arrive from the network gateway (`172.31.255.1`). Then every
client resolves to that one address and shares a single lockout bucket: five failed sign-ins from anyone lock out
everyone, including you (availability only; the throttle itself is not bypassed). To check, make requests from two
clients on different networks (include one over IPv6 if the domain has an AAAA record) and compare `remote_ip` in
Caddy's access log (`docker compose logs caddy`), or the stored session `ip_address` in ODW. If both show the gateway
address, mitigate on the host: enable IPv6 on the Docker daemon and the proxy network, disable the userland proxy
(`"userland-proxy": false` in the daemon configuration), or publish ports 80 and 443 in `mode: host` (long port
syntax in a compose override). Re-check afterwards.

## nginx

The example runs nginx as a container on the same Docker network as ODW, at a fixed address, so ODW can trust exactly
that address. The addresses below come from a documentation range (`192.0.2.0/24`): replace the subnet and both
addresses with a private range that does not clash with your networks. The `.1` address of the subnet is the Docker
gateway; do not give it to either container.

`docker/compose.nginx.yaml` (your own file, next to the shipped ones):

```yaml
services:
  odw:
    ports: !reset []
    environment:
      ODW_PUBLIC_URL: https://odw.example.com
      ODW_ALLOWED_HOSTS: odw.example.com
      ODW_TRUSTED_PROXIES: 192.0.2.2
    networks:
      proxy:
        ipv4_address: 192.0.2.3

  nginx:
    image: nginx:stable-alpine
    restart: unless-stopped
    depends_on:
      - odw
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./nginx.conf:/etc/nginx/conf.d/odw.conf:ro
      - ./certs:/etc/nginx/certs:ro
    networks:
      proxy:
        ipv4_address: 192.0.2.2

networks:
  proxy:
    ipam:
      config:
        - subnet: 192.0.2.0/24
```

`docker/nginx.conf`:

```nginx
server {
    listen 80;
    server_name odw.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    http2 on;
    server_name odw.example.com;

    ssl_certificate     /etc/nginx/certs/odw.example.com.crt;
    ssl_certificate_key /etc/nginx/certs/odw.example.com.key;

    location / {
        proxy_pass http://odw:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        # nginx is the edge: replace any X-Forwarded-For the client sent with the real peer address.
        proxy_set_header X-Forwarded-For $remote_addr;
    }
}
```

Start it with:

```sh
docker compose -f docker/compose.yaml -f docker/compose.nginx.yaml up -d
```

If another proxy or load balancer sits in front of nginx, use `$proxy_add_x_forwarded_for` instead of `$remote_addr`
and add that proxy's address to `ODW_TRUSTED_PROXIES` as well. ODW reads `X-Forwarded-For` from the right and uses
the first entry that is not a trusted proxy, so entries a client wrote on the left are never used.

### nginx on the host

If nginx runs on the host and proxies to `http://127.0.0.1:3000`, ODW sees connections from the Docker network
gateway, not from nginx. Trusting the gateway is safe only while the port stays bound to `127.0.0.1` and no untrusted
user can open local connections on the host. Prefer the container setup above.

## Traefik

Traefik discovers ODW through Docker labels. It passes the `Host` header unchanged by default and adds the client
address to `X-Forwarded-For`; ODW takes the right-most untrusted entry, so a value the client sent is not used. The
example assumes a Traefik container already attached to an external network named `proxy` at `192.0.2.2`, with an
entry point `websecure` and a certificate resolver `letsencrypt` (adjust the names to your Traefik configuration).

`docker/compose.traefik.yaml` (your own file):

```yaml
services:
  odw:
    ports: !reset []
    environment:
      ODW_PUBLIC_URL: https://odw.example.com
      ODW_ALLOWED_HOSTS: odw.example.com
      ODW_TRUSTED_PROXIES: 192.0.2.2
    networks:
      - proxy
    labels:
      traefik.enable: "true"
      traefik.docker.network: proxy
      traefik.http.routers.odw.rule: Host(`odw.example.com`)
      traefik.http.routers.odw.entrypoints: websecure
      traefik.http.routers.odw.tls.certresolver: letsencrypt
      traefik.http.services.odw.loadbalancer.server.port: "3000"

networks:
  proxy:
    external: true
```

```sh
docker compose -f docker/compose.yaml -f docker/compose.traefik.yaml up -d
```

Give the Traefik container a fixed address on the `proxy` network (or use a network that only Traefik and ODW join)
so that `ODW_TRUSTED_PROXIES` names exactly one address.

## Checking the setup

- `curl -sI https://odw.example.com/` returns `200` with `Strict-Transport-Security`,
  `Content-Security-Policy` and `X-Content-Type-Options: nosniff` headers.
- Sign in from two different client addresses and fail the password on one: the other is not locked out.
- `curl -s -H 'Host: other.example.com' https://odw.example.com/api/dashboard` (through a proxy that forwards any
  host) returns `400 {"error":"invalid_host"}`.
- The health check `GET /healthz` returns `{"status":"ok"}` (or `503 {"status":"error"}` when the database is unreachable) and nothing else. It is exempt from the host check so
  container health checks against `127.0.0.1` work.
