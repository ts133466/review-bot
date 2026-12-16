# Running the review bot on Ubuntu

Use Docker Engine with BuildKit and Docker Compose v2 on one Ubuntu host. Run the commands from the repository root. The builder includes the toolchain for the native SQLite module. The service runs as the unprivileged `node` user in a slim Node 24 image.

## Upgrading from the original Compose file

**Before starting the new version, add `BOT_DATA_SOURCE=./data` to the existing `.env`.** Verify that `./data/bots.db` is the database you expect. This keeps the old bind mount and its job history. Without the setting, Compose starts with a fresh named volume and leaves the old files on the host. A fresh database loses delivery deduplication, queued reviews and polling history.

1. Stop the old service and back up the database using the procedure below. Use the same Compose project name and directory throughout.
2. Keep the setting to continue using the bind mount. The container's `node` user needs write access to the directory and database files, including SQLite's WAL and shared-memory files. Check the image UID and GID with `docker compose run --rm --no-deps gitlab-bots id`. For rootless Docker, account for the host user namespace mapping.
3. To migrate to the named volume instead, remove `BOT_DATA_SOURCE` after the backup and restore into the empty volume below. Keep the old directory until the new installation is verified.
4. Build and start the service. Check existing job history and test a single MR. Never start the old and new instances together.

## Fresh installation

Create a private settings file once. Preserve an existing `.env`.

```sh
umask 077
cp -n .env.example .env
openssl rand -hex 24
```

For a review-only pilot set `BOT_REVIEW_ONLY=true` and set `BOT_ALLOWED_PROJECTS` to the numeric ID of the test project. See [host policy and provider selection](review-routing.md#host-policy) before enabling additional projects or backups.

Fill in the [GitLab and AI settings](../README.md#setup) and use the random value for `GITLAB_WEBHOOK_SECRET`. Keep these credentials out of Git. For a local HTTPS reverse proxy or polling, add `BOT_BIND_ADDRESS=127.0.0.1` to `.env`. The default `0.0.0.0` retains direct webhook connectivity on every IPv4 interface. Limit access to GitLab and use TLS for traffic crossing the network. The proxy should forward `/webhooks/gitlab` to `http://127.0.0.1:8080`, preserve the GitLab headers and accept the intended webhook body size (up to 25 MiB). For polling, set `POLL_PROJECTS` as described in the README.

```sh
docker compose build gitlab-bots
sh scripts/smoke-storage.sh gitlab-bots:latest
docker compose up -d --no-build --wait
docker compose logs --tail 50 gitlab-bots
curl --fail http://127.0.0.1:8080/healthz
```

The smoke test uses an isolated volume and simulated services on container loopback. It needs no live credentials or external network. It tests a primary outage, interrupts the worker after the backup answers and verifies that the replacement container publishes the saved review without a second generation. It checks SQLite integrity and deletes only the temporary test volume.

Compose creates a separate persistent `bot-data` volume for the service. Keep the Compose project name stable because it prefixes the volume name. Avoid `docker compose down -v` on the deployment.

Adjust the URL for a custom `PORT` or bind address. The health probe checks the HTTP process. To verify the entire deployment, open a small non-draft MR in a test project, push one more commit and confirm the summary updates to the latest SHA.

## Internal certificate authorities

For a proxy or npm registry signed by an internal CA, replace the build command with the following. BuildKit exposes the PEM file only to the dependency installation step.

```sh
docker build --secret id=npm_ca,src=/path/to/ca.pem -t gitlab-bots:latest .
```

Use `docker compose up -d --no-build --wait` with this image. Docker's daemon needs its own CA trust to pull the base images. For a private GitLab or AI endpoint, mount the public CA bundle read-only at runtime and enable `NODE_EXTRA_CA_CERTS` using the two commented lines in [docker-compose.yml](../docker-compose.yml). Keep TLS verification enabled.

## Offline backup and restore

Stop the service before copying the database. Store the archive securely outside the repository. The archive includes any WAL files left after shutdown.

```sh
docker compose stop gitlab-bots
umask 077
backup="$HOME/gitlab-bots-$(date -u +%Y%m%dT%H%M%SZ).tar"
docker compose run --rm --no-deps -T gitlab-bots sh -ec '
  test -s /app/data/bots.db
  tar -C /app/data -cf - .
' > "$backup" && tar -tf "$backup"
```

Confirm that the archive contains `./bots.db`. Copy it to protected backup storage. For a routine backup, restart with `docker compose up -d --no-build --wait`. For migration or recovery, keep the bot stopped, select an empty destination and set `backup` to the trusted archive path. The restore refuses to overwrite an existing directory's contents.

```sh
docker compose run --rm --no-deps -T gitlab-bots sh -ec '
  cd /app/data
  test -z "$(ls -A)"
  tar --no-same-owner -xf -
  test -s bots.db
' < "$backup" &&
docker compose run --rm --no-deps -T gitlab-bots node --input-type=module -e '
  import Database from "better-sqlite3";
  const db = new Database(process.env.DATABASE_PATH, { readonly: true });
  if (db.pragma("quick_check", { simple: true }) !== "ok") process.exit(1);
  console.table(db.prepare("SELECT status, count(*) AS jobs FROM jobs GROUP BY status").all());
  db.close();
'
```

Verify the job counts before starting. Run **one service replica** per database. Startup requeues jobs left running after a crash. A second replica can reclaim active work. Tune `WORKER_CONCURRENCY` within the single process. Compose allows two minutes for shutdown. If a job takes longer, it may run again on restart. Monitor failed jobs, queue age, free disk space and the last successful poll, and test a restore periodically.
