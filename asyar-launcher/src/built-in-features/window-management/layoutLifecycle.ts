import { t } from '../../services/i18n';
import { windowManagementState, type CustomLayout, type AppPlacement } from './state.svelte';
import { PRESET_IDS } from './presets';
import {
  placeApp,
  restoreDesktop,
  windowManagementService,
} from '../../services/windowManagement/windowManagementService';
import { feedbackService } from '../../services/feedback/feedbackService.svelte';
import { searchService } from '../../services/search/SearchService';
import { commandService } from '../../services/extension/commandService.svelte';
import { shortcutService } from '../shortcuts/shortcutService';
import { logService } from '../../services/log/logService';
import type { IStorageService } from 'asyar-sdk/contracts';
import type { DesktopWindow } from '../../lib/ipc/commands';

export async function saveDesktop(name: string, windows: DesktopWindow[]) {
  if (!name.trim() || !windows.length) throw new Error('Invalid desktop layout');
  const layout = await windowManagementState.addDesktop(name.trim(), windows);
  await syncLayoutToIndex(layout, windowManagementState.store ?? undefined);
}

export async function saveAppLayout(
  name: string,
  apps: AppPlacement[],
  id: string | null = null,
): Promise<void> {
  const unique = new Set(apps.map((a) => a.bundleId.toLowerCase()));
  if (
    !name.trim() ||
    !apps.length ||
    unique.size !== apps.length ||
    apps.some(
      (a) =>
        !a.bundleId.trim() ||
        !a.appName.trim() ||
        !PRESET_IDS.includes(a.presetId) ||
        !Number.isSafeInteger(a.display) ||
        a.display < 0 ||
        typeof a.launch !== 'boolean',
    )
  ) {
    throw new Error('Invalid app layout');
  }
  const layout = await windowManagementState.saveApps(name.trim(), apps, id);
  await syncLayoutToIndex(layout, windowManagementState.store ?? undefined);
}

async function applyApps(name: string, apps: AppPlacement[]) {
  const failures: string[] = [];
  for (const app of apps) {
    try {
      await placeApp(app.bundleId, app.presetId, app.display, app.launch);
    } catch (error) {
      logService.warn(`[WindowManagement] ${app.bundleId}: ${error}`);
      failures.push(app.appName);
    }
  }
  await reportPlacement(name, failures);
}

async function reportPlacement(name: string, failures: string[], skipped: string[] = []) {
  const suffix = skipped.length
    ? ` · ${t('features.window_management.desktop_skipped', { apps: skipped.join(', ') })}`
    : '';
  if (failures.length) {
    await feedbackService.showHUD(
      `${t('features.window_management.err_apply')}: ${failures.join(', ')}${suffix}`,
      { severity: 'warning' },
    );
  } else {
    await feedbackService.showHUD(name + suffix);
  }
}

export async function applyCustomLayout(
  layout: CustomLayout,
  store?: IStorageService,
): Promise<void> {
  try {
    if (layout.windows) {
      const { failed, skipped } = await restoreDesktop(layout.windows);
      return await reportPlacement(layout.name, failed, skipped);
    }
    if (layout.apps) return await applyApps(layout.name, layout.apps);
    const current = await windowManagementService.getWindowBounds();
    if (store) {
      await windowManagementState.savePreviousBounds(current, store);
    }
    await windowManagementService.setWindowBounds(layout.bounds);
    await feedbackService.showHUD(layout.name);
  } catch (err: any) {
    logService.error(`[WindowManagement] applyCustomLayout failed: ${err}`);
    await feedbackService.report({
      source: 'frontend',
      kind: 'manual',
      severity: 'error',
      retryable: false,
      context: {
        message: err.message
          ? t('features.window_management.err_apply_detail', { detail: err.message })
          : t('features.window_management.err_apply'),
      },
    });
  }
}

export async function syncLayoutToIndex(
  layout: CustomLayout,
  store?: IStorageService,
): Promise<void> {
  await searchService.indexItem({
    category: 'command',
    id: `cmd_window-management_layout_${layout.id}`,
    name: layout.name,
    extension: 'window-management',
    trigger: `layout ${layout.name}`,
    type: 'command',
    icon: 'icon:store',
  });

  commandService.registerCommand(
    `cmd_window-management_layout_${layout.id}`,
    {
      execute: async () => {
        await applyCustomLayout(layout, store);
        return { type: 'no-view' };
      },
    },
    'window-management',
  );
}

export async function removeLayoutFromIndex(layoutId: string): Promise<void> {
  const objectId = `cmd_window-management_layout_${layoutId}`;
  await searchService.deleteItem(objectId);
  commandService.unregisterCommand(objectId);
  await shortcutService.unregister(objectId);
}

export async function deleteLayout(layoutId: string, store?: IStorageService): Promise<void> {
  await windowManagementState.deleteCustomLayout(layoutId, store);
  await removeLayoutFromIndex(layoutId);
}

export async function renameLayout(
  layoutId: string,
  newName: string,
  store?: IStorageService,
): Promise<void> {
  await windowManagementState.renameCustomLayout(layoutId, newName, store);
  const updated = windowManagementState.customLayouts.find((l) => l.id === layoutId);
  if (updated) {
    await syncLayoutToIndex(updated, store);
  }
}
