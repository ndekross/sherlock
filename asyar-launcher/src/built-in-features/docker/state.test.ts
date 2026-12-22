/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockStatus = vi.fn();
const mockList = vi.fn();
const mockLogs = vi.fn();
const mockStats = vi.fn();
const mockStop = vi.fn();
const mockOpenDesktop = vi.fn();

vi.mock('../../lib/ipc/dockerCommands', () => ({
  dockerStatus: () => mockStatus(),
  dockerListContainers: () => mockList(),
  dockerLogs: (id: string) => mockLogs(id),
  dockerStats: (id: string) => mockStats(id),
  dockerStopContainer: (id: string) => mockStop(id),
  dockerOpenDesktop: () => mockOpenDesktop(),
}));

import { dockerState, STATS_POLL_INTERVAL_MS } from './state.svelte';
import type { DockerContainer, DockerStats, DockerStatus } from '../../bindings';

const C1: DockerContainer = {
  id: 'a3f8c1d2e4b5a6c7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901234567890',
  names: ['web-1', 'api-gateway'],
  image: 'nginx:1.27',
  state: 'running',
  status: 'Up 2 hours',
  ports: ['0.0.0.0:8080->80/tcp'],
  project: null,
};

const C2: DockerContainer = {
  id: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  names: ['cache'],
  image: 'redis:7',
  state: 'exited',
  status: 'Exited (0) 2 days ago',
  ports: [],
  project: null,
};

/** Compose-managed fixtures for the grouping tests. */
const P_ALPHA: DockerContainer = {
  id: '1111111111111111111111111111111111111111111111111111111111111111',
  names: ['alpha-db-1'],
  image: 'postgres:16',
  state: 'running',
  status: 'Up 3 hours',
  ports: [],
  project: 'alpha',
};

const P_ALPHA2: DockerContainer = {
  id: '3333333333333333333333333333333333333333333333333333333333333333',
  names: ['alpha-web-1'],
  image: 'nginx:1.27',
  state: 'running',
  status: 'Up 3 hours',
  ports: [],
  project: 'alpha',
};

const P_BETA: DockerContainer = {
  id: '2222222222222222222222222222222222222222222222222222222222222222',
  names: ['beta-web-1'],
  image: 'node:22',
  state: 'running',
  status: 'Up 1 hour',
  ports: [],
  project: 'beta',
};

const S1: DockerContainer = {
  id: '4444444444444444444444444444444444444444444444444444444444444444',
  names: ['redis-cache'],
  image: 'redis:7',
  state: 'running',
  status: 'Up 30 minutes',
  ports: [],
  project: null,
};

const STATUS_OK: DockerStatus = {
  cliFound: true,
  cliPath: '/usr/local/bin/docker',
  daemonReachable: true,
  error: null,
};

const STATUS_NO_CLI: DockerStatus = {
  cliFound: false,
  cliPath: null,
  daemonReachable: false,
  error: 'Docker CLI not found.',
};

const STATUS_DAEMON_OFF: DockerStatus = {
  cliFound: true,
  cliPath: '/usr/local/bin/docker',
  daemonReachable: false,
  error: 'Cannot connect to the Docker daemon',
};

const STATS_C1: DockerStats = {
  containerId: C1.id,
  name: 'web-1',
  cpuPercent: '2.50%',
  memoryUsage: '256MiB / 7.77GiB',
  memoryPercent: '3.21%',
  networkRx: '1.1kB',
  networkTx: '500B',
  blockRead: '1.05MB',
  blockWrite: '0B',
};

const STATS_C2: DockerStats = {
  containerId: C2.id,
  name: 'cache',
  cpuPercent: '0.10%',
  memoryUsage: '8MiB / 7.77GiB',
  memoryPercent: '0.10%',
  networkRx: null,
  networkTx: null,
  blockRead: null,
  blockWrite: null,
};

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('dockerState', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dockerState.reset();
    mockStatus.mockResolvedValue(STATUS_OK);
    mockList.mockResolvedValue([]);
    mockLogs.mockResolvedValue({ containerId: C1.id, text: '', truncated: false });
    mockStats.mockResolvedValue(STATS_C1);
  });

  // ── load ──────────────────────────────────────────────────────────────

  it('load populates status, containers, and selects the first container', async () => {
    mockList.mockResolvedValue([C1, C2]);
    await dockerState.load();

    expect(dockerState.status).toEqual(STATUS_OK);
    expect(dockerState.containers).toHaveLength(2);
    expect(dockerState.selectedId).toBe(C1.id);
    expect(dockerState.isLoading).toBe(false);
    expect(dockerState.loadError).toBeNull();
  });

  it('load skips the listing when the CLI is missing', async () => {
    mockStatus.mockResolvedValue(STATUS_NO_CLI);
    await dockerState.load();

    expect(mockList).not.toHaveBeenCalled();
    expect(dockerState.containers).toEqual([]);
    expect(dockerState.selectedId).toBeNull();
    expect(dockerState.isLoading).toBe(false);
    expect(dockerState.status).toEqual(STATUS_NO_CLI);
    expect(dockerState.isCliMissing).toBe(true);
  });

  it('load skips the listing when the daemon is offline', async () => {
    mockStatus.mockResolvedValue(STATUS_DAEMON_OFF);
    await dockerState.load();

    expect(mockList).not.toHaveBeenCalled();
    expect(dockerState.containers).toEqual([]);
    expect(dockerState.isDaemonOffline).toBe(true);
    expect(dockerState.isLoading).toBe(false);
  });

  it('load captures a listing failure as loadError', async () => {
    mockList.mockRejectedValue(new Error('daemon exploded'));
    await dockerState.load();

    expect(dockerState.loadError).toBe('daemon exploded');
    expect(dockerState.containers).toEqual([]);
    expect(dockerState.isLoading).toBe(false);
  });

  it('load captures a status-command failure as loadError', async () => {
    mockStatus.mockRejectedValue(new Error('ipc broke'));
    await dockerState.load();

    expect(dockerState.loadError).toBe('ipc broke');
    expect(mockList).not.toHaveBeenCalled();
    expect(dockerState.isLoading).toBe(false);
  });

  it('load clears a previous loadError on success', async () => {
    mockList.mockRejectedValueOnce(new Error('first attempt'));
    await dockerState.load();
    expect(dockerState.loadError).toBe('first attempt');

    mockList.mockResolvedValue([C1]);
    await dockerState.load();
    expect(dockerState.loadError).toBeNull();
  });

  it('load keeps the selection when the selected container is still listed', async () => {
    mockList.mockResolvedValue([C1, C2]);
    await dockerState.load();
    dockerState.select(C2.id);

    mockList.mockResolvedValue([C2]);
    await dockerState.load();
    expect(dockerState.selectedId).toBe(C2.id);

    mockList.mockResolvedValue([C1]);
    await dockerState.load();
    expect(dockerState.selectedId).toBe(C1.id);
  });

  it('a slower earlier load is discarded when a newer load supersedes it', async () => {
    const first = deferred<DockerStatus>();
    const second = deferred<DockerStatus>();
    mockStatus.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    mockList.mockResolvedValue([C1]).mockResolvedValue([C2]);

    const p1 = dockerState.load();
    const p2 = dockerState.load();

    second.resolve(STATUS_OK);
    await p2;
    expect(dockerState.containers.map((c) => c.id)).toEqual([C2.id]);

    first.resolve(STATUS_OK);
    await p1;
    expect(dockerState.containers.map((c) => c.id)).toEqual([C2.id]);
    expect(dockerState.isLoading).toBe(false);
  });

  // ── selection ─────────────────────────────────────────────────────────

  it('moveSelection wraps down and up', () => {
    dockerState.containers = [C1, C2];
    dockerState.selectedId = C1.id;

    dockerState.moveSelection('down');
    expect(dockerState.selectedId).toBe(C2.id);

    dockerState.moveSelection('down');
    expect(dockerState.selectedId).toBe(C1.id);

    dockerState.moveSelection('up');
    expect(dockerState.selectedId).toBe(C2.id);
  });

  it('moveSelection picks first/last when nothing is selected yet', () => {
    dockerState.containers = [C1, C2];
    dockerState.selectedId = null;

    dockerState.moveSelection('down');
    expect(dockerState.selectedId).toBe(C1.id);

    dockerState.selectedId = null;
    dockerState.moveSelection('up');
    expect(dockerState.selectedId).toBe(C2.id);
  });

  it('moveSelection is a no-op on an empty list', () => {
    dockerState.containers = [];
    dockerState.selectedId = null;
    dockerState.moveSelection('down');
    expect(dockerState.selectedId).toBeNull();
  });

  it('selected derives the container for selectedId', () => {
    dockerState.containers = [C1, C2];
    dockerState.selectedId = C2.id;
    expect(dockerState.selected).toEqual(C2);

    dockerState.selectedId = 'missing';
    expect(dockerState.selected).toBeNull();
  });

  // ── compose grouping ──────────────────────────────────────────────────

  it('sections groups containers by compose project, projects alphabetically, standalone last', () => {
    // Deliberately scrambled raw order: the display must not follow it.
    dockerState.containers = [S1, P_BETA, P_ALPHA, C1];

    const sections = dockerState.sections;
    expect(sections.map((s) => s.project)).toEqual(['alpha', 'beta', null]);
    expect(sections[0].containers.map((c) => c.id)).toEqual([P_ALPHA.id]);
    expect(sections[1].containers.map((c) => c.id)).toEqual([P_BETA.id]);
    // Standalone section keeps the listing order and comes last.
    expect(sections[2].containers.map((c) => c.id)).toEqual([S1.id, C1.id]);
  });

  it('sections preserves the listing order inside each project group', () => {
    const a1: DockerContainer = {
      ...P_ALPHA,
      id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      names: ['zzz-first-listed'],
    };
    const a2: DockerContainer = {
      ...P_ALPHA,
      id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      names: ['aaa-second-listed'],
    };
    dockerState.containers = [a1, a2];

    expect(dockerState.sections).toHaveLength(1);
    expect(dockerState.sections[0].containers.map((c) => c.id)).toEqual([a1.id, a2.id]);
  });

  it('sections omits the standalone section when every container has a project', () => {
    dockerState.containers = [P_ALPHA, P_BETA];
    expect(dockerState.sections.map((s) => s.project)).toEqual(['alpha', 'beta']);
  });

  it('sections is empty when there are no containers', () => {
    dockerState.containers = [];
    expect(dockerState.sections).toEqual([]);
    expect(dockerState.displayOrder).toEqual([]);
  });

  it('displayOrder flattens the sections so navigation never lands on a header', () => {
    dockerState.containers = [S1, P_BETA, P_ALPHA, C1];
    expect(dockerState.displayOrder.map((c) => c.id)).toEqual([
      P_ALPHA.id,
      P_BETA.id,
      S1.id,
      C1.id,
    ]);
  });

  it('moveSelection crosses group boundaries without stopping at headers', () => {
    dockerState.containers = [S1, P_BETA, P_ALPHA];
    dockerState.select(P_ALPHA.id);

    // Down from alpha's only row lands on beta's row — the next visible row,
    // never a section header.
    dockerState.moveSelection('down');
    expect(dockerState.selectedId).toBe(P_BETA.id);

    dockerState.moveSelection('down');
    expect(dockerState.selectedId).toBe(S1.id);

    // Wrap: down from the last row returns to the first visible row.
    dockerState.moveSelection('down');
    expect(dockerState.selectedId).toBe(P_ALPHA.id);

    dockerState.moveSelection('up');
    expect(dockerState.selectedId).toBe(S1.id);
  });

  it('load selects the first visible row, not the first listed row', async () => {
    mockList.mockResolvedValue([S1, P_BETA, P_ALPHA]);
    await dockerState.load();
    expect(dockerState.selectedId).toBe(P_ALPHA.id);
  });

  it('selection survives a refresh that reorders and regroups by full id', async () => {
    mockList.mockResolvedValue([P_ALPHA, P_ALPHA2, P_BETA]);
    await dockerState.load();
    expect(dockerState.selectedId).toBe(P_ALPHA.id);
    dockerState.select(P_BETA.id);
    expect(dockerState.displayOrder.findIndex((c) => c.id === P_BETA.id)).toBe(2);

    // P_ALPHA2 disappears: P_BETA shifts up a display slot, but its identity
    // (the full container id) must survive the refresh untouched.
    mockList.mockResolvedValue([P_ALPHA, P_BETA]);
    await dockerState.load();
    expect(dockerState.selectedId).toBe(P_BETA.id);
    expect(dockerState.displayOrder.findIndex((c) => c.id === P_BETA.id)).toBe(1);
  });

  // ── detail view ─────────────────────────────────────────────────────────

  it('detail derives the container for detailId', () => {
    dockerState.containers = [C1, C2];
    dockerState.openDetail(C2.id);
    expect(dockerState.detail).toEqual(C2);

    dockerState.closeDetail();
    expect(dockerState.detailId).toBeNull();
    expect(dockerState.detail).toBeNull();
  });

  it('detail is null when its container leaves the listing', async () => {
    mockList.mockResolvedValue([C1]);
    await dockerState.load();
    dockerState.openDetail(C1.id);
    expect(dockerState.detail).toEqual(C1);

    mockList.mockResolvedValue([]);
    await dockerState.load();
    // The listing no longer contains the detail container: the detail closes
    // itself instead of rendering a stale snapshot.
    expect(dockerState.detailId).toBeNull();
    expect(dockerState.detail).toBeNull();
  });

  it('openDetail resets the stats snapshot so a re-entry never shows stale numbers', () => {
    dockerState.containers = [C1, C2];
    dockerState.stats = STATS_C1;
    dockerState.statsError = 'boom';
    dockerState.openDetail(C2.id);
    expect(dockerState.detailId).toBe(C2.id);
    expect(dockerState.stats).toBeNull();
    expect(dockerState.statsError).toBeNull();
  });

  // ── logs (detail-owned) ───────────────────────────────────────────────

  it('loadLogs caches the tail and a re-entry reuses the cache', async () => {
    mockLogs.mockResolvedValue({ containerId: C1.id, text: 'hello\n', truncated: false });

    dockerState.openDetail(C1.id);
    await dockerState.loadLogs(C1.id);
    expect(dockerState.logsById[C1.id].text).toBe('hello\n');
    expect(dockerState.logsLoadingId).toBeNull();

    // Second entry into the same container: the cache serves the panel and
    // no new fetch is needed.
    dockerState.closeDetail();
    dockerState.openDetail(C1.id);
    if (!dockerState.logsById[C1.id]) await dockerState.loadLogs(C1.id);
    expect(mockLogs).toHaveBeenCalledTimes(1);
  });

  it('loadLogs captures failures as logsError', async () => {
    mockLogs.mockRejectedValue(new Error('no such container'));
    dockerState.openDetail(C1.id);
    await dockerState.loadLogs(C1.id);

    expect(dockerState.logsError).toBe('no such container');
    expect(dockerState.logsLoadingId).toBeNull();
    expect(dockerState.logsById[C1.id]).toBeUndefined();
  });

  it('a slower earlier log request is discarded when a newer one supersedes it', async () => {
    const first = deferred<{ containerId: string; text: string; truncated: boolean }>();
    const second = deferred<{ containerId: string; text: string; truncated: boolean }>();
    mockLogs.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const p1 = dockerState.loadLogs(C1.id);
    const p2 = dockerState.loadLogs(C2.id);

    second.resolve({ containerId: C2.id, text: 'second', truncated: false });
    await p2;
    expect(dockerState.logsById[C2.id].text).toBe('second');

    first.resolve({ containerId: C1.id, text: 'first', truncated: false });
    await p1;
    expect(dockerState.logsById[C1.id]).toBeUndefined();
    expect(dockerState.logsLoadingId).toBeNull();
  });

  it('closeDetail invalidates pending log requests', async () => {
    const pending = deferred<{ containerId: string; text: string; truncated: boolean }>();
    mockLogs.mockReturnValueOnce(pending.promise);
    dockerState.openDetail(C1.id);
    void dockerState.loadLogs(C1.id);

    dockerState.closeDetail();
    pending.resolve({ containerId: C1.id, text: 'late', truncated: false });
    await flush();

    expect(dockerState.logsById[C1.id]).toBeUndefined();
    expect(dockerState.logsLoadingId).toBeNull();
    expect(dockerState.logsError).toBeNull();
  });

  it('isolates settled and pending errors across detail re-entries', async () => {
    dockerState.openDetail(C1.id);
    await dockerState.loadLogs(C1.id);
    mockLogs.mockRejectedValueOnce(new Error('other'));
    dockerState.openDetail(C2.id);
    await dockerState.loadLogs(C2.id);
    await flush();
    // Re-entering a cached container clears the previous error without a fetch.
    dockerState.openDetail(C1.id);
    expect(dockerState.logsError).toBeNull();
    const pending = deferred<never>();
    mockLogs.mockReturnValueOnce(pending.promise);
    dockerState.openDetail(C2.id);
    void dockerState.loadLogs(C2.id);
    dockerState.openDetail(C1.id);
    pending.reject(new Error('late'));
    await flush();
    expect(dockerState.logsError).toBeNull();
    expect(dockerState.logsLoadingId).toBeNull();
    expect(mockLogs).toHaveBeenCalledTimes(3);
  });

  it('discards pending logs when the daemon goes offline mid-flight', async () => {
    const pending = deferred<never>();
    mockLogs.mockReturnValueOnce(pending.promise);
    dockerState.openDetail(C1.id);
    void dockerState.loadLogs(C1.id);
    mockStatus.mockResolvedValueOnce(STATUS_DAEMON_OFF);
    await dockerState.load();
    pending.reject(new Error('late'));
    await flush();
    expect(dockerState.logsError).toBeNull();
    expect(dockerState.detailId).toBeNull();
  });

  it('drops the detail log cache when a refresh removes the container', async () => {
    mockList.mockResolvedValue([C1]);
    await dockerState.load();
    dockerState.openDetail(C1.id);
    await dockerState.loadLogs(C1.id);
    expect(dockerState.logsById[C1.id]).toBeDefined();

    mockList.mockResolvedValue([]);
    await dockerState.load();
    expect(dockerState.detailId).toBeNull();
    expect(dockerState.logsById).toEqual({});
  });

  it('keeps cached logs of other containers across a listing refresh', async () => {
    mockList.mockResolvedValue([C1, C2]);
    await dockerState.load();
    dockerState.openDetail(C1.id);
    await dockerState.loadLogs(C1.id);
    dockerState.openDetail(C2.id);
    await dockerState.loadLogs(C2.id);

    // Refresh keeps both containers: the detail's cached tail survives.
    await dockerState.load();
    expect(dockerState.logsById[C1.id]).toBeDefined();
    expect(dockerState.logsById[C2.id]).toBeDefined();
  });

  // ── list scroll capture ───────────────────────────────────────────────

  it('captureListScroll stores the offset for the return trip', () => {
    dockerState.captureListScroll(128);
    expect(dockerState.listScrollTop).toBe(128);
  });

  // ── stats polling ──────────────────────────────────────────────────────

  describe('stats polling', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      dockerState.reset();
      vi.useRealTimers();
    });

    /** Flush microtasks (and any 0 ms timers) under fake timers. */
    async function tick(ms = 0): Promise<void> {
      await vi.advanceTimersByTimeAsync(ms);
    }

    it('beginStats samples immediately and re-samples on the interval', async () => {
      dockerState.containers = [C1];
      dockerState.openDetail(C1.id);
      dockerState.beginStats();
      await tick(0);

      expect(mockStats).toHaveBeenCalledTimes(1);
      expect(mockStats).toHaveBeenCalledWith(C1.id);
      expect(dockerState.stats).toEqual(STATS_C1);
      expect(dockerState.statsError).toBeNull();

      await tick(STATS_POLL_INTERVAL_MS);
      expect(mockStats).toHaveBeenCalledTimes(2);
    });

    it('beginStats is a no-op without a detail container', async () => {
      dockerState.beginStats();
      await tick(STATS_POLL_INTERVAL_MS * 3);
      expect(mockStats).not.toHaveBeenCalled();
    });

    it('never overlaps stats requests: the next sample waits for the current one', async () => {
      const pending = deferred<DockerStats>();
      mockStats.mockReturnValueOnce(pending.promise);
      dockerState.containers = [C1];
      dockerState.openDetail(C1.id);
      dockerState.beginStats();

      // Several intervals pass while the first sample is still in flight.
      await tick(STATS_POLL_INTERVAL_MS * 3);
      expect(mockStats).toHaveBeenCalledTimes(1);

      pending.resolve(STATS_C1);
      await tick(0);
      expect(dockerState.stats).toEqual(STATS_C1);

      // Only after completion does the interval schedule the next sample.
      await tick(STATS_POLL_INTERVAL_MS);
      expect(mockStats).toHaveBeenCalledTimes(2);
    });

    it('discards a stale sample when the detail container changes mid-flight', async () => {
      const stale = deferred<DockerStats>();
      mockStats.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(STATS_C2);
      dockerState.containers = [C1, C2];
      dockerState.openDetail(C1.id);
      dockerState.beginStats(); // sample 1 for C1: pending
      dockerState.openDetail(C2.id); // detail switches
      dockerState.beginStats(); // sample 2 for C2: resolves
      await tick(0);
      expect(dockerState.stats).toEqual(STATS_C2);

      stale.resolve(STATS_C1); // late stale result for C1
      await tick(0);
      expect(dockerState.stats).toEqual(STATS_C2);
    });

    it('discards an in-flight sample when polling stops', async () => {
      const pending = deferred<DockerStats>();
      mockStats.mockReturnValueOnce(pending.promise);
      dockerState.containers = [C1];
      dockerState.openDetail(C1.id);
      dockerState.beginStats();
      dockerState.closeDetail();
      pending.resolve(STATS_C1);
      await tick(0);
      expect(dockerState.stats).toBeNull();
    });

    it('keeps polling through transient errors and recovers', async () => {
      mockStats
        .mockRejectedValueOnce(new Error('Cannot connect to the Docker daemon'))
        .mockResolvedValueOnce(STATS_C1);
      dockerState.containers = [C1];
      dockerState.openDetail(C1.id);
      dockerState.beginStats();
      await tick(0);

      expect(dockerState.statsError).toContain('Cannot connect');
      expect(dockerState.stats).toBeNull();

      await tick(STATS_POLL_INTERVAL_MS);
      expect(mockStats).toHaveBeenCalledTimes(2);
      expect(dockerState.stats).toEqual(STATS_C1);
      expect(dockerState.statsError).toBeNull();
    });

    it('stops polling on a terminal failure (container gone or not running)', async () => {
      mockStats.mockRejectedValue(new Error(`Error: No such container: ${C1.id}`));
      dockerState.containers = [C1];
      dockerState.openDetail(C1.id);
      dockerState.beginStats();
      await tick(0);

      expect(dockerState.statsError).toContain('No such container');
      await tick(STATS_POLL_INTERVAL_MS * 5);
      expect(mockStats).toHaveBeenCalledTimes(1);

      // Re-entering the same container is allowed to try again.
      dockerState.closeDetail();
      dockerState.openDetail(C1.id);
      dockerState.beginStats();
      await tick(0);
      expect(mockStats).toHaveBeenCalledTimes(2);
    });

    it('stops polling when the container is not running', async () => {
      mockStats.mockRejectedValue(new Error('Error: container is not running'));
      dockerState.containers = [C1];
      dockerState.openDetail(C1.id);
      dockerState.beginStats();
      await tick(0);
      await tick(STATS_POLL_INTERVAL_MS * 3);
      expect(mockStats).toHaveBeenCalledTimes(1);
    });

    it('pauseStats halts sampling and preserves the last snapshot', async () => {
      dockerState.containers = [C1];
      dockerState.openDetail(C1.id);
      dockerState.beginStats();
      await tick(0);
      expect(dockerState.stats).toEqual(STATS_C1);

      dockerState.pauseStats();
      await tick(STATS_POLL_INTERVAL_MS * 5);
      expect(mockStats).toHaveBeenCalledTimes(1);
      // The snapshot survives the pause so a resume does not flicker empty.
      expect(dockerState.stats).toEqual(STATS_C1);
    });

    it('beginStats resumes after pauseStats without clearing the snapshot', async () => {
      dockerState.containers = [C1];
      dockerState.openDetail(C1.id);
      dockerState.beginStats();
      await tick(0);
      dockerState.pauseStats();
      dockerState.beginStats();
      await tick(0);
      expect(mockStats).toHaveBeenCalledTimes(2);
      expect(dockerState.stats).toEqual(STATS_C1);
    });

    it('closeDetail stops polling', async () => {
      dockerState.containers = [C1];
      dockerState.openDetail(C1.id);
      dockerState.beginStats();
      await tick(0);
      dockerState.closeDetail();
      await tick(STATS_POLL_INTERVAL_MS * 5);
      expect(mockStats).toHaveBeenCalledTimes(1);
      expect(dockerState.detailId).toBeNull();
    });

    it('reset stops polling and clears all detail state', async () => {
      dockerState.containers = [C1];
      dockerState.openDetail(C1.id);
      dockerState.beginStats();
      await tick(0);
      dockerState.captureListScroll(64);

      dockerState.reset();

      expect(dockerState.detailId).toBeNull();
      expect(dockerState.stats).toBeNull();
      expect(dockerState.statsError).toBeNull();
      expect(dockerState.listScrollTop).toBeNull();
      await tick(STATS_POLL_INTERVAL_MS * 5);
      expect(mockStats).toHaveBeenCalledTimes(1);
    });
  });

  // ── reset ─────────────────────────────────────────────────────────────

  it('reset clears all state', () => {
    dockerState.status = STATUS_OK;
    dockerState.containers = [C1];
    dockerState.selectedId = C1.id;
    dockerState.openDetail(C1.id);
    dockerState.logsById = { [C1.id]: { containerId: C1.id, text: 'x', truncated: false } };
    dockerState.stats = STATS_C1;
    dockerState.loadError = 'boom';
    dockerState.captureListScroll(32);

    dockerState.reset();

    expect(dockerState.status).toBeNull();
    expect(dockerState.containers).toEqual([]);
    expect(dockerState.selectedId).toBeNull();
    expect(dockerState.detailId).toBeNull();
    expect(dockerState.logsById).toEqual({});
    expect(dockerState.stats).toBeNull();
    expect(dockerState.loadError).toBeNull();
    expect(dockerState.listScrollTop).toBeNull();
  });

  it('reset invalidates in-flight requests', async () => {
    const pending = deferred<DockerStatus>();
    mockStatus.mockReturnValueOnce(pending.promise);
    const p = dockerState.load();

    dockerState.reset();
    pending.resolve(STATUS_OK);
    await p;

    expect(dockerState.status).toBeNull();
    expect(dockerState.containers).toEqual([]);
  });
});
