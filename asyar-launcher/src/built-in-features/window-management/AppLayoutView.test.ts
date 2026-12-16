/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/svelte';
import { tick } from 'svelte';

const mockListWindows = vi.fn();
const mockGetMonitors = vi.fn();
const mockSaveAppLayout = vi.fn();
const mockShowHUD = vi.fn();
const mockReport = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
  transformCallback: vi.fn(() => 0),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
  emit: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../services/windowManagement/windowManagementService', () => ({
  windowManagementService: {
    listWindows: () => mockListWindows(),
    getMonitors: () => mockGetMonitors(),
  },
}));

vi.mock('./layoutLifecycle', () => ({
  saveAppLayout: (...args: unknown[]) => mockSaveAppLayout(...args),
}));

vi.mock('../../services/feedback/feedbackService.svelte', () => ({
  feedbackService: {
    showHUD: (msg: string) => mockShowHUD(msg),
    report: (report: unknown) => mockReport(report),
  },
}));

vi.mock('../../services/i18n', () => ({
  t: (key: string) => key,
}));

import AppLayoutView from './AppLayoutView.svelte';
import { windowManagementState } from './state.svelte';
import { PRESET_IDS } from './presets';
import { actionService } from '../../services/action/actionService.svelte';
import { viewManager } from '../../services/extension/viewManager.svelte';

const SAVE_ACTION_ID = 'window-management:app-layout-save';
const CREATE_TITLE_KEY = 'features.window_management.ui.app_layout_title';
const EDIT_TITLE_KEY = 'features.window_management.ui.app_layout_edit_title';
const COLUMN_APP_KEY = 'features.window_management.ui.app_layout_column_app';
const ADD_APP_KEY = 'features.window_management.ui.app_layout_add_app';
const CHOOSE_APP_KEY = 'features.window_management.ui.app_layout_choose_app';
const REMOVE_APP_KEY = 'features.window_management.ui.app_layout_remove';
const SAVED_KEY = 'features.window_management.ui.app_layout_saved';
const NO_APPS_KEY = 'features.window_management.ui.app_layout_no_apps';
const NO_RUNNING_APPS_KEY = 'features.window_management.ui.app_layout_no_running_apps';

// Two windows of the same app must dedup to one picker option; the window
// without a bundle identifier can never be placed and must be excluded.
const SAMPLE_WINDOWS = [
  {
    id: 'win-1',
    pid: 11,
    appName: 'Safari',
    appBundleId: 'com.apple.Safari',
    title: 'Docs',
    isMinimized: false,
    isFocused: true,
    appIcon: null,
  },
  {
    id: 'win-2',
    pid: 11,
    appName: 'Safari',
    appBundleId: 'com.apple.Safari',
    title: 'Mail',
    isMinimized: false,
    isFocused: false,
    appIcon: null,
  },
  {
    id: 'win-3',
    pid: 22,
    appName: 'Code',
    appBundleId: 'com.microsoft.VSCode',
    title: 'main.ts',
    isMinimized: false,
    isFocused: false,
    appIcon: null,
  },
  {
    id: 'win-4',
    pid: 33,
    appName: 'Ghost',
    appBundleId: null,
    title: 'Ghost',
    isMinimized: false,
    isFocused: false,
    appIcon: null,
  },
];

const SAMPLE_MONITORS = [
  { x: 0, y: 0, width: 1728, height: 1117 },
  { x: 1728, y: 0, width: 1920, height: 1080 },
];

async function flush(): Promise<void> {
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await tick();
}

function getSaveAction() {
  return actionService.getAllActions().find((action) => action.id === SAVE_ACTION_ID);
}

function getRows(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('.placement-row'));
}

// The app picker is a SearchableSelect (role=combobox) labelled by its sr-only
// column label; the position/display pickers are native selects in DOM order.
function appTrigger(row: HTMLElement): HTMLElement {
  return within(row).getByRole('combobox', { name: COLUMN_APP_KEY });
}

function positionSelect(row: HTMLElement): HTMLSelectElement {
  return row.querySelectorAll('select')[0] as HTMLSelectElement;
}

function displaySelect(row: HTMLElement): HTMLSelectElement {
  return row.querySelectorAll('select')[1] as HTMLSelectElement;
}

async function setName(value: string): Promise<void> {
  const input = screen.getByLabelText('common.name') as HTMLInputElement;
  input.value = value;
  await fireEvent.input(input);
  await flush();
}

async function addRow(container: HTMLElement): Promise<void> {
  await fireEvent.click(screen.getByRole('button', { name: ADD_APP_KEY }));
  await flush();
  expect(getRows(container)).not.toHaveLength(0);
}

// Opens the app picker and returns its listbox. Scoping to the listbox keeps
// the native position/display <option> elements out of the option queries.
async function openAppPicker(row: HTMLElement): Promise<HTMLElement> {
  await fireEvent.click(appTrigger(row));
  await flush();
  return within(row).getByRole('listbox');
}

async function pickApp(row: HTMLElement, appName: string): Promise<void> {
  const listbox = await openAppPicker(row);
  await fireEvent.click(within(listbox).getByRole('option', { name: appName }));
  await flush();
}

async function setSelect(select: HTMLSelectElement, value: string): Promise<void> {
  select.value = value;
  await fireEvent.change(select);
  await flush();
}

async function setLaunch(row: HTMLElement, checked: boolean): Promise<void> {
  const box = within(row).getByRole('checkbox') as HTMLInputElement;
  box.checked = checked;
  await fireEvent.change(box);
  await flush();
}

function seedAppLayout(): void {
  windowManagementState.customLayouts = [
    {
      id: 'l1',
      name: 'Dev Setup',
      apps: [
        {
          bundleId: 'com.apple.Safari',
          appName: 'Safari',
          presetId: 'left-half',
          display: 1,
          launch: false,
        },
        {
          bundleId: 'com.microsoft.VSCode',
          appName: 'Code',
          presetId: 'right-half',
          display: 0,
          launch: true,
        },
      ],
    },
  ];
  windowManagementState.editingLayoutId = 'l1';
}

describe('WindowManagement AppLayoutView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListWindows.mockResolvedValue(SAMPLE_WINDOWS.map((win) => ({ ...win })));
    mockGetMonitors.mockResolvedValue(SAMPLE_MONITORS.map((monitor) => ({ ...monitor })));
    mockSaveAppLayout.mockResolvedValue(undefined);
    mockShowHUD.mockResolvedValue(undefined);
    mockReport.mockResolvedValue(undefined);
    windowManagementState.customLayouts = [];
    windowManagementState.editingLayoutId = null;
  });

  afterEach(() => {
    windowManagementState.customLayouts = [];
    windowManagementState.editingLayoutId = null;
    vi.restoreAllMocks();
  });

  it('renders a blank create form with save disabled and loads deduplicated apps and monitors', async () => {
    const { container } = render(AppLayoutView);
    await flush();

    expect(mockListWindows).toHaveBeenCalled();
    expect(mockGetMonitors).toHaveBeenCalled();
    expect(screen.getByText(CREATE_TITLE_KEY)).toBeTruthy();
    expect((screen.getByLabelText('common.name') as HTMLInputElement).value).toBe('');
    expect(getRows(container)).toHaveLength(0);
    expect(screen.getByText(NO_APPS_KEY)).toBeTruthy();
    expect(getSaveAction()?.disabled).toBe(true);
    expect((screen.getByRole('button', { name: ADD_APP_KEY }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('adds a row with preset and display defaults and enables save after choosing a deduplicated app', async () => {
    const { container } = render(AppLayoutView);
    await flush();

    await setName('Morning Workspace');
    expect(getSaveAction()?.disabled).toBe(true);

    await addRow(container);
    const row = getRows(container)[0];

    // The picker starts on the placeholder; Safari appears once despite two windows.
    expect(appTrigger(row).textContent).toContain(CHOOSE_APP_KEY);
    const listbox = await openAppPicker(row);
    expect(within(listbox).getAllByRole('option')).toHaveLength(2);
    expect(within(listbox).queryAllByRole('option', { name: 'Safari' })).toHaveLength(1);
    expect(within(listbox).queryByRole('option', { name: 'Ghost' })).toBeNull();
    await fireEvent.click(within(listbox).getByRole('option', { name: 'Safari' }));
    await flush();
    expect(appTrigger(row).textContent).toContain('Safari');

    // Position defaults to the first preset; display defaults to the first monitor.
    expect(positionSelect(row).value).toBe(PRESET_IDS[0]);
    expect(positionSelect(row).options).toHaveLength(PRESET_IDS.length);
    expect(displaySelect(row).value).toBe('0');
    expect(displaySelect(row).options).toHaveLength(SAMPLE_MONITORS.length);

    // Launch-if-missing defaults to on.
    expect((within(row).getByRole('checkbox') as HTMLInputElement).checked).toBe(true);

    expect(getSaveAction()?.disabled).toBe(false);
  });

  it('excludes an app already placed in another row from the picker', async () => {
    const { container } = render(AppLayoutView);
    await flush();

    await setName('Two Apps');
    await addRow(container);
    await addRow(container);
    const rows = getRows(container);
    await pickApp(rows[0], 'Safari');

    const listbox = await openAppPicker(rows[1]);
    expect(within(listbox).queryByRole('option', { name: 'Safari' })).toBeNull();
    expect(within(listbox).queryByRole('option', { name: 'Code' })).toBeTruthy();
  });

  it('prefills and saves an existing app layout edit with its id', async () => {
    const goBackSpy = vi.spyOn(viewManager, 'goBack').mockImplementation(() => {});
    seedAppLayout();

    const { container } = render(AppLayoutView);
    await flush();

    expect(screen.getByText(EDIT_TITLE_KEY)).toBeTruthy();
    expect((screen.getByLabelText('common.name') as HTMLInputElement).value).toBe('Dev Setup');

    const rows = getRows(container);
    expect(rows).toHaveLength(2);
    expect(appTrigger(rows[0]).textContent).toContain('Safari');
    expect(positionSelect(rows[0]).value).toBe('left-half');
    expect(displaySelect(rows[0]).value).toBe('1');
    expect((within(rows[0]).getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    expect(appTrigger(rows[1]).textContent).toContain('Code');
    expect(positionSelect(rows[1]).value).toBe('right-half');
    expect(displaySelect(rows[1]).value).toBe('0');
    expect((within(rows[1]).getByRole('checkbox') as HTMLInputElement).checked).toBe(true);

    const save = getSaveAction();
    expect(save?.disabled).toBe(false);
    await save?.execute();
    await flush();

    expect(mockSaveAppLayout).toHaveBeenCalledWith(
      'Dev Setup',
      [
        {
          bundleId: 'com.apple.Safari',
          appName: 'Safari',
          presetId: 'left-half',
          display: 1,
          launch: false,
        },
        {
          bundleId: 'com.microsoft.VSCode',
          appName: 'Code',
          presetId: 'right-half',
          display: 0,
          launch: true,
        },
      ],
      'l1',
    );
    expect(goBackSpy).toHaveBeenCalledTimes(1);
    expect(mockShowHUD).toHaveBeenCalledWith(SAVED_KEY);
  });

  it('saves a newly composed layout with per-row position, display, and launch edits', async () => {
    const goBackSpy = vi.spyOn(viewManager, 'goBack').mockImplementation(() => {});

    const { container } = render(AppLayoutView);
    await flush();

    await setName('Morning Workspace');
    await addRow(container);
    const row = getRows(container)[0];
    await pickApp(row, 'Safari');

    await setSelect(positionSelect(row), 'right-half');
    await setSelect(displaySelect(row), '1');
    await setLaunch(row, false);

    expect(positionSelect(row).value).toBe('right-half');
    expect(displaySelect(row).value).toBe('1');
    expect((within(row).getByRole('checkbox') as HTMLInputElement).checked).toBe(false);

    const save = getSaveAction();
    expect(save?.disabled).toBe(false);
    await save?.execute();
    await flush();

    expect(mockSaveAppLayout).toHaveBeenCalledWith(
      'Morning Workspace',
      [
        {
          bundleId: 'com.apple.Safari',
          appName: 'Safari',
          presetId: 'right-half',
          display: 1,
          launch: false,
        },
      ],
      null,
    );
    expect(goBackSpy).toHaveBeenCalledTimes(1);
  });

  it('removes a row and saves the remaining placement', async () => {
    const goBackSpy = vi.spyOn(viewManager, 'goBack').mockImplementation(() => {});
    seedAppLayout();

    const { container } = render(AppLayoutView);
    await flush();

    const rows = getRows(container);
    await fireEvent.click(within(rows[0]).getByRole('button', { name: REMOVE_APP_KEY }));
    await flush();

    const remaining = getRows(container);
    expect(remaining).toHaveLength(1);
    expect(appTrigger(remaining[0]).textContent).toContain('Code');

    const save = getSaveAction();
    expect(save?.disabled).toBe(false);
    await save?.execute();
    await flush();

    expect(mockSaveAppLayout).toHaveBeenCalledWith(
      'Dev Setup',
      [
        {
          bundleId: 'com.microsoft.VSCode',
          appName: 'Code',
          presetId: 'right-half',
          display: 0,
          launch: true,
        },
      ],
      'l1',
    );
    expect(goBackSpy).toHaveBeenCalledTimes(1);
  });

  it('disables save when every row is removed', async () => {
    seedAppLayout();

    const { container } = render(AppLayoutView);
    await flush();

    let rows = getRows(container);
    await fireEvent.click(within(rows[0]).getByRole('button', { name: REMOVE_APP_KEY }));
    await flush();
    expect(getSaveAction()?.disabled).toBe(false);

    rows = getRows(container);
    await fireEvent.click(within(rows[0]).getByRole('button', { name: REMOVE_APP_KEY }));
    await flush();

    expect(getRows(container)).toHaveLength(0);
    expect(screen.getByText(NO_APPS_KEY)).toBeTruthy();
    expect(getSaveAction()?.disabled).toBe(true);
  });

  it('falls back to a single display option when monitors cannot be read', async () => {
    mockGetMonitors.mockRejectedValue(new Error('monitors unavailable'));

    const { container } = render(AppLayoutView);
    await flush();

    await setName('Single Display');
    await addRow(container);
    expect(displaySelect(getRows(container)[0]).options).toHaveLength(1);
    expect(displaySelect(getRows(container)[0]).value).toBe('0');
    expect(getSaveAction()?.disabled).toBe(true);
  });

  it('reports a save failure without navigating or confirming', async () => {
    const goBackSpy = vi.spyOn(viewManager, 'goBack').mockImplementation(() => {});
    mockSaveAppLayout.mockRejectedValue(new Error('Layout unavailable'));
    seedAppLayout();

    render(AppLayoutView);
    await flush();

    const save = getSaveAction();
    expect(save?.disabled).toBe(false);
    await save?.execute();
    await flush();

    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(goBackSpy).not.toHaveBeenCalled();
    expect(mockShowHUD).not.toHaveBeenCalled();
  });

  it('disables adding rows when no apps with bundle identifiers are running', async () => {
    mockListWindows.mockResolvedValue([SAMPLE_WINDOWS[3]]);

    render(AppLayoutView);
    await flush();

    expect((screen.getByRole('button', { name: ADD_APP_KEY }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByText(NO_RUNNING_APPS_KEY)).toBeTruthy();
  });
});
