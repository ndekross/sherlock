/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockNavigate = vi.fn();
const mockRegisterAction = vi.fn();
const mockUnregisterAction = vi.fn();
const mockShowHUD = vi.fn();
const mockReport = vi.fn();
const mockConfirmAlert = vi.fn();
const mockSetFocusLock = vi.fn();
const mockOpenDesktop = vi.fn();
const mockStopContainer = vi.fn();
const mockStatus = vi.fn();
const mockList = vi.fn();
const mockLogs = vi.fn();
const mockStats = vi.fn();
const mockIsViewInStack = vi.fn((_path: string): boolean => false);

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
  emit: vi.fn(),
}));

vi.mock('../../lib/ipc/dockerCommands', () => ({
  dockerStatus: () => mockStatus(),
  dockerListContainers: () => mockList(),
  dockerLogs: (id: string) => mockLogs(id),
  dockerStats: (id: string) => mockStats(id),
  dockerStopContainer: (id: string) => mockStopContainer(id),
  dockerOpenDesktop: () => mockOpenDesktop(),
}));

// Drill-down state retention hinges on whether the list view is still in the
// navigation stack; the real manager is out of scope here, so it is mocked.
vi.mock('../../services/extension/viewManager.svelte', () => ({
  viewManager: {
    isViewInStack: (path: string) => mockIsViewInStack(path),
    navigateToView: (path: string, options?: any) => mockNavigate(path, options),
  },
}));

vi.mock('../../lib/ipc/commands', () => ({
  setFocusLock: (locked: boolean) => mockSetFocusLock(locked),
}));

vi.mock('../../services/action/actionService.svelte', () => ({
  actionService: {
    registerAction: (a: any) => mockRegisterAction(a),
    unregisterAction: (id: string) => mockUnregisterAction(id),
  },
}));

vi.mock('../../services/feedback/feedbackService.svelte', () => ({
  feedbackService: {
    showHUD: (msg: string) => mockShowHUD(msg),
    report: (r: any) => mockReport(r),
    confirmAlert: (o: any) => mockConfirmAlert(o),
  },
}));

vi.mock('../../services/i18n', () => ({
  t: (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key} ${JSON.stringify(vars)}` : key,
}));

vi.mock('../../components/base/Modal.logic', () => ({
  isAnyModalOpen: vi.fn(() => false),
}));

vi.mock('../../services/log/logService', () => ({
  logService: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('./DockerView.svelte', () => ({ default: {} }));
vi.mock('./DetailView.svelte', () => ({ default: {} }));

import dockerExtension from './index';
import { dockerState } from './state.svelte';
import { ActionContext } from 'asyar-sdk/contracts';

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

/** Compose-managed fixtures for the grouped-navigation tests. Display
 *  order across these is [P_ALPHA, P_BETA, S1] (projects alphabetical,
 *  standalone last). */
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

const S1 = {
  id: '4444444444444444444444444444444444444444444444444444444444444444',
  names: ['redis-cache'],
  image: 'redis:7',
  state: 'running',
  status: 'Up 30 minutes',
  ports: [],
  project: null,
};

function groupedContainers() {
  // Scrambled raw order on purpose: the display order is section-sorted.
  dockerState.containers = [S1, P_BETA, P_ALPHA] as any;
}

/** Dispatch a keydown from a focused input, mimicking the real production
 *  path: the launcher search input stays focused in built-in views (the
 *  manifest is `searchable`). `hostListener` simulates SearchHeader's own
 *  keydown handler (which preventDefaults ArrowUp/ArrowDown and would
 *  otherwise leave the event `defaultPrevented` for downstream listeners).
 *  Returns the event and how many times the host listener saw it. */
function dispatchFromSearchInput(
  key: string,
  hostListener?: (event: KeyboardEvent) => void,
): { event: KeyboardEvent; hostSawKey: boolean } {
  const input = document.createElement('input');
  let hostSawKey = false;
  if (hostListener) {
    input.addEventListener('keydown', (event) => {
      hostSawKey = true;
      hostListener(event);
    });
  }
  document.body.append(input);
  input.focus();
  try {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    return { event, hostSawKey };
  } finally {
    input.remove();
  }
}

const fakeContext = {
  getService: (name: string) =>
    name === 'extensions' ? { navigateToView: mockNavigate } : undefined,
} as any;

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function stopAction(): any {
  return mockRegisterAction.mock.calls
    .map(([a]: any[]) => a)
    .find((a: any) => a.id === 'docker:stop-container');
}

function refreshAction(): any {
  return mockRegisterAction.mock.calls
    .map(([a]: any[]) => a)
    .find((a: any) => a.id === 'docker:refresh');
}

describe('DockerExtension', () => {
  let loadSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    dockerState.reset();
    mockStatus.mockResolvedValue({
      cliFound: true,
      cliPath: '/usr/local/bin/docker',
      daemonReachable: true,
      error: null,
    });
    mockList.mockResolvedValue([]);
    mockLogs.mockResolvedValue({ containerId: C1.id, text: '', truncated: false });
    mockStats.mockResolvedValue({ containerId: C1.id });
    mockSetFocusLock.mockResolvedValue(undefined);
    loadSpy = vi.spyOn(dockerState, 'load').mockResolvedValue(undefined);
    await dockerExtension.initialize(fakeContext);
  });

  afterEach(() => {
    loadSpy.mockRestore();
    dockerState.reset();
  });

  // ── command dispatch ──────────────────────────────────────────────────

  it('containers command navigates to the DockerView', async () => {
    const result = await dockerExtension.executeCommand('containers');
    expect(mockNavigate).toHaveBeenCalledWith('docker/DockerView');
    expect(result).toEqual({ type: 'view', viewPath: 'docker/DockerView' });
  });

  it('desktop command opens Docker Desktop and confirms with a HUD', async () => {
    mockOpenDesktop.mockResolvedValue(undefined);
    const result = await dockerExtension.executeCommand('desktop');
    expect(mockOpenDesktop).toHaveBeenCalledOnce();
    expect(mockShowHUD).toHaveBeenCalled();
    expect(result).toEqual({ type: 'no-view' });
  });

  it('desktop command reports an error when opening fails', async () => {
    mockOpenDesktop.mockRejectedValue(new Error('Docker Desktop is not installed'));
    const result = await dockerExtension.executeCommand('desktop');
    expect(mockReport).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' }));
    expect(mockShowHUD).not.toHaveBeenCalled();
    expect(result).toEqual({ type: 'no-view' });
  });

  it('unknown commands are ignored without navigating', async () => {
    const result = await dockerExtension.executeCommand('bogus-command');
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(result).toEqual({ type: 'no-view' });
  });

  // ── action registration ───────────────────────────────────────────────

  it('view activation registers the destructive stop action without a shortcut', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    const action = stopAction();

    expect(action).toBeDefined();
    expect(action.destructive).toBe(true);
    expect(action.confirmInExecute).toBe(true);
    expect(action.shortcut).toBeUndefined();
    expect(action.extensionId).toBe('docker');
    expect(action.context).toBe(ActionContext.EXTENSION_VIEW);
    expect(typeof action.execute).toBe('function');
  });

  it('view activation registers a user-accessible refresh action', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    const action = refreshAction();

    expect(action).toBeDefined();
    expect(action.destructive).toBeFalsy();
    expect(action.confirmInExecute).toBeFalsy();
    expect(action.extensionId).toBe('docker');
    expect(action.context).toBe(ActionContext.EXTENSION_VIEW);
    expect(typeof action.execute).toBe('function');
  });

  it('the refresh action reloads the container list', async () => {
    await dockerExtension.viewActivated('docker/DockerView');

    await refreshAction().execute();

    expect(loadSpy).toHaveBeenCalled();
    expect(mockConfirmAlert).not.toHaveBeenCalled();
  });

  it('view deactivation unregisters the action and resets state when the stack empties', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    dockerState.containers = [C1 as any];
    dockerState.select(C1.id);

    // isViewInStack defaults to false: the list view has left the stack.
    await dockerExtension.viewDeactivated('docker/DockerView');

    expect(mockUnregisterAction).toHaveBeenCalledWith('docker:stop-container');
    expect(mockUnregisterAction).toHaveBeenCalledWith('docker:refresh');
    expect(dockerState.containers).toEqual([]);
    expect(dockerState.selectedId).toBeNull();
  });

  it('drill-down keeps the list state when DockerView stays in the stack', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    dockerState.containers = [C1 as any];
    dockerState.select(C1.id);
    dockerState.openDetail(C1.id);

    // Pushing DetailView deactivates DockerView, but the list view is still
    // in the navigation stack — its state must survive the drill-down.
    mockIsViewInStack.mockReturnValueOnce(true);
    await dockerExtension.viewDeactivated('docker/DockerView');

    expect(dockerState.containers).toHaveLength(1);
    expect(dockerState.selectedId).toBe(C1.id);
    expect(dockerState.detailId).toBe(C1.id);
    expect(mockUnregisterAction).toHaveBeenCalledWith('docker:stop-container');
  });

  it('drill-down removes the list keyboard handler', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    dockerState.containers = [C1 as any, C2 as any];
    dockerState.select(C1.id);

    mockIsViewInStack.mockReturnValueOnce(true);
    await dockerExtension.viewDeactivated('docker/DockerView');

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
    await flush();
    expect(dockerState.selectedId).toBe(C1.id);
  });

  it('detail view activation leaves the list keyboard handler inert', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    dockerState.containers = [C1 as any, C2 as any];
    dockerState.select(C1.id);

    // Real drill-down sequence: the list view deactivates (handler removed),
    // then the detail view activates (child path — must not re-register it).
    mockIsViewInStack.mockReturnValueOnce(true);
    await dockerExtension.viewDeactivated('docker/DockerView');
    await dockerExtension.viewActivated('docker/DetailView');

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
    await flush();
    expect(dockerState.selectedId).toBe(C1.id);
  });

  it('detail view deactivation closes the detail and leaves list state alone', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    dockerState.containers = [C1 as any];
    dockerState.select(C1.id);
    dockerState.openDetail(C1.id);

    await dockerExtension.viewDeactivated('docker/DetailView');

    expect(dockerState.detailId).toBeNull();
    expect(dockerState.containers).toHaveLength(1);
    expect(dockerState.selectedId).toBe(C1.id);
    // The child path returns early: list actions and listener stay untouched.
    expect(mockUnregisterAction).not.toHaveBeenCalled();
  });

  // ── keyboard navigation ───────────────────────────────────────────────

  it('ArrowDown and ArrowUp move the selection with wrap', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    dockerState.containers = [C1 as any, C2 as any];
    dockerState.select(C1.id);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
    await flush();
    expect(dockerState.selectedId).toBe(C2.id);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
    await flush();
    expect(dockerState.selectedId).toBe(C1.id);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true }));
    await flush();
    expect(dockerState.selectedId).toBe(C2.id);
  });

  it('Enter opens the detail view of the selected container', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    dockerState.containers = [C1 as any];
    dockerState.select(C1.id);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    await flush();

    expect(dockerState.detailId).toBe(C1.id);
    expect(mockNavigate).toHaveBeenCalledWith('docker/DetailView', { searchable: false });
  });

  it('Enter with no selection is a no-op', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    dockerState.containers = [C1 as any];
    dockerState.select(null);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    await flush();

    expect(dockerState.detailId).toBeNull();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('keyboard navigation ignores modifier chords', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    dockerState.containers = [C1 as any, C2 as any];
    dockerState.select(C1.id);

    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', metaKey: true, cancelable: true }),
    );
    await flush();
    expect(dockerState.selectedId).toBe(C1.id);
  });

  it('keyboard navigation yields to the action popup', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    dockerState.containers = [C1 as any, C2 as any];
    dockerState.select(C1.id);

    const popup = document.createElement('div');
    popup.className = 'action-popup';
    document.body.appendChild(popup);

    try {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
      await flush();
      expect(dockerState.selectedId).toBe(C1.id);
    } finally {
      popup.remove();
    }
  });

  it('keyboard navigation is inert on an empty list', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    dockerState.containers = [];

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    await flush();

    expect(dockerState.selectedId).toBeNull();
    expect(dockerState.detailId).toBeNull();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('r refreshes the listing from the keyboard', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    dockerState.containers = [C1 as any];

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', cancelable: true }));
    await flush();

    expect(loadSpy).toHaveBeenCalled();
  });

  it('r refreshes even when the list is empty or errored', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    dockerState.containers = [];

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', cancelable: true }));
    await flush();

    expect(loadSpy).toHaveBeenCalled();
  });

  it.each(['input', 'textarea', 'select', 'div'])('leaves typing in %s alone', async (tag) => {
    await dockerExtension.viewActivated('docker/DockerView');
    const field = document.createElement(tag);
    if (tag === 'div') field.setAttribute('contenteditable', 'true');
    document.body.append(field);
    try {
      const event = new KeyboardEvent('keydown', { key: 'r', cancelable: true, bubbles: true });
      field.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(loadSpy).not.toHaveBeenCalled();
    } finally {
      field.remove();
    }
  });

  it('r leaves modifier chords to the shortcut dispatcher', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    dockerState.containers = [C1 as any];

    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'r', metaKey: true, cancelable: true }),
    );
    await flush();

    expect(loadSpy).not.toHaveBeenCalled();
  });

  it('r yields to the action popup', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    dockerState.containers = [C1 as any];

    const popup = document.createElement('div');
    popup.className = 'action-popup';
    document.body.appendChild(popup);

    try {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', cancelable: true }));
      await flush();
      expect(loadSpy).not.toHaveBeenCalled();
    } finally {
      popup.remove();
    }
  });

  // ── production keyboard path (launcher search input focused) ──────────
  //
  // The launcher search input stays focused while browsing built-in views
  // (manifest `searchable: true`). SearchHeader's keydown handler calls
  // preventDefault() on ArrowUp/ArrowDown, and Docker's listener used to
  // register in the bubble phase and bail on `defaultPrevented` — which is
  // exactly what broke ↑/↓ navigation in the Docker view. The fix registers
  // Docker in the capture phase (like notes/snippets) so it consumes the
  // keys before the input handler can see them.

  it('ArrowDown and ArrowUp navigate even when the launcher search input is focused', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    groupedContainers();
    dockerState.select(P_ALPHA.id);

    const down = dispatchFromSearchInput('ArrowDown', (e) => e.preventDefault());
    expect(dockerState.selectedId).toBe(P_BETA.id);
    // Docker consumed the key in the capture phase: SearchHeader's handler
    // never saw it (so it could not preventDefault it first), and Docker
    // prevented the default itself to suppress native scrolling.
    expect(down.hostSawKey).toBe(false);
    expect(down.event.defaultPrevented).toBe(true);

    dispatchFromSearchInput('ArrowUp', (e) => e.preventDefault());
    expect(dockerState.selectedId).toBe(P_ALPHA.id);
  });

  it('arrows still navigate when an earlier capture listener prevented the default', async () => {
    // Same-target capture listeners run in registration order; this one is
    // registered before Docker's. Docker must not bail on `defaultPrevented`.
    const earlier = (e: KeyboardEvent) => e.preventDefault();
    window.addEventListener('keydown', earlier, true);
    try {
      await dockerExtension.viewActivated('docker/DockerView');
      groupedContainers();
      dockerState.select(P_ALPHA.id);

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }));
      await flush();
      expect(dockerState.selectedId).toBe(P_BETA.id);
    } finally {
      window.removeEventListener('keydown', earlier, true);
    }
  });

  it('Enter opens the detail of the selected container across groups', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    groupedContainers();
    dockerState.select(P_BETA.id);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    await flush();

    expect(dockerState.detailId).toBe(P_BETA.id);
    expect(mockNavigate).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('docker/DetailView', { searchable: false });
  });

  it('Enter from the focused search input opens the detail of the selected container', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    groupedContainers();
    dockerState.select(S1.id);

    const { event, hostSawKey } = dispatchFromSearchInput('Enter', (e) => e.preventDefault());
    await flush();

    expect(dockerState.detailId).toBe(S1.id);
    expect(hostSawKey).toBe(false);
    expect(event.defaultPrevented).toBe(true);
  });

  // ── stop flow ─────────────────────────────────────────────────────────

  function seedSelection() {
    dockerState.containers = [C1 as any, C2 as any];
    dockerState.select(C1.id);
  }

  it('stop confirms with the full container id, then stops and refreshes', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    seedSelection();
    mockConfirmAlert.mockResolvedValue(true);
    mockStopContainer.mockResolvedValue(undefined);

    await stopAction().execute();

    expect(mockConfirmAlert).toHaveBeenCalledOnce();
    const opts = mockConfirmAlert.mock.calls[0][0];
    expect(opts.message).toContain(C1.id);
    expect(opts.variant).toBe('danger');

    expect(mockStopContainer).toHaveBeenCalledTimes(1);
    expect(mockStopContainer).toHaveBeenCalledWith(C1.id);
    expect(loadSpy).toHaveBeenCalled();
    expect(mockReport).toHaveBeenCalledWith(expect.objectContaining({ severity: 'success' }));
    expect(mockSetFocusLock.mock.calls.map((c) => c[0])).toEqual([true, false]);
  });

  it('a confirmed stop targets the selected full id exactly once across groups', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    groupedContainers();
    // Select the last visible row (standalone section, after both projects).
    dockerState.select(S1.id);
    mockConfirmAlert.mockResolvedValue(true);
    mockStopContainer.mockResolvedValue(undefined);

    await stopAction().execute();

    expect(mockConfirmAlert).toHaveBeenCalledOnce();
    expect(mockConfirmAlert.mock.calls[0][0].message).toContain(S1.id);
    expect(mockStopContainer).toHaveBeenCalledTimes(1);
    expect(mockStopContainer).toHaveBeenCalledWith(S1.id);
  });

  it('cancelling the stop confirmation changes nothing', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    seedSelection();
    mockConfirmAlert.mockResolvedValue(false);

    await stopAction().execute();

    expect(mockStopContainer).not.toHaveBeenCalled();
    expect(loadSpy).not.toHaveBeenCalled();
    expect(mockReport).not.toHaveBeenCalled();
    expect(mockSetFocusLock.mock.calls.map((c) => c[0])).toEqual([true, false]);
  });

  it('a failing stop reports an error and releases the focus lock', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    seedSelection();
    mockConfirmAlert.mockResolvedValue(true);
    mockStopContainer.mockRejectedValue(new Error('Error: No such container'));

    await stopAction().execute();

    expect(mockReport).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' }));
    expect(mockSetFocusLock.mock.calls.map((c) => c[0])).toEqual([true, false]);
  });

  it('stop with no selection is a no-op', async () => {
    await dockerExtension.viewActivated('docker/DockerView');
    dockerState.containers = [];
    dockerState.select(null);

    await stopAction().execute();

    expect(mockConfirmAlert).not.toHaveBeenCalled();
    expect(mockStopContainer).not.toHaveBeenCalled();
    expect(mockSetFocusLock).not.toHaveBeenCalled();
  });
});
