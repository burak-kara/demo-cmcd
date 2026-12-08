# Deploy the CMCD demo

`deploy/compose.prod.yaml` runs the whole demo on one Linux host, under one host name
(`CMCD_HOST`). Every setting and secret is in `deploy/.env.production`. The relay is MOQtail's,
`relay.moqtail.dev`, which runs draft-ietf-moq-transport-22, the draft of the pin.

| Service      | What                                                   | Reached at                     |
| ------------ | ------------------------------------------------------ | ------------------------------ |
| `caddy`      | TLS (Let's Encrypt) and the reverse proxy              | TCP 80, 443                    |
| `web`        | the page: publisher and player (`apps/web/Dockerfile`) | `https://<CMCD_HOST>/`         |
| `collector`  | the CMCD collector (`apps/collector/Dockerfile`)       | `moqt://<CMCD_HOST>` (UDP 443) |
| `clickhouse` | the CMCD records                                       | the private network only       |
| `grafana`    | the CMCD dashboard; viewers need no login              | `https://<CMCD_HOST>/grafana/` |

The page needs no settings. Its **CMCD collector** field starts at `moqt://<the page's host>`,
and its relay field at `moqt://relay.moqtail.dev`; both stay editable.

`deploy/compose.dev.yaml` is the local stack only: its ports bind to localhost.

## Requirements

- A Linux host with Docker Compose and about 4 GB of memory for ClickHouse, for example an Oracle
  Cloud Always Free Ampere VM (`VM.Standard.A1.Flex`, arm64; the images build for the host's
  architecture). On 2026-11-10, Always Free gave 2 OCPUs and 12 GB of memory in total, and Oracle
  may reclaim an Always Free instance that is idle for 7 days (95th-percentile CPU, network and
  memory use under 20%). A demo with few viewers can meet that rule.
- A DNS A (and AAAA) record from the host name (`CMCD_HOST`, for example `cmcd.example.org`) to
  the host. With Cloudflare DNS, set the record to **DNS only**: its proxy carries HTTP(S) over
  TCP only, so players cannot reach the collector on UDP 443. SSH needs no DNS name: use the
  host's IP address, through an alias in `~/.ssh/config` ([Access](#access)).
- Inbound ports open, in the cloud firewall and in the host's own firewall:

  | Port    | For                                                               |
  | ------- | ----------------------------------------------------------------- |
  | TCP 80  | Let's Encrypt HTTP-01 challenges                                  |
  | TCP 443 | the page and Grafana                                              |
  | UDP 443 | the collector: players over WebTransport, mapped to its port 4443 |

  On Oracle Cloud, add the ports to the subnet's security list. Oracle's Ubuntu images also have
  `iptables` rules that reject other inbound traffic: add an `ACCEPT` rule for each port, and
  save the rules (`netfilter-persistent save`). Save them before you install Docker: the saved
  file then does not hold Docker's own chains, which Docker adds again at each start.

Docker Desktop on macOS is not a test host for this stack: there, replies to UDP sent to a
published port do not reach the sender, so no QUIC handshake completes.

## Start it

Run every command from the repository root. If the repository is private, give the host a
read-only deploy key (`gh repo deploy-key add`) and clone over SSH
(`git@github.com:burak-kara/demo-cmcd.git`).

```bash
sudo mkdir -p /srv/edge/sites && docker network create edge   # once per host
git clone --recurse-submodules https://github.com/burak-kara/demo-cmcd.git && cd demo-cmcd
deploy/init-env.sh cmcd.example.org you@example.org
COMMIT=$(git rev-parse --short HEAD) docker compose --env-file deploy/.env.production \
  -f deploy/compose.prod.yaml up -d --build
```

`init-env.sh` writes `deploy/.env.production` (mode 0600, ignored by git) from
`deploy/.env.production.example`: the host name, the email for Let's Encrypt, and a random
password for each user. It never overwrites the file. Keep a copy of the passwords in a secret
store. To use another relay for the Relay target, set `CMCD_RELAY_URL` in the file.

The first line makes what Caddy needs for [Other sites](#other-sites): the directory of their site
files and the external network `edge`. Without the network, `up` stops with
`network edge declared as external, but could not be found`.

At first start:

1. Caddy gets the certificate of the host name. This needs the DNS record and port 80.
2. ClickHouse creates `cmcd_writer` and `cmcd_grafana` (`deploy/clickhouse/users.sql`) with the
   passwords of the file, on an empty volume only.
3. The collector starts when Caddy has the certificate and ClickHouse is healthy. It creates the
   `cmcd` database and table, and subscribes to the relay. It logs:

   ```text
   cmcd-collector/0.1.0+<commit> listening on UDP port 4443 (WebTransport https:// from https://<CMCD_HOST>), namespace prefix /cmcd, storing in http://clickhouse:8123, subscribing to relay moqt://relay.moqtail.dev
   ```

Every `docker compose` command for this stack needs `--env-file deploy/.env.production`:
without it, Compose stops on the file's required variables. See the logs with:

```bash
docker compose --env-file deploy/.env.production -f deploy/compose.prod.yaml logs <service>
```

## Certificates

- Caddy renews the certificate about 30 days before it expires.
- The collector reads the same certificate from Caddy's storage, which it mounts read-only, only
  the directory of this host's certificate and key. It checks the file every hour,
  and serves new connections with a renewed certificate; open connections keep theirs. It logs
  `certificate … reloaded`. A restart is not necessary.
- The collector checks the relay's certificate against the image's CA store (`ca-certificates`).

## Access

- Grafana: anyone can view the dashboard. `admin` (password `CMCD_GRAFANA_ADMIN_PASSWORD`) can
  sign in, but cannot change the dashboard: it is provisioned read-only, so change
  `deploy/grafana/dashboards/cmcd.json` instead.
  A viewer can also send any SQL query to the datasource (`/grafana/api/ds/query`), as the
  read-only `cmcd_grafana`: it reads the `cmcd` database only, and its queries together have a
  memory cap (`users.sql`): they fail at that cap, before the server's memory limit, where
  the collector's inserts would fail too.
- ClickHouse has no public port. Its native port binds to the host's loopback
  (`127.0.0.1:9000`), so `clickhouse-client` on your computer reaches it through an SSH tunnel to
  the host. Give the host an alias in `~/.ssh/config` on your computer:

  ```text
  Host oracle-vm
    HostName 203.0.113.10
    User ubuntu
    IdentityFile ~/.ssh/<the host's key>
  ```

  `HostName` is the host's public IP address. If the host gets a new address, change it here.
  Then open the tunnel:

  ```bash
  ssh -N -L 9000:127.0.0.1:9000 oracle-vm
  ```

  ```bash
  clickhouse-client --host 127.0.0.1 --user cmcd_grafana --ask-password
  ```

  `cmcd_grafana` reads only. Its password is `CMCD_GRAFANA_PASSWORD` in `deploy/.env.production`.
  If a local ClickHouse already uses port 9000, tunnel another local port (`-L 9001:…`, then
  `--port 9001`).

- The admin user `default` logs in from inside the container only
  (`deploy/clickhouse/default-user-local.xml`); the tunnel's connections come from the Docker
  network's gateway, and `default` is refused there:

  ```bash
  docker compose --env-file deploy/.env.production -f deploy/compose.prod.yaml exec clickhouse sh -c 'clickhouse-client --password "$CLICKHOUSE_PASSWORD"'
  ```

- The collector accepts CMCD from any client: it checks no token yet.

## Check

1. Page: `https://<CMCD_HOST>/` opens. On the Publish tab, the **CMCD collector** field shows
   `moqt://<CMCD_HOST>`.
2. Collector: it logs the line in [Start it](#start-it), and does not exit.
3. Records: publish with **Viewers report to** set to both targets, and watch on another tab. The
   count grows for both `collector` and `relay`:

   ```bash
   docker compose --env-file deploy/.env.production -f deploy/compose.prod.yaml exec clickhouse sh -c \
     'clickhouse-client --password "$CLICKHOUSE_PASSWORD" -q "SELECT target, uniqExact(sid) AS sessions, count() AS records FROM cmcd.records GROUP BY target"'
   ```

4. Dashboard: `https://<CMCD_HOST>/grafana/` shows **Live sessions** with the viewer, without a
   login.
5. End to end, hidden tabs (`dev/e2e/hidden-viewer.mjs`, throwaway Chrome as its header says):
   against the deployed page, as the collector refuses pages of other origins, vite on localhost
   included (`--allowed-origin`, `compose.prod.yaml`):

   ```bash
   APP_URL=https://<CMCD_HOST>/ COLLECTOR_URL=moqt://<CMCD_HOST> RELAY_URL=moqt://relay.moqtail.dev \
     TARGETS=both node dev/e2e/hidden-viewer.mjs
   ```

## Update

- Code: `git pull --recurse-submodules`, then run the `up -d --build` command again. The records,
  the certificate and Grafana's state stay in their volumes. A host that ran the stack before
  [Other sites](#other-sites) existed needs the first line of [Start it](#start-it) once, before
  the `up`.
- Dashboard: Grafana reads a changed `cmcd.json` without a restart. A changed datasource file
  needs `docker compose … restart grafana`.
- ClickHouse users: the `CREATE` statements in `users.sql` are `IF NOT EXISTS`, a `GRANT` only
  adds privileges, and an `ALTER` sets the limits of Grafana's profile. To apply a changed
  `users.sql` to an existing volume, run the command below. It does not change a password: use
  `ALTER USER` for that.

  ```bash
  docker compose --env-file deploy/.env.production -f deploy/compose.prod.yaml exec clickhouse /cmcd/create-users.sh
  ```

- Host name: point the new name's DNS record to the host, change `CMCD_HOST` in
  `deploy/.env.production` (`init-env.sh` never overwrites the file), and run the `up -d` command
  again. Caddy gets the new name's certificate, and the collector and Grafana start with it. The
  records stay. Players that kept the old collector URL must change it.

## Other sites

The stack's Caddy also serves other sites on the host, each from its own stack. Caddy holds TCP
80 and 443 for all of them and gets each site's certificate. The interface is:

- The host directory `/srv/edge/sites`, mounted read-only at `/etc/caddy/sites`. Caddy imports
  every `*.caddy` file there, after this stack's site.
- The external Docker network `edge`. Caddy is on it and on the stack's own network. Another
  stack puts its service on `edge`, with an alias that is unique on the host, and its site file
  proxies to that alias. Caddy reaches this stack's services by the aliases `cmcd-web` and
  `cmcd-grafana`, so a service named `web` on `edge` does not take their place.

The global options of `deploy/caddy/Caddyfile` apply to every site: one ACME issuer, and no
HTTP/3 (UDP 443 is the collector's). A site served this way gets HTTP/1.1 and HTTP/2 only.

To add or change a site, copy its file to `/srv/edge/sites/`, then validate and reload. Do not
skip the validation: Caddy refuses an invalid file at reload and keeps the running configuration,
but at its next start it stops, and this stack's page and Grafana go down with the other sites.

```bash
docker compose --env-file deploy/.env.production -f deploy/compose.prod.yaml exec caddy \
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker compose --env-file deploy/.env.production -f deploy/compose.prod.yaml exec caddy \
  caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
```

To remove a site, delete its file, then validate and reload the same way.

## Use another Grafana

The provisioning files of `deploy/grafana/` also work in a Grafana that has other dashboards and
its own default datasource: the datasource `cmcd-clickhouse` is not the default, and the dashboard
provider reads `/var/lib/grafana/dashboards-cmcd`, outside other providers' paths. That Grafana
needs the plugin `grafana-clickhouse-datasource` 4.22.1, the variables `CMCD_CLICKHOUSE_HOST`,
`CMCD_CLICKHOUSE_PORT`, `CMCD_CLICKHOUSE_SECURE` and `CMCD_GRAFANA_PASSWORD` of
`compose.prod.yaml`, and a network path to ClickHouse, which this stack does not publish.
