<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import {
    Button,
    Checkbox,
    FormField,
    FormView,
    Icon,
    IconButton,
    Input,
    SearchableSelect,
    Select,
  } from '../../components';
  import { logService } from '../../services/log/logService';
  import { viewManager } from '../../services/extension/viewManager.svelte';
  import { feedbackService } from '../../services/feedback/feedbackService.svelte';
  import { t } from '../../services/i18n';
  import { windowManagementService } from '../../services/windowManagement/windowManagementService';
  import { saveAppLayout } from './layoutLifecycle';
  import { PRESET_IDS } from './presets';
  import { windowManagementState, type AppPlacement } from './state.svelte';

  interface DraftRow extends AppPlacement {
    uid: string;
  }

  let uidSeq = 0;
  const nextUid = (): string => `placement-${++uidSeq}`;

  // Prefill once at init: the layout being edited, or a blank draft. The id
  // only counts as an edit target when it resolves to an app layout, so a
  // stale or bounds-layout id degrades to create mode instead of failing save.
  const editingTarget = windowManagementState.editingLayoutId
    ? windowManagementState.customLayouts.find(
        (layout) => layout.id === windowManagementState.editingLayoutId && layout.apps,
      )
    : undefined;

  const layoutId = editingTarget?.id ?? null;
  let name = $state(editingTarget?.name ?? '');
  let rows = $state<DraftRow[]>(
    editingTarget?.apps ? editingTarget.apps.map((app) => ({ ...app, uid: nextUid() })) : [],
  );

  let runningApps = $state<{ bundleId: string; appName: string }[]>([]);
  let displayCount = $state(1);
  let sourcesLoaded = $state(false);

  const presetOptions = $derived(
    PRESET_IDS.map((presetId) => ({
      value: presetId,
      label: t(`features.window_management.preset.${presetId.replaceAll('-', '_')}`),
    })),
  );

  const displayOptions = $derived(
    Array.from({ length: displayCount }, (_, index) => ({
      value: String(index),
      label: t('features.window_management.ui.app_layout_display_option', { n: index + 1 }),
    })),
  );

  const canSave = $derived(
    name.trim().length > 0 && rows.length > 0 && rows.every((row) => row.bundleId !== ''),
  );

  function appOptionsForRow(index: number): { value: string; label: string }[] {
    const usedElsewhere = new Set(
      rows.filter((_, other) => other !== index).map((row) => row.bundleId),
    );
    return runningApps
      .filter((app) => !usedElsewhere.has(app.bundleId))
      .map((app) => ({ value: app.bundleId, label: app.appName }));
  }

  async function loadSources(): Promise<void> {
    try {
      const windows = await windowManagementService.listWindows();
      const byBundleId = new Map<string, string>();
      for (const win of windows) {
        const bundleId = win.appBundleId?.trim();
        if (!bundleId) continue;
        if (!byBundleId.has(bundleId)) {
          byBundleId.set(bundleId, win.appName?.trim() || bundleId);
        }
      }
      runningApps = [...byBundleId.entries()]
        .map(([bundleId, appName]) => ({ bundleId, appName }))
        .sort((a, b) => a.appName.localeCompare(b.appName));
    } catch (err: any) {
      logService.error(`[AppLayoutView] listWindows failed: ${err}`);
    }
    try {
      const monitors = await windowManagementService.getMonitors();
      displayCount = Math.max(1, monitors.length);
    } catch (err: any) {
      logService.error(`[AppLayoutView] getMonitors failed: ${err}`);
      displayCount = 1;
    }
    sourcesLoaded = true;
  }

  function addRow(): void {
    rows = [
      ...rows,
      {
        uid: nextUid(),
        bundleId: '',
        appName: '',
        presetId: PRESET_IDS[0],
        display: 0,
        launch: true,
      },
    ];
  }

  function removeRow(index: number): void {
    rows = rows.filter((_, current) => current !== index);
  }

  function updateRow(index: number, patch: Partial<AppPlacement>): void {
    rows = rows.map((row, current) => (current === index ? { ...row, ...patch } : row));
  }

  function selectApp(index: number, bundleId: string): void {
    const app = runningApps.find((candidate) => candidate.bundleId === bundleId);
    updateRow(index, { bundleId, appName: app?.appName ?? '' });
  }

  async function handleSave(): Promise<void> {
    if (!canSave) return;
    const trimmedName = name.trim();
    const apps: AppPlacement[] = rows.map(({ bundleId, appName, presetId, display, launch }) => ({
      bundleId,
      appName,
      presetId,
      display,
      launch,
    }));
    try {
      await saveAppLayout(trimmedName, apps, layoutId);
      await feedbackService.showHUD(
        t('features.window_management.ui.app_layout_saved', { name: trimmedName }),
      );
      viewManager.goBack();
    } catch (err: any) {
      logService.error(`[AppLayoutView] saveAppLayout failed: ${err}`);
      await feedbackService.report({
        source: 'frontend',
        kind: 'manual',
        severity: 'error',
        retryable: false,
        context: {
          message: err?.message
            ? t('features.window_management.err_save_detail', { detail: err.message })
            : t('features.window_management.err_save'),
        },
      });
    }
  }

  function handleCancel(): void {
    viewManager.goBack();
  }

  onMount(() => {
    void loadSources();
  });

  onDestroy(() => {
    windowManagementState.editingLayoutId = null;
  });
</script>

<FormView
  actionId="window-management:app-layout-save"
  submitLabel={t('common.save')}
  extensionId="window-management"
  category="window-management"
  submitDisabled={!canSave}
  restoreSearchFocusOnCancel={true}
  onsubmit={handleSave}
  oncancel={handleCancel}
>
  {#snippet header()}
    <div class="app-layout-header">
      <h2 class="form-title">
        {layoutId
          ? t('features.window_management.ui.app_layout_edit_title')
          : t('features.window_management.ui.app_layout_title')}
      </h2>
      <p class="form-subtitle">
        {layoutId
          ? t('features.window_management.ui.app_layout_edit_subtitle')
          : t('features.window_management.ui.app_layout_subtitle')}
      </p>
    </div>
  {/snippet}

  <FormField label={t('common.name')} id="app-layout-name">
    <Input
      unstyled
      textIntent="natural"
      id="app-layout-name"
      class="field-input"
      type="text"
      autocomplete="off"
      placeholder={t('features.window_management.ui.app_layout_name_placeholder')}
      bind:value={name}
    />
  </FormField>

  <div class="placements">
    <div class="placements-title">{t('features.window_management.ui.app_layout_apps_header')}</div>

    {#if rows.length > 0}
      <div class="column-headers" aria-hidden="true">
        <span>{t('features.window_management.ui.app_layout_column_app')}</span>
        <span>{t('features.window_management.ui.app_layout_column_position')}</span>
        <span>{t('features.window_management.ui.app_layout_column_display')}</span>
        <span>{t('features.window_management.ui.app_layout_column_launch')}</span>
        <span></span>
      </div>
    {/if}

    {#if rows.length === 0}
      <p class="rows-hint">{t('features.window_management.ui.app_layout_no_apps')}</p>
    {/if}

    {#each rows as row, index (row.uid)}
      <div class="placement-row">
        <label class="cell">
          <span class="sr-only">{t('features.window_management.ui.app_layout_column_app')}</span>
          <SearchableSelect
            value={row.bundleId}
            options={appOptionsForRow(index)}
            placeholder={t('features.window_management.ui.app_layout_choose_app')}
            onchange={(bundleId) => selectApp(index, bundleId)}
          />
        </label>
        <label class="cell">
          <span class="sr-only">
            {t('features.window_management.ui.app_layout_column_position')}
          </span>
          <Select
            value={row.presetId}
            options={presetOptions}
            onchange={(presetId) => updateRow(index, { presetId })}
          />
        </label>
        <label class="cell">
          <span class="sr-only">
            {t('features.window_management.ui.app_layout_column_display')}
          </span>
          <Select
            value={String(row.display)}
            options={displayOptions}
            onchange={(display) => updateRow(index, { display: Number(display) })}
          />
        </label>
        <label class="launch-cell">
          <Checkbox checked={row.launch} onchange={(launch) => updateRow(index, { launch })} />
          <span class="sr-only">
            {t('features.window_management.ui.app_layout_launch_if_missing')}
          </span>
        </label>
        <IconButton
          ariaLabel={t('features.window_management.ui.app_layout_remove')}
          onclick={() => removeRow(index)}
        >
          <Icon name="x" size={14} />
        </IconButton>
      </div>
    {/each}

    <div class="add-app-slot">
      <Button disabled={runningApps.length === 0} onclick={addRow}>
        {t('features.window_management.ui.app_layout_add_app')}
      </Button>
    </div>

    {#if sourcesLoaded && runningApps.length === 0}
      <p class="rows-hint">{t('features.window_management.ui.app_layout_no_running_apps')}</p>
    {/if}
  </div>
</FormView>

<style>
  .app-layout-header {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }

  .form-title {
    font-size: var(--font-size-lg);
    font-weight: 600;
    color: var(--text-primary);
    margin: 0;
  }

  .form-subtitle {
    font-size: var(--font-size-sm);
    color: var(--text-secondary);
    margin: 0;
  }

  .placements {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .placements-title {
    font-size: var(--font-size-sm);
    font-weight: 500;
    color: var(--text-secondary);
  }

  .column-headers,
  .placement-row {
    display: grid;
    grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr) minmax(0, 0.8fr) auto auto;
    gap: var(--space-2);
    align-items: center;
  }

  .column-headers span {
    font-size: var(--font-size-xs);
    color: var(--text-tertiary);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .cell {
    min-width: 0;
  }

  .rows-hint {
    font-size: var(--font-size-sm);
    color: var(--text-tertiary);
    margin: 0;
  }

  .launch-cell {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: default;
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }

  .add-app-slot {
    align-self: flex-start;
  }
</style>
