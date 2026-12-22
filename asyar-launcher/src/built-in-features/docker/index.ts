import { t } from '../../services/i18n';
import { logService } from '../../services/log/logService';
import { actionService } from '../../services/action/actionService.svelte';
import { feedbackService } from '../../services/feedback/feedbackService.svelte';
import { searchBarAccessoryService } from '../../services/search/searchBarAccessoryService.svelte';
import { isAnyModalOpen } from '../../components/base/Modal.logic';
import { setFocusLock } from '../../lib/ipc/commands';
import { dockerOpenDesktop, dockerStopContainer } from '../../lib/ipc/dockerCommands';
import { viewManager } from '../../services/extension/viewManager.svelte';
import { dockerState } from './state.svelte';
import DockerView from './DockerView.svelte';
import DetailView from './DetailView.svelte';
import {
  type Extension,
  type ExtensionContext,
  type IExtensionManager,
  ActionContext,
} from 'asyar-sdk/contracts';

export const DOCKER_VIEW_PATH = 'docker/DockerView';
export const DOCKER_DETAIL_VIEW_PATH = 'docker/DetailView';
export const DOCKER_STOP_ACTION_ID = 'docker:stop-container';
export const DOCKER_REFRESH_ACTION_ID = 'docker:refresh';

class DockerExtension implements Extension {
  onUnload: any;

  private extensionManager?: IExtensionManager;
  private inView = false;

  async initialize(context: ExtensionContext): Promise<void> {
    this.extensionManager = context.getService<IExtensionManager>('extensions');
    logService.info('[Docker] Initialized');
  }

  async executeCommand(commandId: string, _args?: Record<string, any>): Promise<any> {
    if (commandId === 'containers') {
      this.extensionManager?.navigateToView(DOCKER_VIEW_PATH);
      return { type: 'view', viewPath: DOCKER_VIEW_PATH };
    }

    if (commandId === 'desktop') {
      await this.openDesktop();
      return { type: 'no-view' };
    }

    logService.warn(`[Docker] Unknown command: ${commandId}`);
    return { type: 'no-view' };
  }

  private async openDesktop(): Promise<void> {
    try {
      await dockerOpenDesktop();
      await feedbackService.showHUD(t('features.docker.desktop_opened'));
    } catch (err: any) {
      logService.error(`[Docker] openDesktop failed: ${err}`);
      await feedbackService.report({
        source: 'frontend',
        kind: 'manual',
        severity: 'error',
        retryable: false,
        context: {
          message: err?.message
            ? t('features.docker.desktop_failed', { error: String(err.message) })
            : t('features.docker.desktop_failed_generic'),
        },
      });
    }
  }

  /** Destructive ⌘K action: confirms with the full container ID, stops
   *  gracefully, then refreshes the listing so the user sees the new state. */
  private async stopSelected(): Promise<void> {
    const container = dockerState.selected;
    if (!container) return;

    const name = container.names[0] ?? container.id.slice(0, 12);

    // Lock focus so the launcher doesn't dismiss while the dialog is open.
    await setFocusLock(true);
    try {
      const confirmed = await feedbackService.confirmAlert({
        title: t('features.docker.stop_title'),
        message: t('features.docker.stop_confirm', { name, id: container.id }),
        confirmText: t('features.docker.stop_confirm_button'),
        cancelText: t('common.cancel'),
        variant: 'danger',
      });
      if (!confirmed) return;

      await dockerStopContainer(container.id);
      await dockerState.load();
      await feedbackService.report({
        source: 'frontend',
        kind: 'manual',
        severity: 'success',
        retryable: false,
        context: { message: t('features.docker.stop_success', { name }) },
      });
    } catch (err: any) {
      logService.error(`[Docker] stop failed: ${err}`);
      await feedbackService.report({
        source: 'frontend',
        kind: 'manual',
        severity: 'error',
        retryable: false,
        context: {
          message: err?.message
            ? t('features.docker.stop_failed', { error: String(err.message) })
            : t('features.docker.stop_failed_generic'),
        },
      });
    } finally {
      await setFocusLock(false);
    }
  }

  /** Re-probe CLI/daemon status and reload the listing. Safe at any time:
   *  `load()` swallows errors into state and its sequence guard discards
   *  stale responses, so a refresh racing an in-flight load is harmless. */
  private async refresh(): Promise<void> {
    await dockerState.load();
  }

  private handleKeydownBound = (event: KeyboardEvent) => this.handleKeydown(event);

  /** Open a container's dedicated detail view (Enter in the list). The
   *  detail owns logs and live stats from here on; the list view stays in
   *  the navigation stack beneath it. Child views with `searchable: false`
   *  navigate through the viewManager directly (snippets precedent). */
  private openDetail(id: string): void {
    dockerState.openDetail(id);
    viewManager.navigateToView(DOCKER_DETAIL_VIEW_PATH, { searchable: false });
  }

  private handleKeydown(event: KeyboardEvent): void {
    if (!this.inView || event.isComposing) return;
    // The ⌘K action panel, any modal, and the searchbar accessory popover
    // own navigation keys while they are up — same guard the store built-in
    // uses for its capture-phase handler.
    if (
      document.querySelector('.action-popup') ||
      isAnyModalOpen(document) ||
      searchBarAccessoryService.popoverOpen
    )
      return;

    // Modifier chords belong to the action shortcut dispatcher; only plain-key
    // list navigation lives here. Docker actions carry no shortcuts of their
    // own (destructive stop is ⌘K-only).
    if (event.metaKey || event.ctrlKey || event.altKey) return;

    // This listener is registered in the window capture phase (like the
    // notes/snippets built-ins), so it runs before the launcher search
    // input's own handler — which preventDefaults ArrowUp/ArrowDown while
    // the input is focused. Handling the keys here (and stopping
    // propagation) is what makes ↑/↓ work in this view; bailing on
    // `defaultPrevented` or on editable targets is what broke it.
    const onEditable =
      event.target instanceof Element &&
      event.target.closest(
        '.action-popup, input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]',
      ) !== null;

    // `r` refreshes the listing — but never while typing in an editable
    // field: the search box stays focused in this view (manifest
    // `searchable`), and `r` must type there. Handled before the empty-list
    // guard so a failed, empty, or offline load can always be retried.
    if (event.key === 'r' || event.key === 'R') {
      if (onEditable) return;
      event.preventDefault();
      event.stopPropagation();
      void this.refresh();
      return;
    }

    if (dockerState.containers.length === 0) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      dockerState.moveSelection('down');
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      dockerState.moveSelection('up');
    } else if (event.key === 'Enter') {
      const id = dockerState.selectedId;
      if (!id) return;
      event.preventDefault();
      event.stopPropagation();
      this.openDetail(id);
    }
  }

  private registerActions(): void {
    actionService.registerAction({
      id: DOCKER_REFRESH_ACTION_ID,
      title: t('features.docker.refresh'),
      description: t('features.docker.refresh_desc'),
      icon: 'icon:refresh',
      extensionId: 'docker',
      category: 'docker',
      context: ActionContext.EXTENSION_VIEW,
      execute: () => this.refresh(),
    });
    actionService.registerAction({
      id: DOCKER_STOP_ACTION_ID,
      title: t('features.docker.stop_container'),
      description: t('features.docker.stop_container_desc'),
      icon: 'icon:power',
      extensionId: 'docker',
      category: 'docker',
      context: ActionContext.EXTENSION_VIEW,
      destructive: true,
      confirmInExecute: true,
      execute: () => this.stopSelected(),
    });
  }

  private unregisterActions(): void {
    actionService.unregisterAction(DOCKER_REFRESH_ACTION_ID);
    actionService.unregisterAction(DOCKER_STOP_ACTION_ID);
  }

  async viewActivated(viewPath: string): Promise<void> {
    // The detail view is a stacked child: it owns its own lifecycle (logs,
    // stats sampling, bridge listeners) inside DetailView.svelte, so the
    // list extension does nothing when it activates.
    if (viewPath === DOCKER_DETAIL_VIEW_PATH) return;
    if (viewPath !== DOCKER_VIEW_PATH) return;
    this.inView = true;
    if (typeof window !== 'undefined') {
      // Capture phase (like notes/snippets/store): run before the launcher
      // search input's handler so ↑/↓/Enter are consumed here even while
      // the input is focused.
      window.removeEventListener('keydown', this.handleKeydownBound, true);
      window.addEventListener('keydown', this.handleKeydownBound, true);
    }
    this.registerActions();
    logService.debug('[Docker] View activated');
  }

  async viewDeactivated(viewPath: string): Promise<void> {
    // Drilling down into the detail view: closing it keeps the list state
    // intact — the list view is still in the stack and re-activates right
    // after (goBack fires viewDeactivated(child) then viewActivated(parent)).
    if (viewPath === DOCKER_DETAIL_VIEW_PATH) {
      dockerState.closeDetail();
      return;
    }
    if (viewPath !== DOCKER_VIEW_PATH) return;
    this.inView = false;
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.handleKeydownBound, true);
    }
    this.unregisterActions();
    // Pushing DetailView deactivates this view while it is STILL in the
    // stack: keep listing, selection, detail id, and the captured scroll
    // offset — the user is coming back. Only a real pop (the view has left
    // the stack) resets everything.
    if (viewManager.isViewInStack(DOCKER_VIEW_PATH)) {
      logService.debug('[Docker] List view covered by detail view');
      return;
    }
    dockerState.reset();
    logService.debug('[Docker] View deactivated');
  }

  async activate(): Promise<void> {}

  async deactivate(): Promise<void> {
    this.inView = false;
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.handleKeydownBound, true);
    }
    this.unregisterActions();
    dockerState.reset();
  }
}

const extension = new DockerExtension();
export default extension;
export { DockerView, DetailView };
