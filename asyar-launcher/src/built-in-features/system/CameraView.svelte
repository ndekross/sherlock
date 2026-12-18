<script lang="ts">
  import { onMount } from 'svelte';
  import { showCameraPreview } from '../../lib/ipc/systemActionCommands';

  let container: HTMLDivElement;

  onMount(() => {
    function positionPreview() {
      const { left, top, width, height } = container.getBoundingClientRect();
      const { innerWidth: w, innerHeight: h } = window;
      void showCameraPreview(
        width && height && w && h ? [left / w, top / h, width / w, height / h] : null,
      );
    }
    const observer = new ResizeObserver(positionPreview);
    observer.observe(container);
    window.addEventListener('resize', positionPreview);
    return () => {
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
