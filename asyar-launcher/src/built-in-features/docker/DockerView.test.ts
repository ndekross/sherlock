/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent } from '@testing-library/svelte';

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

// Spy on the scroll helpers instead of exercising real geometry: jsdom has
// no layout, and the assertions care about which display index is targeted.
vi.mock('../../lib/listScroll', () => ({
  findScrollContainer: vi.fn(() => null),
  scrollSelectedIntoView: vi.fn(),
  resetListScroll: vi.fn(),
}));

import DockerView from './DockerView.svelte';
import { dockerState } from './state.svelte';
import { scrollSelectedIntoView } from '../../lib/listScroll';

const C1 = {
  id: 'a3f8c1d2e4b5a6c7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901234567890',
  names: ['web-1', 'api-gateway'],
  image: 'nginx:1.27',
  state: 'running',
  status: 'Up 2 hours',
  ports: ['0.0.0.0:8080->80/tcp'],
  project: null,
};

const C2 = {
  id: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  names: ['cache'],
  image: 'redis:7',
  state: 'exited',
  status: 'Exited (0) 2 days ago',
  ports: [],
  project: null,
};

/** Compose-managed fixtures. With raw order [C1, P_BETA, P_ALPHA] the
 *  display order is [P_ALPHA(0), P_BETA(1), C1(2)]: projects alphabetical,
 *  standalone last. */
const P_ALPHA = {
  id: '1111111111111111111111111111111111111111111111111111111111111111',
  names: ['alpha-db-1'],
  image: 'postgres:16',
  state: 'running',
  status: 'Up 3 hours',
  ports: [],
  project: 'alpha',
};

const P_BETA = {
  id: '2222222222222222222222222222222222222222222222222222222222222222',
  names: ['beta-web-1'],
  image: 'node:22',
  state: 'running',
  status: 'Up 1 hour',
  ports: [],
  project: 'beta',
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

const mockNavigateView = vi.fn();

// Drill-down navigates through the viewManager directly (snippets precedent
// for `searchable: false` child views); the real manager is out of scope.
vi.mock('../../services/extension/viewManager.svelte', () => ({
  viewManager: {
    navigateToView: (path: string, options?: any) => mockNavigateView(path, options),
  },
}));

const extensionManager = {
  setActiveViewActionLabel: vi.fn(),
};

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Let one animation frame pass so the scroll-into-view effect's rAF fires.
 *  A frame registered here runs after the effect's earlier-registered frame. */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 0);
    }
  });
}

function lastActionLabel(): string | null {
  const calls = (extensionManager.setActiveViewActionLabel as any).mock.calls;
  return calls.length === 0 ? null : (calls[calls.length - 1][0] ?? null);
}

describe('DockerView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dockerState.reset();
    mockStatus.mockResolvedValue(STATUS_OK);
    mockList.mockResolvedValue([]);
    mockLogs.mockResolvedValue({ containerId: C1.id, text: '', truncated: false });
    mockStats.mockResolvedValue({ containerId: C1.id });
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
    // A first click only selects — it must not open the detail view.
    expect(dockerState.detailId).toBeNull();
    expect(mockNavigateView).not.toHaveBeenCalled();
  });

  it('clicking the selected row opens the detail view for it', async () => {
    mockList.mockResolvedValue([C1, C2]);
    const { getByText } = render(DockerView, { props: { extensionManager } });
    await flush();

    // C1 is selected (first visible row); clicking it again drills down.
    fireEvent.click(getByText('web-1'));
    expect(dockerState.detailId).toBe(C1.id);
    expect(mockNavigateView).toHaveBeenCalledWith('docker/DetailView', {
      searchable: false,
    });
  });

  it('drill-down click on a grouped row opens that container', async () => {
    mockList.mockResolvedValue([C1, P_BETA, P_ALPHA]);
    const { getByText } = render(DockerView, { props: { extensionManager } });
    await flush();

    dockerState.select(P_BETA.id);
    await flush();
    fireEvent.click(getByText('beta-web-1'));
    expect(dockerState.detailId).toBe(P_BETA.id);
    expect(mockNavigateView).toHaveBeenCalledTimes(1);
  });

  // ── compose grouping ───────────────────────────────────────────────────

  it('groups containers under compose project headers, standalone section last', async () => {
    // Scrambled raw order on purpose: the display must be section-sorted.
    mockList.mockResolvedValue([C1, P_BETA, P_ALPHA]);
    const { container, getByText } = render(DockerView, { props: { extensionManager } });
    await flush();

    const headers = Array.from(container.querySelectorAll('.list-section')).map(
      (el) => el.textContent,
    );
    expect(headers).toEqual(['alpha', 'beta', 'features.docker.standalone_section']);

    expect(getByText('alpha-db-1')).toBeTruthy();
    expect(getByText('beta-web-1')).toBeTruthy();
    expect(getByText('web-1')).toBeTruthy();
  });

  it('shows no section header when every container is standalone', async () => {
    mockList.mockResolvedValue([C1, C2]);
    const { container } = render(DockerView, { props: { extensionManager } });
    await flush();

    // With no Compose projects there is nothing to distinguish the standalone
    // group from, so the list stays header-free (the pre-grouping look).
    expect(container.querySelector('.list-section')).toBeNull();
  });

  it('numbers rows by display order across groups for scroll targeting', async () => {
    mockList.mockResolvedValue([C1, P_BETA, P_ALPHA]);
    const { container } = render(DockerView, { props: { extensionManager } });
    await flush();

    const indices = Array.from(container.querySelectorAll('[data-index]')).map((el) =>
      el.getAttribute('data-index'),
    );
    expect(indices).toEqual(['0', '1', '2']);
    // Index 0 is the first visible row: alpha's container, because projects
    // sort before the standalone section regardless of listing order.
    expect(container.querySelector('[data-index="0"]')?.textContent).toContain('alpha-db-1');
  });

  it('section headers are not selectable rows', async () => {
    mockList.mockResolvedValue([C1, P_BETA, P_ALPHA]);
    const { container } = render(DockerView, { props: { extensionManager } });
    await flush();

    dockerState.select(C1.id);
    const header = container.querySelector('.list-section');
    expect(header).toBeTruthy();
    expect(header!.hasAttribute('data-index')).toBe(false);

    fireEvent.click(header!);
    expect(dockerState.selectedId).toBe(C1.id);
  });

  it('scrolls the selected row into view by its display index', async () => {
    mockList.mockResolvedValue([C1, P_BETA, P_ALPHA]);
    render(DockerView, { props: { extensionManager } });
    await flush();
    await nextFrame();

    // Initial selection is the first visible row (alpha's container).
    expect(scrollSelectedIntoView).toHaveBeenCalledWith(expect.anything(), 0);

    dockerState.select(P_BETA.id);
    await flush();
    await nextFrame();
    expect(scrollSelectedIntoView).toHaveBeenLastCalledWith(expect.anything(), 1);
  });

  // ── scroll position across drill-down ─────────────────────────────────

  it('restores the captured scroll offset when returning from the detail view', async () => {
    mockList.mockResolvedValue([C1, P_BETA, P_ALPHA]);
    // Simulate the offset captured when the detail view covered this one.
    dockerState.captureListScroll(123);
    const { container } = render(DockerView, { props: { extensionManager } });
    await flush();
    await nextFrame();

    const list = container.querySelector('.list') as HTMLElement;
    expect(list.scrollTop).toBe(123);
  });

  it('does not restore a scroll offset on a fresh entry', async () => {
    mockList.mockResolvedValue([C1, P_BETA, P_ALPHA]);
    const { container } = render(DockerView, { props: { extensionManager } });
    await flush();
    await nextFrame();

    const list = container.querySelector('.list') as HTMLElement;
    expect(list.scrollTop).toBe(0);
  });

  it('captures the scroll offset when the detail view covers the list', async () => {
    mockList.mockResolvedValue([C1, P_BETA, P_ALPHA]);
    const { container, unmount } = render(DockerView, { props: { extensionManager } });
    await flush();

    const list = container.querySelector('.list') as HTMLElement;
    list.scrollTop = 64;
    // Drill-down: the selected row's detail view opens and covers this list —
    // the offset must be captured for the return trip.
    dockerState.openDetail(dockerState.selectedId!);
    unmount();
    expect(dockerState.listScrollTop).toBe(64);
  });

  it('does not capture a scroll offset on a plain teardown', async () => {
    mockList.mockResolvedValue([C1]);
    const { container, unmount } = render(DockerView, { props: { extensionManager } });
    await flush();

    const list = container.querySelector('.list') as HTMLElement;
    list.scrollTop = 64;
    // No detail view opened: the user left Docker entirely. A captured offset
    // here would be stale state that pre-scrolls the next fresh entry.
    unmount();
    expect(dockerState.listScrollTop).toBeNull();
  });

  // ── primary action label ───────────────────────────────────────────────

  it('labels the primary action as opening the detail view, not stopping', async () => {
    mockList.mockResolvedValue([C1]);
    render(DockerView, { props: { extensionManager } });
    await flush();

    // Enter opens the selected container's detail view — the label must say
    // so instead of the misleading "Stop Container" (stopping is ⌘K-only).
    expect(lastActionLabel()).toBe('features.docker.open_detail');
  });

  it('has no primary action label when the list is empty', async () => {
    mockList.mockResolvedValue([]);
    render(DockerView, { props: { extensionManager } });
    await flush();

    expect(lastActionLabel()).toBeNull();
  });
});
