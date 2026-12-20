/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent } from '@testing-library/svelte';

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

vi.mock('../../services/i18n', () => ({
  t: (key: string) => key,
}));

vi.mock('../../services/action/actionService.svelte', () => ({
  actionService: { registerAction: vi.fn(), unregisterAction: vi.fn() },
}));

vi.mock('../../services/feedback/feedbackService.svelte', () => ({
  feedbackService: { showHUD: vi.fn(), report: vi.fn(), confirmAlert: vi.fn() },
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

import DockerView from './DockerView.svelte';
import { dockerState } from './state.svelte';

const C1 = {
  id: 'a3f8c1d2e4b5a6c7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901234567890',
  names: ['web-1', 'api-gateway'],
  image: 'nginx:1.27',
  state: 'running',
  status: 'Up 2 hours',
  ports: ['0.0.0.0:8080->80/tcp'],
};

const C2 = {
  id: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  names: ['cache'],
  image: 'redis:7',
  state: 'exited',
  status: 'Exited (0) 2 days ago',
  ports: [],
};

const STATUS_OK = {
  cliFound: true,
  cliPath: '/usr/local/bin/docker',
  daemonReachable: true,
  error: null,
};

const STATUS_NO_CLI = {
  cliFound: false,
  cliPath: null,
  daemonReachable: false,
  error: 'Docker CLI not found.',
};

const STATUS_DAEMON_OFF = {
  cliFound: true,
  cliPath: '/usr/local/bin/docker',
  daemonReachable: false,
  error: 'Cannot connect to the Docker daemon',
};

const extensionManager = { setActiveViewActionLabel: vi.fn() };

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('DockerView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dockerState.reset();
    mockStatus.mockResolvedValue(STATUS_OK);
    mockList.mockResolvedValue([]);
    mockLogs.mockResolvedValue({ containerId: C1.id, text: '', truncated: false });
  });

  it('renders one row per container with name, image, status, and ports', async () => {
    mockList.mockResolvedValue([C1, C2]);
    const { getByText } = render(DockerView, { props: { extensionManager } });
    await flush();

    expect(getByText('web-1')).toBeTruthy();
    expect(getByText(/nginx:1\.27/)).toBeTruthy();
    expect(getByText('Up 2 hours')).toBeTruthy();
    expect(getByText(/0\.0\.0\.0:8080->80\/tcp/)).toBeTruthy();

    expect(getByText('cache')).toBeTruthy();
    expect(getByText(/redis:7/)).toBeTruthy();
    expect(getByText('Exited (0) 2 days ago')).toBeTruthy();
  });

  it('shows the loading state while the first load is in flight', async () => {
    let resolveStatus: (value: typeof STATUS_OK) => void = () => {};
    mockStatus.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStatus = resolve;
      }),
    );

    const { getByText } = render(DockerView, { props: { extensionManager } });
    await flush();
    expect(getByText('common.loading')).toBeTruthy();

    resolveStatus(STATUS_OK);
    await flush();
  });

  it('shows the CLI-missing banner when the docker binary is not found', async () => {
    mockStatus.mockResolvedValue(STATUS_NO_CLI);
    const { getByText } = render(DockerView, { props: { extensionManager } });
    await flush();

    expect(getByText('features.docker.cli_missing')).toBeTruthy();
    expect(mockList).not.toHaveBeenCalled();
  });

  it('shows the daemon-offline banner when the daemon does not answer', async () => {
    mockStatus.mockResolvedValue(STATUS_DAEMON_OFF);
    const { getByText } = render(DockerView, { props: { extensionManager } });
    await flush();

    expect(getByText('features.docker.daemon_offline')).toBeTruthy();
    expect(mockList).not.toHaveBeenCalled();
  });

  it('shows the empty state when the daemon reports no containers', async () => {
    mockList.mockResolvedValue([]);
    const { getByText } = render(DockerView, { props: { extensionManager } });
    await flush();

    expect(getByText('features.docker.no_containers')).toBeTruthy();
  });

  it('shows the load-failed state when listing fails', async () => {
    mockList.mockRejectedValue(new Error('daemon exploded'));
    const { getByText } = render(DockerView, { props: { extensionManager } });
    await flush();

    expect(getByText('features.docker.load_failed')).toBeTruthy();
    expect(getByText('daemon exploded')).toBeTruthy();
  });

  it('selects a container when its row is clicked', async () => {
    mockList.mockResolvedValue([C1, C2]);
    const { getByText } = render(DockerView, { props: { extensionManager } });
    await flush();

    expect(dockerState.selectedId).toBe(C1.id);

    fireEvent.click(getByText('cache'));
    expect(dockerState.selectedId).toBe(C2.id);
  });

  it('renders the expanded log tail for the expanded container', async () => {
    mockList.mockResolvedValue([C1, C2]);
    mockLogs.mockResolvedValue({ containerId: C1.id, text: 'hello from logs', truncated: false });

    const { getByText, queryByText } = render(DockerView, { props: { extensionManager } });
    await flush();

    dockerState.toggleLogs(C1.id);
    await flush();

    expect(getByText('hello from logs')).toBeTruthy();
    expect(queryByText('features.docker.logs_truncated')).toBeNull();
  });

  it('shows a truncation notice when the log tail was capped', async () => {
    mockList.mockResolvedValue([C1]);
    mockLogs.mockResolvedValue({ containerId: C1.id, text: 'partial', truncated: true });

    const { getByText } = render(DockerView, { props: { extensionManager } });
    await flush();

    dockerState.toggleLogs(C1.id);
    await flush();

    expect(getByText('features.docker.logs_truncated')).toBeTruthy();
  });

  it('shows a log error inside the expanded panel', async () => {
    mockList.mockResolvedValue([C1]);
    mockLogs.mockRejectedValue(new Error('no logs available'));

    const { getByText } = render(DockerView, { props: { extensionManager } });
    await flush();

    dockerState.toggleLogs(C1.id);
    await flush();

    expect(getByText('no logs available')).toBeTruthy();
  });

  it('shows a spinner while a log tail is loading', async () => {
    mockList.mockResolvedValue([C1]);
    mockLogs.mockReturnValueOnce(new Promise(() => {})); // never settles

    const { container } = render(DockerView, { props: { extensionManager } });
    await flush();

    dockerState.toggleLogs(C1.id);
    await flush();

    expect(dockerState.logsLoadingId).toBe(C1.id);
    expect(container.querySelector('.log-loading')).toBeTruthy();
  });
});
