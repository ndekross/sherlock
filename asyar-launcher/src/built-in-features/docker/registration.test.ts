/** @vitest-environment jsdom */
/**
 * Real-path registration/activation regression for the Docker built-in.
 *
 * The Docker invisibility bug ("I don't see docker containers in Sherlock")
 * had two halves:
 *
 *  1. Rust half — docker was missing from the authoritative static registry
 *     in `src-tauri/src/extensions/discovery.rs` (`get_builtin_records`), so
 *     `discover_all()` never emitted it and its commands never reached the
 *     search index. Pinned by the Rust regressions in
 *     `src-tauri/src/search_engine/commands.rs` and
 *     `src-tauri/src/extensions/discovery.rs` (those fail pre-fix).
 *
 *  2. Frontend half — the loader/activation chain that turns manifest
 *     commands into search-index entries and resolves command selection to
 *     the inline `docker/DockerView`. This file drives that chain for real:
 *     the statically compiled docker manifest, the real `ExtensionLoader`
 *     (`syncCommandIndex` + `registerCommandHandlersFromManifests`), the
 *     real `DockerExtension` module, and the real `loadBuiltInFeatures`
 *     disable gate. Only the IPC boundaries and unrelated services are
 *     mocked, never the logic under test.
 *
 * The `syncCommandIndex` payload asserted in "indexes both docker commands"
 * is the IPC wire contract the Rust regressions deserialize — keep the two
 * in sync when changing either side.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------- hoisted mocks (IPC boundaries + unrelated services) ----------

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

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
  transformCallback: vi.fn(() => 0),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
  emit: vi.fn().mockResolvedValue(undefined),
}));

// Shared IPC boundary: docker CLI commands + the command-sync IPC the real
// ExtensionLoader calls. Neither side's logic is mocked.
vi.mock('../../lib/ipc/dockerCommands', () => ({
  dockerStatus: () => mockStatus(),
  dockerListContainers: () => mockList(),
  dockerLogs: (id: string) => mockLogs(id),
  dockerStats: (id: string) => mockStats(id),
  dockerStopContainer: (id: string) => mockStopContainer(id),
  dockerOpenDesktop: () => mockOpenDesktop(),
}));

vi.mock('../../lib/ipc/commands', () => ({
  setFocusLock: (locked: boolean) => mockSetFocusLock(locked),
  syncCommandIndex: vi.fn(async () => ({ added: 0, removed: 0, total: 0 })),
  isExtensionOnboarded: vi.fn(async () => true),
}));

vi.mock('../../lib/ipc/runtimeCommands', () => ({
  resolveRuntime: vi.fn(async () => null),
}));

vi.mock('../../services/i18n', () => ({
  t: (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key} ${JSON.stringify(vars)}` : key,
}));

vi.mock('../../services/log/logService', () => ({
  logService: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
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

vi.mock('../../components/base/Modal.logic', () => ({
  isAnyModalOpen: vi.fn(() => false),
}));

// ExtensionLoader graph: handler registry + unrelated services. The loader
// itself, its transform, and its activation routing stay real.
const mockCommandHandlers = vi.hoisted(() => new Map<string, any>());
vi.mock('../../services/extension/commandService.svelte', () => ({
  commandService: {
    setShortCommandId: vi.fn(),
    registerCommandObjectId: vi.fn(),
    registerCommand: vi.fn((id: string, handler: any) => {
      mockCommandHandlers.set(id, handler);
    }),
    getLiveSubtitle: vi.fn(),
    liveSubtitles: {},
  },
}));

vi.mock('../../services/extension/extensionDispatcher.svelte', () => ({ dispatch: vi.fn() }));
vi.mock('../../services/extension/extensionIframeManager.svelte', () => ({
  extensionIframeManager: { getIframeRef: vi.fn() },
}));
vi.mock('../../services/extension/extensionPreferencesService.svelte', () => ({
  extensionPreferencesService: {
    preLoadPreferences: vi.fn().mockResolvedValue(undefined),
    getCurrentPreferences: vi.fn().mockReturnValue({}),
  },
}));
vi.mock('../../services/extension/extensionStateManager.svelte', () => ({
  extensionStateManager: {
    markNeedsRuntime: vi.fn(),
    clearNeedsRuntime: vi.fn(),
  },
}));
vi.mock('../../services/search/searchOrchestrator.svelte', () => ({
  searchOrchestrator: { items: [] as any[] },
}));
vi.mock('../../services/search/stores/search.svelte', () => ({
  searchStores: { selectedIndex: -1 },
}));
vi.mock('../../services/settings/settingsService.svelte', () => ({
  settingsService: {
    getSettings: vi.fn().mockReturnValue({ search: { enableExtensionSearch: false } }),
    isInitialized: vi.fn().mockReturnValue(true),
    init: vi.fn(),
    subscribe: vi.fn().mockReturnValue(() => {}),
    isExtensionEnabled: vi.fn().mockReturnValue(true),
    updateSettings: vi.fn(),
    updateExtensionState: vi.fn(),
    removeExtensionState: vi.fn(),
  },
}));
vi.mock('../../services/performance/performanceService.svelte', () => ({
  performanceService: {
    init: vi.fn(),
    startTiming: vi.fn(),
    stopTiming: vi.fn().mockReturnValue({ duration: 0 }),
    trackExtensionLoadStart: vi.fn(),
    trackExtensionLoadEnd: vi.fn(),
  },
}));
vi.mock('../../services/envService', () => ({
  envService: { isDev: vi.fn().mockReturnValue(false) },
}));

// ---------- the real modules under test ----------

import { ExtensionLoader } from '../../services/extension/ExtensionLoader';
import { getBuiltInManifest, isBuiltInFeature } from '../../services/extension/extensionDiscovery';
import { extensionLoaderService } from '../../services/extensionLoaderService';
import dockerExtension, {
  DOCKER_VIEW_PATH,
  DOCKER_DETAIL_VIEW_PATH,
  DockerView,
  DetailView,
} from './index';
// What `loadBuiltInFeatures` stores per built-in: the eager-globbed module
// namespace (default export + named view exports), not the default alone.
import * as dockerNamespace from './index';
import { dockerState } from './state.svelte';
import { syncCommandIndex } from '../../lib/ipc/commands';

// DockerExtension reaches the launcher through `context.getService('extensions')`
// (the extensionManager's navigateToView). Same fake context shape the unit
// tests use, but driven through the real loader's handler registration.
const fakeContext = {
  getService: (name: string) =>
    name === 'extensions' ? { navigateToView: mockNavigate } : undefined,
} as any;

const DAEMON_DOWN = new Error(
  'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?',
);

function makeLoader() {
  return new ExtensionLoader({} as any, vi.fn(), vi.fn(), vi.fn());
}

/** Seed a loader exactly the way `loadExtensions()` does for enabled
 *  built-ins: the module namespace by id, then one allLoadedCommands entry
 *  per manifest command. */
function seedDockerInto(loader: ExtensionLoader, manifest: any) {
  (loader as any).extensionModulesById.set(manifest.id, dockerNamespace);
  (loader as any).allLoadedCommands = (manifest.commands ?? []).map((cmd: any) => ({
    cmd,
    manifest,
    isBuiltIn: true,
  }));
}

describe('docker built-in registration (real loader path)', () => {
  let dockerManifest: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    dockerState.reset();
    mockSetFocusLock.mockResolvedValue(undefined);
    mockStatus.mockResolvedValue({
      cliFound: true,
      cliPath: '/usr/local/bin/docker',
      daemonReachable: true,
      error: null,
    });
    mockList.mockResolvedValue([]);
    mockLogs.mockResolvedValue({ containerId: 'c1', text: '', truncated: false });
    dockerManifest = getBuiltInManifest('docker');
    await dockerExtension.initialize(fakeContext);
  });

  afterEach(() => {
    dockerState.reset();
  });

  it('is discoverable through the statically compiled built-in registry', () => {
    expect(isBuiltInFeature('docker')).toBe(true);
    expect(dockerManifest).toBeDefined();
    expect(dockerManifest.id).toBe('docker');
    expect(dockerManifest.commands.map((c: any) => c.id).sort()).toEqual(['containers', 'desktop']);
  });

  it('indexes both docker commands with the exact sync payload the Rust index consumes', async () => {
    const loader = makeLoader();

    await loader.syncCommandIndex([
      ...dockerManifest.commands.map((cmd: any) => ({
        cmd,
        manifest: dockerManifest,
        isBuiltIn: true,
      })),
    ]);

    expect(syncCommandIndex).toHaveBeenCalledTimes(1);
    const payload = vi.mocked(syncCommandIndex).mock.calls[0][0];
    expect(payload).toEqual([
      {
        id: 'cmd_docker_containers',
        name: 'Docker Containers',
        extension: 'docker',
        extensionName: 'Docker',
        trigger: 'docker containers running list stop logs',
        type: 'view',
        icon: 'assets/icon.png',
      },
      {
        id: 'cmd_docker_desktop',
        name: 'Open Docker Desktop',
        extension: 'docker',
        extensionName: 'Docker',
        trigger: 'open docker desktop start launch',
        type: 'background',
        // no command-level icon: falls back to the manifest icon
        icon: 'assets/icon.png',
      },
    ]);
  });

  it('indexes both docker commands even when the Docker daemon is unreachable', async () => {
    // Registration and indexing are manifest-driven; the daemon probe only
    // happens at runtime inside the view. Precondition both probes fail.
    mockStatus.mockRejectedValue(DAEMON_DOWN);
    mockList.mockRejectedValue(DAEMON_DOWN);

    const loader = makeLoader();
    await loader.syncCommandIndex([
      ...dockerManifest.commands.map((cmd: any) => ({
        cmd,
        manifest: dockerManifest,
        isBuiltIn: true,
      })),
    ]);

    const payload = vi.mocked(syncCommandIndex).mock.calls[0][0];
    expect(payload.map((p: any) => p.id)).toEqual(['cmd_docker_containers', 'cmd_docker_desktop']);
  });

  it('registers real handlers for both commands through registerCommandHandlersFromManifests', () => {
    const loader = makeLoader();
    seedDockerInto(loader, dockerManifest);

    loader.registerCommandHandlersFromManifests(mockNavigate);

    expect(mockCommandHandlers.has('cmd_docker_containers')).toBe(true);
    expect(mockCommandHandlers.has('cmd_docker_desktop')).toBe(true);
  });

  it('selecting "Docker Containers" activates the inline docker/DockerView', async () => {
    const loader = makeLoader();
    seedDockerInto(loader, dockerManifest);
    loader.registerCommandHandlersFromManifests(mockNavigate);

    const handler = mockCommandHandlers.get('cmd_docker_containers');
    expect(handler).toBeDefined();

    const result = await handler.execute();

    // The real DockerExtension navigates via the extensionManager service
    // and returns the view result the launcher consumes.
    expect(mockNavigate).toHaveBeenCalledWith(DOCKER_VIEW_PATH);
    expect(result).toEqual({ type: 'view', viewPath: 'docker/DockerView' });
  });

  it('the resolved view path exports the inline DockerView component', () => {
    // ExtensionViewContainer resolves built-in views as
    // `module[viewName] ?? module.default?.[viewName]` where viewName comes
    // from `<extensionId>/<componentName>`. The activation path above must
    // therefore land on a real exported component, not the error branch.
    const [extensionId, viewName] = DOCKER_VIEW_PATH.split('/');
    expect(extensionId).toBe('docker');
    expect(viewName).toBe('DockerView');
    expect(isBuiltInFeature(extensionId)).toBe(true);

    const moduleAny = dockerNamespace as any;
    const resolved = moduleAny[viewName] ?? moduleAny.default?.[viewName];
    expect(resolved).toBeDefined();
    expect(typeof resolved).toBe('function');
    expect(resolved).toBe(DockerView);

    // The manifest's containers command must declare the same component.
    const containersCmd = dockerManifest.commands.find((c: any) => c.id === 'containers');
    expect(containersCmd.component).toBe(viewName);
  });

  it('the detail view path resolves to the exported DetailView component', () => {
    // Drill-down uses the same resolution pattern as the list view:
    // `module[viewName]` for `docker/DetailView`.
    const [extensionId, viewName] = DOCKER_DETAIL_VIEW_PATH.split('/');
    expect(extensionId).toBe('docker');
    expect(viewName).toBe('DetailView');

    const moduleAny = dockerNamespace as any;
    const resolved = moduleAny[viewName] ?? moduleAny.default?.[viewName];
    expect(resolved).toBeDefined();
    expect(typeof resolved).toBe('function');
    expect(resolved).toBe(DetailView);
  });

  it('selecting "Open Docker Desktop" runs the background command without navigating', async () => {
    mockOpenDesktop.mockResolvedValue(undefined);
    const loader = makeLoader();
    seedDockerInto(loader, dockerManifest);
    loader.registerCommandHandlersFromManifests(mockNavigate);

    const handler = mockCommandHandlers.get('cmd_docker_desktop');
    expect(handler).toBeDefined();

    const result = await handler.execute();

    expect(mockOpenDesktop).toHaveBeenCalledOnce();
    expect(mockShowHUD).toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(result).toEqual({ type: 'no-view' });
  });

  it('daemon-unavailable desktop activation reports the failure instead of throwing', async () => {
    mockOpenDesktop.mockRejectedValue(new Error('Docker Desktop is not installed'));
    const loader = makeLoader();
    seedDockerInto(loader, dockerManifest);
    loader.registerCommandHandlersFromManifests(mockNavigate);

    const handler = mockCommandHandlers.get('cmd_docker_desktop');
    const result = await handler.execute();

    expect(mockReport).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' }));
    expect(mockShowHUD).not.toHaveBeenCalled();
    expect(result).toEqual({ type: 'no-view' });
  });

  it('containers activation still reaches the view when the daemon is down', async () => {
    mockStatus.mockRejectedValue(DAEMON_DOWN);
    mockList.mockRejectedValue(DAEMON_DOWN);

    const loader = makeLoader();
    seedDockerInto(loader, dockerManifest);
    loader.registerCommandHandlersFromManifests(mockNavigate);

    const handler = mockCommandHandlers.get('cmd_docker_containers');
    const result = await handler.execute();

    expect(mockNavigate).toHaveBeenCalledWith('docker/DockerView');
    expect(result).toEqual({ type: 'view', viewPath: 'docker/DockerView' });
  });
});

describe('docker built-in disable preference (real loadBuiltInFeatures gate)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('an explicitly disabled record is skipped by the loader', () => {
    const manifest = getBuiltInManifest('docker');
    const builtIns = extensionLoaderService.loadBuiltInFeatures([
      { manifest, enabled: false, isBuiltIn: true },
    ]);
    expect(builtIns.has('docker')).toBe(false);
  });

  it('an enabled record loads with its real module and manifest', () => {
    const manifest = getBuiltInManifest('docker');
    const builtIns = extensionLoaderService.loadBuiltInFeatures([
      { manifest, enabled: true, isBuiltIn: true },
    ]);
    const entry = builtIns.get('docker');
    expect(entry).toBeDefined();
    expect(entry!.isBuiltIn).toBe(true);
    expect(entry!.manifest).toBe(manifest);
    expect(entry!.module).toBeTruthy();
    // The eager-globbed namespace: same instance the registration tests drive.
    expect(entry!.module.default).toBe(dockerExtension);
    expect(entry!.module.DockerView).toBe(DockerView);
  });
});
