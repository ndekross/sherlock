# Docker

> List containers, inspect a container's detail view with live utilization
> and logs, and gracefully stop them — straight from the launcher.

## What it does

The Docker built-in talks to your local Docker CLI and daemon, so you can keep
an eye on containers without leaving Asyar:

- **Container List**: Running containers with their names, images, port mappings,
  and Docker status lines (`Up 2 hours`, for example).
- **Compose Grouping**: Containers managed by Docker Compose are grouped under
  their project name (from the `com.docker.compose.project` label); containers
  that aren't Compose-managed stay in a clearly labeled **Standalone** section
  at the bottom. Grouping is display-only — it comes from the same single
  listing request, with no extra Docker calls.
- **Detail View**: Open any container for its metadata (image, full ID, ports,
  Compose project), a bounded scrollable log tail with a refresh button, and
  **live utilization** — CPU, memory, network, and block I/O — sampled every
  couple of seconds with `docker stats --no-stream` for that one container.
- **Graceful Stop**: Stop the selected container with a confirmation dialog
  that names it and shows the full container ID. Docker sends `SIGTERM` and
  escalates to `SIGKILL` only if the container doesn't exit in time.
- **Docker Desktop**: Launch or activate Docker Desktop on macOS when the
  daemon isn't running yet.
- **Honest Failure States**: A clear banner when the Docker CLI is missing,
  when the daemon is offline, or when listing fails — never a blank view.

## How to use it

### List containers

1. Open Asyar and type `docker` (or `containers`).
2. Press `Enter` on the **Docker Containers** command to open the container view.
3. The list shows `docker ps --filter status=running` results, grouped by
   Docker Compose project (projects alphabetically, standalone containers
   last). Use `↑`/`↓` (or click) to move the selection — arrows cross group
   boundaries and skip the section headers, and the selected row always
   scrolls into view.
4. Press `r` (or use **⌘K → Refresh**) to reload the list and re-probe the
   CLI/daemon at any time — including when the view is empty or showing an
   error. A refresh keeps your selection when the selected container is still
   listed, even if the list was reordered or regrouped.

### Open a container's detail view

1. Select a container, then press `Enter` — or click the already-selected row —
   to open its dedicated detail view.
2. The detail view shows the container's name, status badge, and metadata
   (image, full container ID, port mappings, Compose project), a scrollable
   log tail, and live utilization tiles:
   - **CPU** and **Memory** (usage plus percentage),
   - **Network** (bytes received / sent) when Docker reports it,
   - **Block I/O** (read / write) when the platform reports it — older Docker
     versions and some platforms omit it, and the tile simply doesn't appear.
3. Utilization is sampled with one `docker stats --no-stream` call per sample
   for the selected container only; samples never overlap, and sampling
   pauses while the launcher is hidden. If a sample fails transiently the
   last numbers stay and polling continues; if the container stops or
   disappears, polling stops and the reason is shown.
4. Use the refresh button in the **Logs** header to re-fetch the log tail.
   Tails are fetched once and cached, so re-entering the same container is
   instant. A "Log output truncated" notice appears when the cap bites.
5. Press `Escape` (or use the back button) to return to the list — your
   selection **and scroll position** are restored exactly.

### Stop a container

1. Select the container you want to stop (in the list view).
2. Open the action panel with `⌘K` and choose **Stop Container**.
3. The confirmation dialog shows the container's name and its full ID — stop
   only what you confirmed. Docker stops it gracefully and the list refreshes
   with the new state.

### Open Docker Desktop

- Search `docker desktop` and press `Enter`. Asyar launches (or activates)
  Docker Desktop on macOS. If Docker Desktop isn't installed, you get an
  error report instead of a silent failure.

## Shortcuts & actions

| Action              | How                                             |
| ------------------- | ----------------------------------------------- |
| Open container view | Search `docker containers`, then `Enter`        |
| Move selection      | `↑` / `↓` (in the list view)                    |
| Refresh listing     | `r` (in the list view) or `⌘K` → **Refresh**    |
| Open detail view    | `Enter` on the selected row, or click it (list) |
| Back to the list    | `Escape` or the back button (detail view)       |
| Stop container      | `⌘K` → **Stop Container** (with confirmation)   |
| Open Docker Desktop | Search `docker desktop`, then `Enter`           |

**Action panel (⌘K) entries in the Docker list view:**

- **Refresh** — reloads the container list and re-probes the Docker CLI and
  daemon; safe to use at any time, including empty or errored states.
- **Stop Container** — gracefully stops the selected container after an
  explicit confirmation naming it and its full ID. Destructive actions are
  deliberately never bound to a bare key.

Both entries are unregistered while the detail view is open; its own refresh
lives in the Logs header.

## Tips

- **Grouping follows labels**: a container appears under its Compose project
  only when Docker actually labels it with `com.docker.compose.project`
  (Compose sets this on every container it manages). Containers started with
  a bare `docker run` land in the Standalone section.
- **Stopped containers disappear** when the list refreshes.
- **Log tails are bounded**: the tail is capped in bytes and lines (default
  200 lines); a "Log output truncated" notice appears when the cap bites.
- **Utilization is Docker's own rendering**: numbers like `2.50%` or
  `256MiB / 7.77GiB` come straight from `docker stats` — Asyar never
  re-formats them.
- **GUI installs work**: Asyar looks for the `docker` binary on your `PATH`
  and in the usual Docker Desktop / Homebrew locations, so a Finder-launched
  app with a minimal `PATH` still finds it.
- **Daemon offline?** Start Docker Desktop (or your daemon), then press `r`
  or use **⌘K → Refresh** — the banner explains what's missing and the list
  loads once the daemon answers.
- **Disabling Docker** — the feature can be turned off in
  **Settings → Extensions**; its commands leave search until you re-enable it.

## Related

- [The Basics](../the-basics.md)
- [Extensions](./extensions.md)
- [Keyboard Shortcuts](../keyboard-shortcuts.md)
