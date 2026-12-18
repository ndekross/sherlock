/** @vitest-environment jsdom */
import { render } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { showCameraPreview } from '../../lib/ipc/systemActionCommands';
import CameraView from './CameraView.svelte';

vi.mock('../../lib/ipc/systemActionCommands', () => ({
  showCameraPreview: vi.fn(async () => true),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('positions the mirror within the launcher and releases it on back navigation', () => {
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
  unmount();
  window.dispatchEvent(new Event('resize'));
  expect(disconnect).toHaveBeenCalledOnce();
  expect(showCameraPreview).toHaveBeenCalledTimes(2);
  expect(showCameraPreview).toHaveBeenLastCalledWith(null);
});
