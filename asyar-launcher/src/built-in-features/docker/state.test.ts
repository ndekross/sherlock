/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockStatus = vi.fn();
const mockList = vi.fn();
const mockLogs = vi.fn();
const mockStop = vi.fn();
const mockOpenDesktop = vi.fn();

vi.mock('../../lib/ipc/dockerCommands', () => ({
  dockerStatus: () => mockStatus(),
  dockerListContainers: () => mockList(),
  dockerLogs: (id: string) => mockLogs(id),
  dockerStopContainer: (id: string) => mockStop(id),
  dockerOpenDesktop: () => mockOpenDesktop(),
}));

import { dockerState } from './state.svelte';
import type { DockerContainer, DockerStatus } from '../../bindings';

const C1: DockerContainer = {
  id: 'a3f8c1d2e4b5a6c7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901234567890',
  names: ['web-1', 'api-gateway'],
  image: 'nginx:1.27',
  state: 'running',
  status: 'Up 2 hours',
  ports: ['0.0.0.0:8080->80/tcp'],
};

const C2: DockerContainer = {
  id: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  names: ['cache'],
  image: 'redis:7',
  state: 'exited',
  status: 'Exited (0) 2 days ago',
  ports: [],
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

  // ── logs ──────────────────────────────────────────────────────────────

  it('toggleLogs expands and loads on first expand, caches on re-expand', async () => {
    mockLogs.mockResolvedValue({ containerId: C1.id, text: 'hello\n', truncated: false });

    dockerState.toggleLogs(C1.id);
    expect(dockerState.expandedId).toBe(C1.id);
    await flush();
    expect(mockLogs).toHaveBeenCalledTimes(1);
    expect(mockLogs).toHaveBeenCalledWith(C1.id);
    expect(dockerState.logsById[C1.id].text).toBe('hello\n');
    expect(dockerState.logsLoadingId).toBeNull();

    dockerState.toggleLogs(C1.id);
    expect(dockerState.expandedId).toBeNull();

    dockerState.toggleLogs(C1.id);
    await flush();
    expect(mockLogs).toHaveBeenCalledTimes(1);
    expect(dockerState.expandedId).toBe(C1.id);
  });

  it('toggleLogs switches the expansion to another container', async () => {
    dockerState.toggleLogs(C1.id);
    await flush();
    dockerState.toggleLogs(C2.id);
    expect(dockerState.expandedId).toBe(C2.id);
    await flush();
    expect(mockLogs).toHaveBeenLastCalledWith(C2.id);
  });

  it('loadLogs captures failures as logsError', async () => {
    mockLogs.mockRejectedValue(new Error('no such container'));
    dockerState.toggleLogs(C1.id);
    await flush();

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

  it('refreshes expanded logs and drops them when the container disappears', async () => {
    mockList.mockResolvedValue([C1]);
    await dockerState.load();
    dockerState.toggleLogs(C1.id);
    await flush();
    mockLogs.mockResolvedValue({ containerId: C1.id, text: 'new', truncated: false });
    await dockerState.load();
    expect(dockerState.logsById[C1.id].text).toBe('new');
    mockList.mockResolvedValue([]);
    await dockerState.load();
    expect(dockerState.expandedId).toBeNull();
    expect(dockerState.logsById).toEqual({});
    expect(mockLogs).toHaveBeenCalledTimes(2);
  });

  it('isolates both settled and pending errors when returning to cached logs', async () => {
    dockerState.toggleLogs(C1.id);
    await flush();
    mockLogs.mockRejectedValueOnce(new Error('other'));
    dockerState.toggleLogs(C2.id);
    await flush();
    dockerState.toggleLogs(C1.id);
    expect(dockerState.logsError).toBeNull();
    const pending = deferred<never>();
    mockLogs.mockReturnValueOnce(pending.promise);
    dockerState.toggleLogs(C2.id);
    dockerState.toggleLogs(C1.id);
    pending.reject(new Error('late'));
    await flush();
    expect(dockerState.logsError).toBeNull();
    expect(dockerState.logsLoadingId).toBeNull();
    expect(mockLogs).toHaveBeenCalledTimes(3);
  });

  it('discards pending logs after going offline and clears obsolete status on probe failure', async () => {
    const pending = deferred<never>();
    mockLogs.mockReturnValueOnce(pending.promise);
    dockerState.toggleLogs(C1.id);
    mockStatus.mockResolvedValueOnce(STATUS_DAEMON_OFF);
    await dockerState.load();
    pending.reject(new Error('late'));
    await flush();
    expect(dockerState.logsError).toBeNull();
    expect(dockerState.expandedId).toBeNull();
    mockStatus.mockRejectedValueOnce(new Error('probe'));
    await dockerState.load();
    expect(dockerState.status).toBeNull();
    expect(dockerState.loadError).toBe('probe');
  });

  // ── reset ─────────────────────────────────────────────────────────────

  it('reset clears all state', () => {
    dockerState.status = STATUS_OK;
    dockerState.containers = [C1];
    dockerState.selectedId = C1.id;
    dockerState.expandedId = C1.id;
    dockerState.logsById = { [C1.id]: { containerId: C1.id, text: 'x', truncated: false } };
    dockerState.loadError = 'boom';

    dockerState.reset();

    expect(dockerState.status).toBeNull();
    expect(dockerState.containers).toEqual([]);
    expect(dockerState.selectedId).toBeNull();
    expect(dockerState.expandedId).toBeNull();
    expect(dockerState.logsById).toEqual({});
    expect(dockerState.loadError).toBeNull();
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
