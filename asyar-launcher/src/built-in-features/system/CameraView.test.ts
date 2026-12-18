/** @vitest-environment jsdom */
import { render } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { showCameraPreview } from '../../lib/ipc/systemActionCommands';
import CameraView from './CameraView.svelte';

const events = vi.hoisted(() => new Map<string, () => void>());
vi.mock('../../lib/ipc/bridgeEvents', () => ({
  appListen: async (event: string, handler: () => void) => {
    events.set(event, handler);
    return () => events.delete(event);
  },
}));

vi.mock('../../lib/ipc/systemActionCommands', () => ({
  showCameraPreview: vi.fn(async () => true),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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
