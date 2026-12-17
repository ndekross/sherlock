import { logService } from '../../services/log/logService';
import type { IStorageService } from 'asyar-sdk/contracts';
import type { DesktopWindow, WindowBounds } from '../../lib/ipc/commands';
import { useListSelection } from '../../lib/listSelection.svelte';

export interface AppPlacement {
  bundleId: string;
  appName: string;
  presetId: string;
  display: number;
  launch: boolean;
}

export type CustomLayout = { id: string; name: string } & (
  | { bounds: WindowBounds; apps?: never; windows?: never }
  | { apps: AppPlacement[]; bounds?: never; windows?: never }
  | { windows: DesktopWindow[]; bounds?: never; apps?: never }
);

const STORAGE_KEY_LAYOUTS = 'custom_layouts';
const STORAGE_KEY_PREV_BOUNDS = 'previous_bounds';

export class WindowManagementState {
  customLayouts = $state<CustomLayout[]>([]);
  previousBounds = $state<WindowBounds | null>(null);
  store = $state<IStorageService | null>(null);
  renamingLayoutId = $state<string | null>(null);
  editingLayoutId = $state<string | null>(null);

  async saveApps(name: string, apps: AppPlacement[], id: string | null): Promise<CustomLayout> {
    if (!this.store || (id !== null && !this.customLayouts.some((l) => l.id === id && l.apps))) {
      throw new Error('Layout unavailable');
    }
    return this.persistLayout(
      { id: id ?? crypto.randomUUID(), name, apps: apps.map((app) => ({ ...app })) },
      id,
    );
  }

  async addDesktop(name: string, windows: DesktopWindow[]) {
    return this.persistLayout({ id: crypto.randomUUID(), name, windows }, null);
  }

  private async persistLayout(layout: CustomLayout, id: string | null) {
    if (!this.store) throw new Error('Layout storage unavailable');
    const next =
      id === null
        ? [...this.customLayouts, layout]
        : this.customLayouts.map((l) => (l.id === id ? layout : l));
    await this.store.set(STORAGE_KEY_LAYOUTS, JSON.stringify(next));
    this.customLayouts = next;
    this.selection.setIndex(next.indexOf(layout));
    return layout;
  }

  private selection = useListSelection({ items: () => this.customLayouts });

  get selectedIndex(): number {
    return this.selection.selectedIndex;
  }

  get selectedLayout(): CustomLayout | null {
    return this.selection.selectedItem;
  }

  setStore(store: IStorageService): void {
    this.store = store;
  }

  setIndex(index: number): void {
    this.selection.setIndex(index);
  }

  moveSelection(direction: 'up' | 'down'): void {
    this.selection.moveSelection(direction);
  }

  async loadFromStorage(store?: IStorageService): Promise<void> {
    const targetStore = store ?? this.store;
    if (!targetStore) return;
    try {
      const rawLayouts = await targetStore.get(STORAGE_KEY_LAYOUTS);
      this.customLayouts = rawLayouts ? JSON.parse(rawLayouts) : [];
    } catch {
      logService.warn('[WindowManagement] Failed to parse custom_layouts — resetting to []');
      this.customLayouts = [];
    }

    try {
      const rawBounds = await targetStore.get(STORAGE_KEY_PREV_BOUNDS);
      this.previousBounds = rawBounds ? JSON.parse(rawBounds) : null;
    } catch {
      this.previousBounds = null;
    }
  }

  async addCustomLayout(
    name: string,
    bounds: WindowBounds,
    store?: IStorageService,
  ): Promise<CustomLayout> {
    const targetStore = store ?? this.store;
    const layout: CustomLayout = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      name,
      bounds,
    };
    this.customLayouts = [...this.customLayouts, layout];
    if (targetStore) {
      await targetStore.set(STORAGE_KEY_LAYOUTS, JSON.stringify(this.customLayouts));
    }
    this.selection.setIndex(this.customLayouts.length - 1);
    return layout;
  }

  async deleteCustomLayout(id: string, store?: IStorageService): Promise<void> {
    const targetStore = store ?? this.store;
    this.customLayouts = this.customLayouts.filter((l) => l.id !== id);
    if (targetStore) {
      await targetStore.set(STORAGE_KEY_LAYOUTS, JSON.stringify(this.customLayouts));
    }
  }

  async renameCustomLayout(id: string, newName: string, store?: IStorageService): Promise<void> {
    const targetStore = store ?? this.store;
    const trimmed = newName.trim();
    if (!trimmed) return;
    const existing = this.customLayouts.find((l) => l.id === id);
    if (!existing || existing.name === trimmed) return;

    this.customLayouts = this.customLayouts.map((l) => (l.id === id ? { ...l, name: trimmed } : l));
    if (targetStore) {
      await targetStore.set(STORAGE_KEY_LAYOUTS, JSON.stringify(this.customLayouts));
    }
  }

  async savePreviousBounds(bounds: WindowBounds, store?: IStorageService): Promise<void> {
    const targetStore = store ?? this.store;
    this.previousBounds = bounds;
    if (targetStore) {
      await targetStore.set(STORAGE_KEY_PREV_BOUNDS, JSON.stringify(bounds));
    }
  }

  startRename(id: string): void {
    this.renamingLayoutId = id;
  }

  clearRename(): void {
    this.renamingLayoutId = null;
  }

  reset(): void {
    this.selection.setIndex(0);
    this.renamingLayoutId = null;
  }
}

export const windowManagementState = new WindowManagementState();
