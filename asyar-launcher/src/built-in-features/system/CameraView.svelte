<script lang="ts">
  import { getContext, onMount, untrack } from 'svelte';
  import { ActionContext } from 'asyar-sdk/contracts';
  import { actionService } from '../../services/action/actionService.svelte';
  import { t } from '../../services/i18n';
  import { appListen } from '../../lib/ipc/bridgeEvents';
  import { cameraAction, showCameraPreview } from '../../lib/ipc/systemActionCommands';

  let container: HTMLDivElement;
  let recording = $state(false);
  let light = $state(false);
  let failed = $state(false);
  const panelOpen = getContext<() => boolean>('launcher:action-panel-open');
  let sequence = 0;

  async function run(action: Parameters<typeof cameraAction>[0]) {
    const request = ++sequence;
    try {
      const flags = await cameraAction(action);
      if (request !== sequence) return;
      recording = Boolean(flags & 1);
      light = Boolean(flags & 2);
      failed = Boolean(flags & 4);
    } catch {
      if (request === sequence) failed = true;
    }
  }

  // The native preview sits above WebKit. Let the action panel cover it
  // without interrupting a recording.
  $effect(() => {
    if (!panelOpen?.()) return;
    void run('conceal');
    return () => {
      void cameraAction('reveal').catch(() => {
        failed = true;
      });
    };
  });

  $effect(() => {
    const entries = [
      ['photo', t('features.system.camera_photo'), 'camera', 'photo'],
      [
        'video',
        recording ? t('features.system.camera_stop') : t('features.system.camera_start'),
        recording ? 'x' : 'activity',
        recording ? 'stop' : 'start',
      ],
      [
        'light',
        light ? t('features.system.camera_light_off') : t('features.system.camera_light_on'),
        'sparkles',
        'light',
      ],
      ['folder', t('features.system.camera_folder'), 'folder', 'folder'],
    ] as const;
    untrack(() => {
      for (const [id, title, icon, action] of entries) {
        actionService.registerAction({
          id: `camera:${id}`,
          title,
          icon: `icon:${icon}`,
          extensionId: 'system',
          context: ActionContext.EXTENSION_VIEW,
          category: 'system',
          execute: () => run(action),
        });
      }
    });
    return () => {
      for (const [id] of entries) actionService.unregisterAction(`camera:${id}`);
    };
  });

  onMount(() => {
    let mounted = true;
    function positionPreview() {
      if (!mounted) return;
      const { left, top, width, height } = container.getBoundingClientRect();
      const { innerWidth: w, innerHeight: h } = window;
      void showCameraPreview(
        width && height && w && h ? [left / w, top / h, width / w, height / h] : null,
      ).catch(() => {
        if (mounted) failed = true;
      });
    }
    const release = appListen('asyar:launcher-did-show', () => {
      positionPreview();
      void run('state');
    });
    const observer = new ResizeObserver(positionPreview);
    observer.observe(container);
    window.addEventListener('resize', positionPreview);
    return () => {
      mounted = false;
      void release.then((unsubscribe) => unsubscribe());
      observer.disconnect();
      window.removeEventListener('resize', positionPreview);
      void showCameraPreview(null).catch((error) => console.warn('Camera cleanup failed', error));
    };
  });
</script>

<div class="camera">
  {#if failed}<div role="alert">{t('features.system.camera_error')}</div>{/if}
  <div class="preview" bind:this={container}></div>
</div>

<style>
  .camera {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
    flex: 1;
  }
  .preview {
    flex: 1;
  }
</style>
