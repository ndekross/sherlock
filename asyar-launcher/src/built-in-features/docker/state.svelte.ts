import type { DockerContainer, DockerLogResult, DockerStatus } from '../../bindings';
import { dockerListContainers, dockerLogs, dockerStatus } from '../../lib/ipc/dockerCommands';
import { shiftIndex } from '../../lib/listSelection.svelte';

/** Default log tail requested when the view expands a container's logs. */
export const DOCKER_LOG_TAIL = 200;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class DockerState {
  status = $state<DockerStatus | null>(null);
  containers = $state<DockerContainer[]>([]);
  isLoading = $state(false);
  loadError = $state<string | null>(null);
  selectedId = $state<string | null>(null);
  /** Container whose log tail is expanded inline, if any. */
  expandedId = $state<string | null>(null);
  logsById = $state<Record<string, DockerLogResult>>({});
  logsLoadingId = $state<string | null>(null);
  logsError = $state<string | null>(null);

  /** Monotonic guards: a resolved request is discarded when its sequence is
   *  no longer the latest (stale-request idiom shared with CameraView). */
  private loadSequence = 0;
  private logsSequence = 0;

  get selected(): DockerContainer | null {
    return this.containers.find((c) => c.id === this.selectedId) ?? null;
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
    this.logsById = {};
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
      this.selectedId = containers[0]?.id ?? null;
    }
    // A row can be expanded while the listing is still in flight.
    this.invalidateLogs();
    this.logsById = {};
    const id = this.expandedId;
    if (id && containers.some((c) => c.id === id)) {
      await this.loadLogs(id);
    } else {
      this.expandedId = null;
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

  /** Expand a container's log tail inline (loading it on first expand),
   *  or collapse it when it is already the expanded one. */
  toggleLogs(id: string): void {
    this.invalidateLogs();
    if (this.expandedId === id) {
      this.expandedId = null;
      return;
    }
    this.expandedId = id;
    if (!this.logsById[id]) void this.loadLogs(id);
  }

  select(id: string | null): void {
    this.selectedId = id;
  }

  moveSelection(direction: 'up' | 'down'): void {
    const len = this.containers.length;
    if (len === 0) return;
    const current = this.containers.findIndex((c) => c.id === this.selectedId);
    if (current === -1) {
      // Nothing selected yet: down lands on the first row, up on the last.
      this.selectedId = this.containers[direction === 'down' ? 0 : len - 1].id;
      return;
    }
    const next = shiftIndex(current, len, direction);
    this.selectedId = this.containers[next]?.id ?? null;
  }

  reset(): void {
    // Invalidate in-flight requests so their results are discarded.
    this.loadSequence++;
    this.invalidateLogs();
    this.status = null;
    this.containers = [];
    this.isLoading = false;
    this.loadError = null;
    this.selectedId = null;
    this.expandedId = null;
    this.logsById = {};
  }
}

export const dockerState = new DockerState();
