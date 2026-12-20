import { t } from '../../services/i18n';
import { logService } from '../../services/log/logService';
import { actionService } from '../../services/action/actionService.svelte';
import { feedbackService } from '../../services/feedback/feedbackService.svelte';
import { isAnyModalOpen } from '../../components/base/Modal.logic';
import { setFocusLock } from '../../lib/ipc/commands';
import { dockerOpenDesktop, dockerStopContainer } from '../../lib/ipc/dockerCommands';
import { dockerState } from './state.svelte';
import DockerView from './DockerView.svelte';
import {
  type Extension,
  type ExtensionContext,
  type IExtensionManager,
  ActionContext,
} from 'asyar-sdk/contracts';

export const DOCKER_VIEW_PATH = 'docker/DockerView';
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

  private handleKeydown(event: KeyboardEvent): void {
    if (!this.inView || event.defaultPrevented || event.isComposing) return;
    if (document.querySelector('.action-popup')) return;
    if (isAnyModalOpen(document)) return;
    if (
      event.target instanceof Element &&
      event.target.closest(
        '.action-popup, input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]',
      )
    )
      return;

    // Modifier chords belong to the action shortcut dispatcher; only plain-key
    // list navigation lives here. Docker actions carry no shortcuts of their
    // own (destructive stop is ⌘K-only).
    if (event.metaKey || event.ctrlKey || event.altKey) return;

    // `r` refreshes the listing. Handled before the empty-list guard so a
    // failed, empty, or offline load can always be retried from the keyboard.
    if (event.key === 'r' || event.key === 'R') {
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
      dockerState.toggleLogs(id);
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
    if (viewPath !== DOCKER_VIEW_PATH) return;
    this.inView = true;
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.handleKeydownBound);
      window.addEventListener('keydown', this.handleKeydownBound);
    }
    this.registerActions();
    logService.debug('[Docker] View activated');
  }

  async viewDeactivated(viewPath: string): Promise<void> {
    if (viewPath !== DOCKER_VIEW_PATH) return;
    this.inView = false;
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.handleKeydownBound);
    }
    this.unregisterActions();
    dockerState.reset();
    logService.debug('[Docker] View deactivated');
  }

  async activate(): Promise<void> {}

  async deactivate(): Promise<void> {
    this.inView = false;
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.handleKeydownBound);
    }
    this.unregisterActions();
    dockerState.reset();
  }
}

const extension = new DockerExtension();
export default extension;
export { DockerView };
