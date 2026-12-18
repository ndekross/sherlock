<script lang="ts">
  import { onMount } from 'svelte';
  import { appListen } from '../../lib/ipc/bridgeEvents';
  import { showCameraPreview } from '../../lib/ipc/systemActionCommands';

  let container: HTMLDivElement;

  onMount(() => {
    let mounted = true;
    function positionPreview() {
      if (!mounted) return;
      const { left, top, width, height } = container.getBoundingClientRect();
      const { innerWidth: w, innerHeight: h } = window;
      void showCameraPreview(
        width && height && w && h ? [left / w, top / h, width / w, height / h] : null,
      ).then((ok) => {
        if (!ok) console.warn('Could not position Camera preview');
      });
    }
    const release = appListen('asyar:launcher-did-show', positionPreview);
    const observer = new ResizeObserver(positionPreview);
    observer.observe(container);
    window.addEventListener('resize', positionPreview);
    return () => {
      mounted = false;
      void release.then((unsubscribe) => unsubscribe());
      observer.disconnect();
      window.removeEventListener('resize', positionPreview);
      void showCameraPreview(null);
    };
  });
</script>

<div class="preview" bind:this={container}></div>

<style>
  .preview {
    width: 100%;
    height: 100%;
    flex: 1;
  }
</style>
