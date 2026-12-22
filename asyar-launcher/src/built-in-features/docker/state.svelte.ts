import type { DockerContainer, DockerLogResult, DockerStats, DockerStatus } from '../../bindings';
import {
  dockerListContainers,
  dockerLogs,
  dockerStats,
  dockerStatus,
} from '../../lib/ipc/dockerCommands';
import { shiftIndex } from '../../lib/listSelection.svelte';

/** Default log tail requested when the detail view opens a container. */
export const DOCKER_LOG_TAIL = 200;

/** Interval between live-utilization samples while the detail view is open.
 *  Each sample is a `docker stats --no-stream` one-shot; the next sample is
 *  only scheduled after the previous one settles, so requests never overlap. */
export const STATS_POLL_INTERVAL_MS = 2000;

/** Terminal stats failures: the container is gone or stopped, so further
 *  samples cannot recover. Polling stops and the reason stays visible
 *  instead of hammering the CLI on every interval. */
const TERMINAL_STATS_FAILURE = /no such container|is not running/i;

/** One display group: the containers of a Docker Compose project, or the
 *  standalone (non-Compose) section when `project` is null. Grouping is
 *  display-only — selection stays keyed by full container id. */
export interface DockerSection {
  project: string | null;
  containers: DockerContainer[];
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class DockerState {
  status = $state<DockerStatus | null>(null);
  containers = $state<DockerContainer[]>([]);
  isLoading = $state(false);
  loadError = $state<string | null>(null);
  selectedId = $state<string | null>(null);
  /** Container whose detail view is open, if any. The detail view is a
   *  stacked view (`docker/DetailView`); this id is its data source. */
  detailId = $state<string | null>(null);
  /** List scroll offset captured when the detail view covers the list, so
   *  the return trip restores the exact position. Null when nothing was
   *  captured (fresh entry) or after a reset. */
  listScrollTop = $state<number | null>(null);
  logsById = $state<Record<string, DockerLogResult>>({});
  logsLoadingId = $state<string | null>(null);
  logsError = $state<string | null>(null);
  /** Latest live-utilization snapshot for the detail container. Null until
   *  the first sample lands; kept across pause/resume so the panel does not
   *  flicker empty. */
  stats = $state<DockerStats | null>(null);
  statsError = $state<string | null>(null);

  /** Monotonic guards: a resolved request is discarded when its sequence is
   *  no longer the latest (stale-request idiom shared with CameraView). */
  private loadSequence = 0;
  private logsSequence = 0;
  private statsSequence = 0;
  private statsTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set when stats polling stopped for good (terminal failure) — a resume
   *  must not restart it until the detail is re-opened. */
  private statsTerminal = false;

  get selected(): DockerContainer | null {
    return this.containers.find((c) => c.id === this.selectedId) ?? null;
  }

  /** The container the detail view shows, or null when the detail is closed
   *  or its container left the listing. */
  get detail(): DockerContainer | null {
    return this.containers.find((c) => c.id === this.detailId) ?? null;
  }

  /** Display groups derived from the current listing: Compose projects
   *  alphabetically, then the standalone section last. The project name
   *  rides on each row (parsed Rust-side from the
   *  `com.docker.compose.project` label), so grouping costs zero extra
   *  listing requests. Listing order is preserved inside each group;
   *  codepoint sorting of project names keeps the section order
   *  deterministic across environments. */
  get sections(): DockerSection[] {
    const projects = new Map<string, DockerContainer[]>();
    const standalone: DockerContainer[] = [];
    for (const container of this.containers) {
      if (container.project) {
        const group = projects.get(container.project);
        if (group) group.push(container);
        else projects.set(container.project, [container]);
      } else {
        standalone.push(container);
      }
    }
    const sorted = [...projects.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const sections: DockerSection[] = sorted.map(([project, containers]) => ({
      project,
      containers,
    }));
    if (standalone.length > 0) {
      sections.push({ project: null, containers: standalone });
    }
    return sections;
  }

  /** Containers in display order (sections flattened) — the order arrow
   *  navigation and scroll targeting follow. Section headers are never part
   *  of it, so navigation can never land on one. */
  get displayOrder(): DockerContainer[] {
    return this.sections.flatMap((section) => section.containers);
  }

  get isCliMissing(): boolean {
    return this.status !== null && !this.status.cliFound;
  }

  get isDaemonOffline(): boolean {
    return this.status !== null && this.status.cliFound && !this.status.daemonReachable;
  }

  /** Probe the CLI/daemon, then list containers. Selection survives a
   *  refresh when the selected container is still listed. */
  async load(): Promise<void> {
    const seq = ++this.loadSequence;
    this.invalidateLogs();
    this.status = null;
    this.isLoading = true;
    this.loadError = null;
    try {
      const status = await dockerStatus();
      if (seq !== this.loadSequence) return;
      this.status = status;
      const containers = status.daemonReachable ? await dockerListContainers() : [];
      if (seq !== this.loadSequence) return;
      await this.replaceContainers(containers);
    } catch (err) {
      if (seq !== this.loadSequence) return;
      this.loadError = messageOf(err);
      await this.replaceContainers([]);
    } finally {
      if (seq === this.loadSequence) this.isLoading = false;
    }
  }

  private async replaceContainers(containers: DockerContainer[]): Promise<void> {
    this.containers = containers;
    if (!containers.some((c) => c.id === this.selectedId)) {
      // Selection is lost (first load or the container disappeared): fall
      // back to the first *visible* row, which is section-sorted rather
      // than raw listing order.
      this.selectedId = this.displayOrder[0]?.id ?? null;
    }
    // Drop cached log tails whose container left the listing; everything
    // else survives so re-entering the detail view reuses the cache.
    const listed = new Set(containers.map((c) => c.id));
    const kept: Record<string, DockerLogResult> = {};
    for (const [id, result] of Object.entries(this.logsById)) {
      if (listed.has(id)) kept[id] = result;
    }
    this.logsById = kept;
    // The detail view renders a container the listing no longer has: close
    // it instead of showing a stale snapshot.
    if (this.detailId !== null && !listed.has(this.detailId)) {
      this.closeDetail();
    }
  }

  private invalidateLogs(): void {
    this.logsSequence++;
    this.logsLoadingId = null;
    this.logsError = null;
  }

  /** Fetch (and cache) one container's bounded log tail. */
  async loadLogs(id: string): Promise<void> {
    const seq = ++this.logsSequence;
    this.logsLoadingId = id;
    this.logsError = null;
    try {
      const result = await dockerLogs(id);
      if (seq !== this.logsSequence) return;
      this.logsById = { ...this.logsById, [id]: result };
    } catch (err) {
      if (seq !== this.logsSequence) return;
      this.logsError = messageOf(err);
    } finally {
      if (seq === this.logsSequence) this.logsLoadingId = null;
    }
  }

  /** Open the detail view for a container. Pure navigation state: the log
   *  tail and the stats sampling are owned by the detail view's lifecycle
   *  (see `beginStats` and DetailView). Any previous stats snapshot is
   *  dropped so a re-entry never shows stale numbers, and the previous
   *  container's log error / in-flight log request are invalidated: a fresh
   *  entry starts clean, and re-entering a cached container shows the cache
   *  without the old error lingering. */
  openDetail(id: string): void {
    this.detailId = id;
    this.stats = null;
    this.statsError = null;
    this.statsTerminal = false;
    this.invalidateLogs();
  }

  /** Close the detail view: stops stats sampling and invalidates pending
   *  log requests so their results are discarded. */
  closeDetail(): void {
    this.detailId = null;
    this.stopStats();
    this.invalidateLogs();
  }

  /** Store the list's scroll offset (captured when the detail view covers
   *  the list) for the return trip. */
  captureListScroll(top: number | null): void {
    this.listScrollTop = top;
  }

  // ── live utilization polling ──────────────────────────────────────────

  /** Start (or resume) sampling for the open detail container. Safe to call
   *  repeatedly: a terminal failure latches `statsTerminal` until the detail
   *  is re-opened, and the in-flight guard in `pollStats` discards stale
   *  results. */
  beginStats(): void {
    if (this.detailId === null || this.statsTerminal) return;
    this.cancelStatsTimer();
    void this.pollStats();
  }

  /** Pause sampling (launcher hidden): the interval is cleared and any
   *  in-flight result is discarded, but the last snapshot is kept so a
   *  resume does not flicker empty. */
  pauseStats(): void {
    this.cancelStatsTimer();
    this.statsSequence++;
  }

  /** Stop sampling for good (detail closed or state reset). */
  stopStats(): void {
    this.cancelStatsTimer();
    this.statsSequence++;
  }

  private cancelStatsTimer(): void {
    if (this.statsTimer !== null) {
      clearTimeout(this.statsTimer);
      this.statsTimer = null;
    }
  }

  private scheduleStats(): void {
    if (this.detailId === null) return;
    this.cancelStatsTimer();
    this.statsTimer = setTimeout(() => {
      this.statsTimer = null;
      void this.pollStats();
    }, STATS_POLL_INTERVAL_MS);
  }

  private async pollStats(): Promise<void> {
    const id = this.detailId;
    if (id === null || this.statsTerminal) return;
    const seq = ++this.statsSequence;
    try {
      const stats = await dockerStats(id);
      if (seq !== this.statsSequence || this.detailId !== id) return;
      this.stats = stats;
      this.statsError = null;
      this.scheduleStats();
    } catch (err) {
      if (seq !== this.statsSequence || this.detailId !== id) return;
      const message = messageOf(err);
      this.statsError = message;
      if (TERMINAL_STATS_FAILURE.test(message)) {
        // The container exited or vanished while we watched it: stop
        // sampling, keep the reason (and any last snapshot) visible.
        this.statsTerminal = true;
        this.cancelStatsTimer();
        return;
      }
      // Transient failure (daemon hiccup, timeout): keep polling.
      this.scheduleStats();
    }
  }

  select(id: string | null): void {
    this.selectedId = id;
  }

  /** Navigate the flattened display order, so arrows cross group boundaries
   *  without ever stopping at a section header. */
  moveSelection(direction: 'up' | 'down'): void {
    const order = this.displayOrder;
    const len = order.length;
    if (len === 0) return;
    const current = order.findIndex((c) => c.id === this.selectedId);
    if (current === -1) {
      // Nothing selected yet: down lands on the first row, up on the last.
      this.selectedId = order[direction === 'down' ? 0 : len - 1].id;
      return;
    }
    const next = shiftIndex(current, len, direction);
    this.selectedId = order[next]?.id ?? null;
  }

  reset(): void {
    // Invalidate in-flight requests so their results are discarded.
    this.loadSequence++;
    this.invalidateLogs();
    this.stopStats();
    this.status = null;
    this.containers = [];
    this.isLoading = false;
    this.loadError = null;
    this.selectedId = null;
    this.detailId = null;
    this.listScrollTop = null;
    this.logsById = {};
    this.stats = null;
    this.statsError = null;
    this.statsTerminal = false;
  }
}

export const dockerState = new DockerState();
