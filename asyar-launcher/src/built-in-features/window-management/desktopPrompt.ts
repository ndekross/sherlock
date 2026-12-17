import { actionService } from '../../services/action/actionService.svelte';
import { feedbackService } from '../../services/feedback/feedbackService.svelte';
import { captureDesktop } from '../../services/windowManagement/windowManagementService';
import { t } from '../../services/i18n';
import { saveDesktop } from './layoutLifecycle';

function reportFailure(error: unknown) {
  return feedbackService.report({
    source: 'frontend',
    kind: 'manual',
    severity: 'error',
    retryable: false,
    context: {
      message:
        error instanceof Error
          ? t('features.window_management.err_save_detail', { detail: error.message })
          : t('features.window_management.err_save'),
    },
  });
}

export async function promptDesktop() {
  try {
    const windows = await captureDesktop();
    if (!windows.length) {
      await feedbackService.showHUD(t('features.window_management.no_windows'), {
        severity: 'warning',
      });
      return;
    }
    actionService.openPrompt({
      title: t('features.window_management.save_current_layout_title'),
      value: '',
      placeholder: t('features.window_management.rename_layout_placeholder'),
      contextLabel: [...new Set(windows.map((w) => w.appName))].join(', '),
      icon: 'window',
      onsave: async (name) => {
        try {
          await saveDesktop(name, windows);
          await feedbackService.showHUD(
            t('features.window_management.desktop_saved', {
              name: name.trim(),
              count: windows.length,
            }),
          );
        } catch (error) {
          await reportFailure(error);
        }
      },
      oncancel: () => {},
    });
  } catch (error) {
    await reportFailure(error);
  }
}
