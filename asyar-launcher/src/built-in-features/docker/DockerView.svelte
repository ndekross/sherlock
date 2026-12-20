<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { t } from '../../services/i18n';
  import { logService } from '../../services/log/logService';
  import { LauncherListRow, Badge, EmptyState, LoadingState } from '../../components';
  import { dockerState } from './state.svelte';

  interface Props {
    extensionManager?: any;
  }
  let { extensionManager }: Props = $props();

  function rowSubtitle(container: { image: string; ports: string[] }): string {
    const ports = container.ports.join(', ');
    return ports ? `${container.image} · ${ports}` : container.image;
  }

  function rowTitle(container: { names: string[]; id: string }): string {
    return container.names[0] ?? container.id.slice(0, 12);
  }

  function handleRowClick(id: string): void {
    // First click selects; clicking the already-selected row toggles its logs,
    // giving mouse users the same affordance as Enter.
    if (dockerState.selectedId === id) {
      dockerState.toggleLogs(id);
    } else {
      dockerState.select(id);
    }
  }

  onMount(() => {
    extensionManager?.setActiveViewActionLabel(t('features.docker.stop_container'));
    dockerState.load().catch((err) => {
      logService.error(`[DockerView] load failed: ${err}`);
    });
  });

  onDestroy(() => {
    extensionManager?.setActiveViewActionLabel(null);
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
    <div class="list custom-scrollbar">
      {#each dockerState.containers as container (container.id)}
        {@const expanded = dockerState.expandedId === container.id}
        <LauncherListRow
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
        {#if expanded}
          <div class="log-panel custom-scrollbar">
            {#if dockerState.logsLoadingId === container.id}
              <div class="log-loading text-caption">{t('features.docker.logs_loading')}</div>
            {:else if dockerState.logsError}
              <div class="log-error text-caption">{dockerState.logsError}</div>
            {:else if dockerState.logsById[container.id]}
              <pre class="log-text text-mono text-caption">{dockerState.logsById[container.id]
                  .text}</pre>
              {#if dockerState.logsById[container.id].truncated}
                <div class="log-truncated text-caption">{t('features.docker.logs_truncated')}</div>
              {/if}
            {/if}
          </div>
        {/if}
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

  /* Inline log well under the expanded row: a recessed surface (bg-tertiary),
     capped at four row heights so one container never dominates the list. */
  .log-panel {
    margin: 0 var(--space-3) var(--space-2);
    padding: var(--space-2) var(--space-3);
    max-height: calc(var(--shell-row-h) * 4);
    overflow-y: auto;
    background: var(--bg-tertiary);
    border-radius: var(--radius-sm);
  }

  .log-text {
    margin: 0;
    white-space: pre-wrap;
    word-break: break-word;
    color: var(--text-secondary);
  }

  .log-loading,
  .log-error,
  .log-truncated {
    color: var(--text-tertiary);
  }

  .log-error {
    color: var(--accent-danger);
  }
</style>
