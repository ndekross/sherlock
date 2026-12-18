/** @vitest-environment jsdom */
import { render } from '@testing-library/svelte';
import { tick } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { afterEach, expect, it, vi } from 'vitest';
import { showCameraPreview } from '../../lib/ipc/systemActionCommands';
import CameraView from './CameraView.svelte';

const events = vi.hoisted(() => new Map<string, () => void>());
type Action = { id: string; title: string; execute: () => Promise<void> };
const actions = vi.hoisted(() => new Map<string, Action>());
const run = vi.hoisted(() => vi.fn(async (_action: string) => 0));
vi.mock('../../services/action/actionService.svelte', () => ({
  actionService: {
    registerAction: (action: Action) => actions.set(action.id, action),
    unregisterAction: (id: string) => actions.delete(id),
  },
}));
vi.mock('../../services/i18n', () => ({ t: (key: string) => key }));
vi.mock('../../services/feedback/feedbackService.svelte', () => ({
  feedbackService: { showHUD: vi.fn() },
}));
vi.mock('../../lib/ipc/bridgeEvents', () => ({
  appListen: async (event: string, handler: () => void) => {
    events.set(event, handler);
    return () => events.delete(event);
  },
}));

vi.mock('../../lib/ipc/systemActionCommands', () => ({
  showCameraPreview: vi.fn(async () => true),
  cameraAction: run,
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('conceals the native layer only while the action panel is open', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const open = writable(false);
  const panel = fromStore(open);
  const { unmount } = render(CameraView, {
    context: new Map([['launcher:action-panel-open', () => panel.current]]),
  });
  expect(run).not.toHaveBeenCalled();
  open.set(true);
  await tick();
  expect(run).toHaveBeenLastCalledWith('conceal');
  open.set(false);
  await tick();
  expect(run).toHaveBeenLastCalledWith('reveal');
  unmount();
});

it('offers camera actions only while mounted and tracks recording and light state', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const { unmount } = render(CameraView);
  expect(actions.size).toBe(4);
  await actions.get('camera:photo')!.execute();
  expect(run).toHaveBeenLastCalledWith('photo');
  run.mockResolvedValueOnce(1);
  await actions.get('camera:video')!.execute();
  expect(run).toHaveBeenLastCalledWith('start');
  await tick();
  expect(actions.get('camera:video')?.title).toContain('camera_stop');
  await actions.get('camera:video')!.execute();
  expect(run).toHaveBeenLastCalledWith('stop');
  run.mockResolvedValueOnce(2);
  await actions.get('camera:light')!.execute();
  await tick();
  expect(actions.get('camera:light')?.title).toContain('camera_light_off');
  await actions.get('camera:folder')!.execute();
  expect(run).toHaveBeenLastCalledWith('folder');
  unmount();
  expect(actions.size).toBe(0);
});

it('shows capture failures and ignores stale replies after a newer action', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const { queryByRole, unmount } = render(CameraView);
  let resolvePhoto!: (flags: number) => void;
  run.mockImplementationOnce(() => new Promise<number>((resolve) => (resolvePhoto = resolve)));
  const photo = actions.get('camera:photo')!.execute();
  run.mockResolvedValueOnce(4);
  await actions.get('camera:video')!.execute();
  resolvePhoto(0);
  await photo;
  await tick();
  expect(queryByRole('alert')?.textContent).toContain('camera_error');
  await actions.get('camera:folder')!.execute();
  await tick();
  expect(queryByRole('alert')).toBeNull();
  unmount();
});

it('repositions the mirror on reveal without a resize and releases it on back', async () => {
  const disconnect = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private update: () => void) {}
      observe() {
        this.update();
      }
      disconnect = disconnect;
    },
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, window.innerHeight / 8, window.innerWidth, window.innerHeight * 0.75),
  );
  const { unmount } = render(CameraView);
  expect(showCameraPreview).toHaveBeenCalledWith([0, 0.125, 1, 0.75]);
  events.get('asyar:launcher-did-show')?.();
  expect(showCameraPreview).toHaveBeenCalledTimes(2);
  unmount();
  await Promise.resolve();
  expect(events.size).toBe(0);
  window.dispatchEvent(new Event('resize'));
  expect(disconnect).toHaveBeenCalledOnce();
  expect(showCameraPreview).toHaveBeenCalledTimes(3);
  expect(showCameraPreview).toHaveBeenLastCalledWith(null);
});
