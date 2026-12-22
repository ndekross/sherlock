<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { t } from '../../services/i18n';
  import { logService } from '../../services/log/logService';
  import { LauncherListRow, Badge, EmptyState, LoadingState } from '../../components';
  import { scrollSelectedIntoView, resetListScroll } from '../../lib/listScroll';
  import { viewManager } from '../../services/extension/viewManager.svelte';
  import { dockerState } from './state.svelte';

  interface Props {
    extensionManager?: any;
  }
  let { extensionManager }: Props = $props();

  let listContainer = $state<HTMLDivElement>();

  function rowSubtitle(container: { image: string; ports: string[] }): string {
    const ports = container.ports.join(', ');
    return ports ? `${container.image} · ${ports}` : container.image;
  }

  function rowTitle(container: { names: string[]; id: string }): string {
    return container.names[0] ?? container.id.slice(0, 12);
  }

  function handleRowClick(id: string): void {
    // First click selects; clicking the already-selected row opens its
    // dedicated detail view, giving mouse users the same affordance as Enter.
    if (dockerState.selectedId === id) {
      openDetail(id);
    } else {
      dockerState.select(id);
    }
  }

  function openDetail(id: string): void {
    dockerState.openDetail(id);
    // Child views with `searchable: false` navigate through the viewManager
    // directly (snippets precedent).
    viewManager.navigateToView('docker/DetailView', { searchable: false });
  }

  // Keep the selected row visible as the selection moves across groups.
  $effect(() => {
    const order = dockerState.displayOrder;
    const index = order.findIndex((c) => c.id === dockerState.selectedId);
    const frame = requestAnimationFrame(() => {
      if (!listContainer) return;
      if (index >= 0) {
        scrollSelectedIntoView(listContainer, index);
      } else {
        resetListScroll(listContainer);
      }
    });
    return () => cancelAnimationFrame(frame);
  });

  // Restore the scroll offset captured when the detail view covered this
  // list. Declared after the scroll-into-view effect so its animation frame
  // is registered later and therefore applied last — the restored offset
  // wins over the initial scroll-to-selection. Runs once per mount; a null
  // offset (fresh entry) simply marks the restore as done.
  let scrollRestored = false;
  $effect(() => {
    if (scrollRestored) return;
    const top = dockerState.listScrollTop;
    if (top === null) {
      scrollRestored = true;
      return;
    }
    if (dockerState.detailId !== null) return; // detail covers the list; wait
    if (dockerState.containers.length === 0 || !listContainer) return; // rows not rendered yet
    const el = listContainer;
    // Deliberately no cancel-on-cleanup: a re-run before the frame fires
    // would cancel the pending restore and then skip it (the flag is only
    // set inside the frame). Every scheduled frame checks the flag instead,
    // so the first one to fire wins and the outcome is identical no matter
    // how many frames were scheduled.
    requestAnimationFrame(() => {
      if (scrollRestored) return;
      scrollRestored = true;
      el.scrollTop = top;
    });
  });

  // Enter opens the selected container's detail view — the primary-action
  // label must say so (stopping the container is a ⌘K-only action), or the
  // hint misleads.
  // COMPAT(remove in 0.2.0): legacy label-only action mechanism.
  $effect(() => {
    const selected = dockerState.selected;
    extensionManager?.setActiveViewActionLabel(selected ? t('features.docker.open_detail') : null);
  });

  onMount(() => {
    dockerState.load().catch((err) => {
      logService.error(`[DockerView] load failed: ${err}`);
    });
  });

  onDestroy(() => {
    extensionManager?.setActiveViewActionLabel(null);
    // Capture the scroll position only when the detail view is the reason
    // this list is being covered (drill-down). A plain teardown — the user
    // left Docker entirely — must not leave a stale offset behind, or the
    // next fresh entry would open pre-scrolled.
    if (dockerState.detailId !== null) {
      dockerState.captureListScroll(listContainer?.scrollTop ?? null);
    }
  });
</script>

<div class="view-container">
  {#if dockerState.isCliMissing}
    <EmptyState
      message={t('features.docker.cli_missing')}
      description={dockerState.status?.error ?? ''}
    />
  {:else if dockerState.isDaemonOffline}
    <EmptyState
      message={t('features.docker.daemon_offline')}
      description={dockerState.status?.error ?? ''}
    />
  {:else if dockerState.isLoading && dockerState.containers.length === 0}
    <LoadingState />
  {:else if dockerState.loadError}
    <EmptyState message={t('features.docker.load_failed')} description={dockerState.loadError} />
  {:else if dockerState.containers.length === 0}
    <EmptyState message={t('features.docker.no_containers')} description="" />
  {:else}
    {@const sections = dockerState.sections}
    {@const order = dockerState.displayOrder}
    <div class="list custom-scrollbar" bind:this={listContainer}>
      {#each sections as section (section.project)}
        {#if section.project !== null || sections.length > 1}
          <div class="list-section">
            {section.project ?? t('features.docker.standalone_section')}
          </div>
        {/if}
        {#each section.containers as container (container.id)}
          <LauncherListRow
            data-index={order.indexOf(container)}
            title={rowTitle(container)}
            subtitle={rowSubtitle(container)}
            icon="icon:server"
            selected={dockerState.selectedId === container.id}
            onclick={() => handleRowClick(container.id)}
          >
            {#snippet trailing()}
              <div class="trailing-badges">
                <Badge
                  text={container.status}
                  variant={container.state === 'running' ? 'success' : 'default'}
                />
              </div>
            {/snippet}
          </LauncherListRow>
        {/each}
      {/each}
    </div>
  {/if}
</div>

<style>
  .view-container {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }

  .list {
    flex: 1;
    overflow-y: auto;
    min-height: 0;
  }

  .trailing-badges {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    margin-left: auto;
    flex-shrink: 0;
  }
</style>
