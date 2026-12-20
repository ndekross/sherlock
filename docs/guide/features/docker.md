# Docker

> List containers, tail logs, and gracefully stop them — straight from the launcher.

## What it does

The Docker built-in talks to your local Docker CLI and daemon, so you can keep
an eye on containers without leaving Asyar:

- **Container List**: Running containers with their names, images, port mappings,
  and Docker status lines (`Up 2 hours`, for example).
- **Inline Log Tails**: Expand any container to read its last log lines
  (stdout then stderr), capped so a chatty container can't flood the view.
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
3. The list shows `docker ps --filter status=running` results. Use
   `↑`/`↓` (or click) to move the selection.
4. Press `r` (or use **⌘K → Refresh**) to reload the list and re-probe the
   CLI/daemon at any time — including when the view is empty or showing an
   error.

### Read a container's logs

1. Select a container, then press `Enter` (or click the already-selected row)
   to expand its log tail inline.
2. Press `Enter` again to collapse it. Tails are fetched once and cached while
   the view is open. Refresh clears the cache and reloads any expanded tail.

### Stop a container

1. Select the container you want to stop.
2. Open the action panel with `⌘K` and choose **Stop Container**.
3. The confirmation dialog shows the container's name and its full ID — stop
   only what you confirmed. Docker stops it gracefully and the list refreshes
   with the new state.

### Open Docker Desktop

- Search `docker desktop` and press `Enter`. Asyar launches (or activates)
  Docker Desktop on macOS. If Docker Desktop isn't installed, you get an
  error report instead of a silent failure.

## Shortcuts & actions

| Action                 | How                                           |
| ---------------------- | --------------------------------------------- |
| Open container view    | Search `docker containers`, then `Enter`      |
| Move selection         | `↑` / `↓` (in Docker view)                    |
| Refresh listing        | `r` (in Docker view) or `⌘K` → **Refresh**    |
| Expand / collapse logs | `Enter` on the selected row (in Docker view)  |
| Stop container         | `⌘K` → **Stop Container** (with confirmation) |
| Open Docker Desktop    | Search `docker desktop`, then `Enter`         |

**Action panel (⌘K) entries in the Docker view:**

- **Refresh** — reloads the container list and re-probes the Docker CLI and
  daemon; safe to use at any time, including empty or errored states.
- **Stop Container** — gracefully stops the selected container after an
  explicit confirmation naming it and its full ID. Destructive actions are
  deliberately never bound to a bare key.

## Tips

- **Stopped containers disappear** when the list refreshes.
- **Log tails are bounded**: the tail is capped in bytes and lines (default
  200 lines); a "Log output truncated" notice appears when the cap bites.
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
