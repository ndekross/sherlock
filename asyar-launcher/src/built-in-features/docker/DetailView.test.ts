/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent } from '@testing-library/svelte';

const mockStatus = vi.fn();
const mockList = vi.fn();
const mockLogs = vi.fn();
const mockStats = vi.fn();
const mockStop = vi.fn();
const mockOpenDesktop = vi.fn();
const mockGoBack = vi.fn();

/** Bridge-event handlers captured per event name, so tests can fire
 *  launcher hide/show exactly like the backend does. */
const bridgeHandlers = new Map<string, (event: { payload: unknown }) => void>();

vi.mock('../../lib/ipc/dockerCommands', () => ({
  dockerStatus: () => mockStatus(),
  dockerListContainers: () => mockList(),
  dockerLogs: (id: string) => mockLogs(id),
  dockerStats: (id: string) => mockStats(id),
  dockerStopContainer: (id: string) => mockStop(id),
  dockerOpenDesktop: () => mockOpenDesktop(),
}));

vi.mock('../../services/i18n', () => ({
  t: (key: string) => key,
}));

vi.mock('../../services/extension/viewManager.svelte', () => ({
  viewManager: {
    goBack: () => mockGoBack(),
  },
}));

vi.mock('../../lib/ipc/bridgeEvents', () => ({
  appListen: vi.fn(async (event: string, cb: (e: { payload: unknown }) => void) => {
    bridgeHandlers.set(event, cb);
    return () => bridgeHandlers.delete(event);
  }),
}));

vi.mock('../../services/log/logService', () => ({
  logService: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
  transformCallback: vi.fn(() => 0),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
  emit: vi.fn().mockResolvedValue(undefined),
}));

import DetailView from './DetailView.svelte';
import { dockerState, STATS_POLL_INTERVAL_MS } from './state.svelte';
import type { DockerContainer, DockerStats } from '../../bindings';

const C1: DockerContainer = {
  id: 'a3f8c1d2e4b5a6c7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901234567890',
  names: ['web-1', 'api-gateway'],
  image: 'nginx:1.27',
  state: 'running',
  status: 'Up 2 hours',
  ports: ['0.0.0.0:8080->80/tcp'],
  project: 'alpha',
};

const STATS_FULL: DockerStats = {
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

function seedDetail(stats?: DockerStats | null): void {
  dockerState.containers = [C1];
  dockerState.select(C1.id);
  dockerState.openDetail(C1.id);
  if (stats !== undefined && stats !== null) dockerState.stats = stats;
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('DetailView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bridgeHandlers.clear();
    dockerState.reset();
    mockStatus.mockResolvedValue({
      cliFound: true,
      cliPath: '/usr/local/bin/docker',
      daemonReachable: true,
      error: null,
    });
    mockList.mockResolvedValue([C1]);
    mockLogs.mockResolvedValue({ containerId: C1.id, text: '', truncated: false });
    mockStats.mockResolvedValue(STATS_FULL);
  });

  afterEach(() => {
    dockerState.reset();
  });

  // ── identity ──────────────────────────────────────────────────────────

  it('shows the container name, image, status, and full id', async () => {
    seedDetail();
    const { getByText } = render(DetailView, { props: {} });
    await flush();

    expect(getByText('web-1')).toBeTruthy();
    expect(getByText(/nginx:1\.27/)).toBeTruthy();
    expect(getByText('Up 2 hours')).toBeTruthy();
    expect(getByText(C1.id)).toBeTruthy();
  });

  it('the back button returns to the list view', async () => {
    seedDetail();
    const { container } = render(DetailView, { props: {} });
    await flush();

    const back = container.querySelector('.detail-back');
    expect(back).toBeTruthy();
    await fireEvent.click(back!);
    expect(mockGoBack).toHaveBeenCalledOnce();
  });

  it('shows a graceful empty state when the detail container is gone', async () => {
    dockerState.containers = [];
    dockerState.detailId = C1.id; // container left the listing
    const { getByText } = render(DetailView, { props: {} });
    await flush();

    expect(getByText('features.docker.detail_missing')).toBeTruthy();
  });

  // ── logs ───────────────────────────────────────────────────────────────

  it('loads the log tail on mount', async () => {
    seedDetail();
    mockLogs.mockResolvedValue({ containerId: C1.id, text: 'hello from logs', truncated: false });
    const { getByText } = render(DetailView, { props: {} });
    await flush();

    expect(mockLogs).toHaveBeenCalledWith(C1.id);
    expect(getByText('hello from logs')).toBeTruthy();
  });

  it('reuses the cached log tail on re-entry without refetching', async () => {
    seedDetail();
    dockerState.logsById = {
      [C1.id]: { containerId: C1.id, text: 'cached tail', truncated: false },
    };
    const { getByText } = render(DetailView, { props: {} });
    await flush();

    expect(mockLogs).not.toHaveBeenCalled();
    expect(getByText('cached tail')).toBeTruthy();
  });

  it('shows a truncation notice when the log tail was capped', async () => {
    seedDetail();
    mockLogs.mockResolvedValue({ containerId: C1.id, text: 'partial', truncated: true });
    const { getByText } = render(DetailView, { props: {} });
    await flush();

    expect(getByText('features.docker.logs_truncated')).toBeTruthy();
  });

  it('shows the log error when fetching fails', async () => {
    seedDetail();
    mockLogs.mockRejectedValue(new Error('no logs available'));
    const { getByText } = render(DetailView, { props: {} });
    await flush();

    expect(getByText('no logs available')).toBeTruthy();
  });

  it('shows a loading state while the log tail is in flight', async () => {
    seedDetail();
    mockLogs.mockReturnValueOnce(new Promise(() => {})); // never settles
    const { container } = render(DetailView, { props: {} });
    await flush();

    expect(dockerState.logsLoadingId).toBe(C1.id);
    expect(container.querySelector('.log-loading')).toBeTruthy();
  });

  it('the refresh button refetches the log tail', async () => {
    seedDetail();
    mockLogs.mockResolvedValue({ containerId: C1.id, text: 'first', truncated: false });
    const { container, getByText } = render(DetailView, { props: {} });
    await flush();
    expect(getByText('first')).toBeTruthy();

    mockLogs.mockResolvedValue({ containerId: C1.id, text: 'second', truncated: false });
    const refresh = container.querySelector('.log-refresh');
    expect(refresh).toBeTruthy();
    await fireEvent.click(refresh!);
    await flush();

    expect(mockLogs).toHaveBeenCalledTimes(2);
    expect(getByText('second')).toBeTruthy();
  });

  // ── stats ─────────────────────────────────────────────────────────────

  describe('live utilization', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function tick(ms = 0): Promise<void> {
      await vi.advanceTimersByTimeAsync(ms);
    }

    it('starts sampling on mount and renders CPU, memory, network, and block I/O', async () => {
      seedDetail();
      const { getByText } = render(DetailView, { props: {} });
      await tick(0);

      expect(mockStats).toHaveBeenCalledWith(C1.id);
      expect(getByText('2.50%')).toBeTruthy();
      expect(getByText('256MiB / 7.77GiB')).toBeTruthy();
      expect(getByText('3.21%')).toBeTruthy();
      expect(getByText('1.1kB')).toBeTruthy();
      expect(getByText('500B')).toBeTruthy();
      expect(getByText('1.05MB')).toBeTruthy();
      expect(getByText('0B')).toBeTruthy();
    });

    it('keeps sampling on the interval while mounted', async () => {
      seedDetail();
      render(DetailView, { props: {} });
      await tick(0);
      expect(mockStats).toHaveBeenCalledTimes(1);

      await tick(STATS_POLL_INTERVAL_MS);
      expect(mockStats).toHaveBeenCalledTimes(2);
    });

    it('stops sampling when the view unmounts', async () => {
      seedDetail();
      const { unmount } = render(DetailView, { props: {} });
      await tick(0);
      expect(mockStats).toHaveBeenCalledTimes(1);

      unmount();
      await tick(STATS_POLL_INTERVAL_MS * 5);
      expect(mockStats).toHaveBeenCalledTimes(1);
    });

    it('pauses sampling while the launcher is hidden and resumes on show', async () => {
      seedDetail();
      render(DetailView, { props: {} });
      await tick(0);
      expect(mockStats).toHaveBeenCalledTimes(1);
      expect(bridgeHandlers.has('asyar:launcher-did-hide')).toBe(true);
      expect(bridgeHandlers.has('asyar:launcher-did-show')).toBe(true);

      // Hide: the interval must not fire another sample.
      bridgeHandlers.get('asyar:launcher-did-hide')!({ payload: undefined });
      await tick(STATS_POLL_INTERVAL_MS * 5);
      expect(mockStats).toHaveBeenCalledTimes(1);

      // Show: sampling resumes immediately.
      bridgeHandlers.get('asyar:launcher-did-show')!({ payload: undefined });
      await tick(0);
      expect(mockStats).toHaveBeenCalledTimes(2);
    });

    it('renders gracefully when the platform omits block I/O', async () => {
      mockStats.mockResolvedValue({
        ...STATS_FULL,
        blockRead: null,
        blockWrite: null,
        networkRx: null,
        networkTx: null,
      });
      seedDetail();
      const { getByText, queryByText } = render(DetailView, { props: {} });
      await tick(0);

      // CPU and memory still render; the missing pairs simply do not appear.
      expect(getByText('2.50%')).toBeTruthy();
      expect(queryByText('features.docker.stats_block')).toBeNull();
      expect(queryByText('features.docker.stats_network')).toBeNull();
    });

    it('shows the stats error while keeping the panel usable', async () => {
      seedDetail();
      mockStats.mockRejectedValue(new Error('Cannot connect to the Docker daemon'));
      const { getByText } = render(DetailView, { props: {} });
      await tick(0);

      expect(getByText('Cannot connect to the Docker daemon')).toBeTruthy();
      // The log tail is independent of stats: it still loads.
      expect(mockLogs).toHaveBeenCalledWith(C1.id);
    });

    it('waits for the first sample without showing zeros', async () => {
      const pending = new Promise<DockerStats>(() => {});
      mockStats.mockReturnValueOnce(pending);
      seedDetail();
      const { getByText, queryByText } = render(DetailView, { props: {} });
      await tick(0);

      expect(getByText('features.docker.stats_pending')).toBeTruthy();
      expect(queryByText('2.50%')).toBeNull();
    });
  });
});
