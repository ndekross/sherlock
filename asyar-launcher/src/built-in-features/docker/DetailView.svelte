<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../../services/i18n';
  import { Icon, IconButton, Badge, EmptyState, MetadataList } from '../../components';
  import { viewManager } from '../../services/extension/viewManager.svelte';
  import { appListen } from '../../lib/ipc/bridgeEvents';
  import { dockerState } from './state.svelte';

  /** The container this detail view shows, or null when it left the listing. */
  let container = $derived(dockerState.detail);

  const metaItems = $derived(
    container
      ? [
          { label: t('features.docker.meta_image'), value: container.image },
          { label: t('features.docker.meta_id'), value: container.id, mono: true },
          { label: t('features.docker.meta_ports'), value: container.ports.join(', ') || null },
          { label: t('features.docker.meta_project'), value: container.project },
        ]
      : [],
  );

  function handleBack(): void {
    viewManager.goBack();
  }

  /** Re-fetch the log tail even when a previous visit cached one. */
  function refreshLogs(): void {
    const id = dockerState.detailId;
    if (id !== null) void dockerState.loadLogs(id);
  }

  onMount(() => {
    let mounted = true;
    const id = dockerState.detailId;
    if (id !== null) {
      // Seed the bounded log tail on entry, unless an earlier visit cached it.
      if (!dockerState.logsById[id]) void dockerState.loadLogs(id);
      dockerState.beginStats();
    }
    // The launcher window can hide while the detail view stays mounted
    // (zero-cost reveal invariant): pause sampling while hidden so the CLI
    // is not hammered behind an invisible window, and resume on show.
    const releaseHide = appListen('asyar:launcher-did-hide', () => {
      if (mounted) dockerState.pauseStats();
    });
    const releaseShow = appListen('asyar:launcher-did-show', () => {
      if (mounted) dockerState.beginStats();
    });
    return () => {
      mounted = false;
      void releaseHide.then((unsubscribe) => unsubscribe());
      void releaseShow.then((unsubscribe) => unsubscribe());
      dockerState.stopStats();
    };
  });
</script>

{#if container}
  {@const stats = dockerState.stats}
  {@const log = dockerState.logsById[container.id]}
  <div class="detail-view">
    <div class="detail-header">
      <IconButton
        class="detail-back"
        ariaLabel={t('common.back')}
        title={t('common.back')}
        onclick={handleBack}
      >
        <Icon name="chevron-left" size={16} />
      </IconButton>
      <div class="detail-heading">
        <span class="detail-title">{container.names[0] ?? container.id.slice(0, 12)}</span>
        <Badge
          text={container.status}
          variant={container.state === 'running' ? 'success' : 'default'}
        />
      </div>
    </div>

    <MetadataList items={metaItems} />

    <div class="stats-section">
      {#if dockerState.statsError}
        <div class="stats-error text-caption">{dockerState.statsError}</div>
      {/if}
      {#if stats}
        <div class="stats-grid">
          <div class="stat-tile">
            <span class="stat-value">{stats.cpuPercent}</span>
            <span class="stat-label">{t('features.docker.stats_cpu')}</span>
          </div>
          <div class="stat-tile">
            <span class="stat-value">{stats.memoryUsage}</span>
            <span class="stat-value-sub">{stats.memoryPercent}</span>
            <span class="stat-label">{t('features.docker.stats_memory')}</span>
          </div>
          {#if stats.networkRx !== null || stats.networkTx !== null}
            <div class="stat-tile">
              <div class="stat-pair">
                <span class="stat-value"
                  ><span class="stat-dir">↓</span>{stats.networkRx ?? '—'}</span
                >
                <span class="stat-value"
                  ><span class="stat-dir">↑</span>{stats.networkTx ?? '—'}</span
                >
              </div>
              <span class="stat-label">{t('features.docker.stats_network')}</span>
            </div>
          {/if}
          {#if stats.blockRead !== null || stats.blockWrite !== null}
            <div class="stat-tile">
              <div class="stat-pair">
                <span class="stat-value"
                  ><span class="stat-dir">{t('features.docker.stats_read')}</span
                  >{stats.blockRead ?? '—'}</span
                >
                <span class="stat-value"
                  ><span class="stat-dir">{t('features.docker.stats_write')}</span
                  >{stats.blockWrite ?? '—'}</span
                >
              </div>
              <span class="stat-label">{t('features.docker.stats_block')}</span>
            </div>
          {/if}
        </div>
      {:else if !dockerState.statsError}
        <div class="stats-pending text-caption">{t('features.docker.stats_pending')}</div>
      {/if}
    </div>

    <div class="logs-section">
      <div class="logs-header">
        <span class="logs-heading">{t('features.docker.logs_heading')}</span>
        <IconButton
          class="log-refresh"
          size="sm"
          ariaLabel={t('features.docker.refresh')}
          title={t('features.docker.refresh')}
          disabled={dockerState.logsLoadingId === container.id}
          onclick={refreshLogs}
        >
          <Icon name="refresh" size={13} />
        </IconButton>
      </div>
      {#if dockerState.logsLoadingId === container.id}
        <div class="log-loading text-caption">{t('features.docker.logs_loading')}</div>
      {:else if dockerState.logsError}
        <div class="log-error text-caption">{dockerState.logsError}</div>
      {:else if log}
        <pre class="log-text text-mono text-caption custom-scrollbar">{log.text}</pre>
        {#if log.truncated}
          <div class="log-truncated text-caption">{t('features.docker.logs_truncated')}</div>
        {/if}
      {/if}
    </div>
  </div>
{:else}
  <EmptyState message={t('features.docker.detail_missing')} description="" />
{/if}

<style>
  .detail-view {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }

  .detail-header {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-3) var(--space-4) var(--space-2);
  }

  .detail-heading {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }

  .detail-title {
    font-size: var(--font-size-md);
    font-weight: 600;
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* ── live utilization ─────────────────────────────────────────────── */

  .stats-section {
    flex-shrink: 0;
    padding: var(--space-1) var(--space-4) var(--space-3);
  }

  .stats-error {
    color: var(--accent-danger);
    margin-bottom: var(--space-2);
  }

  .stats-pending {
    color: var(--text-tertiary);
  }

  .stats-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--space-3) var(--space-4);
  }

  .stat-tile {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }

  .stat-pair {
    display: flex;
    gap: var(--space-3);
    min-width: 0;
  }

  .stat-value {
    min-width: 0;
    font-size: var(--font-size-sm);
    font-weight: 600;
    line-height: 1.2;
    color: var(--text-primary);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .stat-value-sub {
    font-size: var(--font-size-xs);
    color: var(--text-tertiary);
    font-variant-numeric: tabular-nums;
  }

  .stat-dir {
    color: var(--text-tertiary);
    font-weight: 500;
    margin-right: var(--space-1);
  }

  .stat-label {
    font-size: var(--font-size-xs);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-tertiary);
  }

  /* ── logs ─────────────────────────────────────────────────────────── */

  .logs-section {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    border-top: 1px solid var(--separator);
  }

  .logs-header {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: var(--space-2) var(--space-4);
  }

  .logs-heading {
    font-size: var(--font-size-xs);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-tertiary);
  }

  /* Bounded, scrollable log tail: the section takes the remaining height
     and only the text scrolls, so metadata and stats stay in view. */
  .log-text {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    margin: 0;
    padding: 0 var(--space-4) var(--space-3);
    white-space: pre-wrap;
    word-break: break-word;
    color: var(--text-secondary);
  }

  .log-loading,
  .log-truncated {
    color: var(--text-tertiary);
    padding: 0 var(--space-4) var(--space-2);
  }

  .log-error {
    color: var(--accent-danger);
    padding: 0 var(--space-4) var(--space-2);
  }
</style>
