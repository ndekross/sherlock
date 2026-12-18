import { platform } from '@tauri-apps/plugin-os';
import { replaceDynamicCommandsBuiltin, systemActionsSupported } from '../../lib/ipc/commands';
import { logService } from '../../services/log/logService';
import { systemActionSpecs } from './actions';
import { t } from '../../services/i18n';

export const SYSTEM_EXTENSION_ID = 'system';

/**
 * Registers one dynamic command per system action the current machine
 * supports (per `system_actions_supported`), in the backend's display
 * order. Called on feature activation; replaces the previous list, so a
 * machine-level change (e.g. hibernation toggled) is reflected on the
 * next launcher start.
 */
export async function registerSystemCommands(): Promise<void> {
  const supported = await systemActionsSupported();
  const os = platform();
  const specs = systemActionSpecs(os);
  const regs = supported
    .map((id) => specs[id])
    .filter((spec) => spec !== undefined)
    .map((spec) => ({
      id: spec.id,
      name: spec.name,
      description: spec.description,
      icon: spec.icon,
    }));
  try {
    const camera = {
      id: 'camera',
      name: t('features.system.camera'),
      description: t('features.system.camera_desc'),
      icon: 'icon:camera',
    };
    await replaceDynamicCommandsBuiltin(
      SYSTEM_EXTENSION_ID,
      os === 'macos' ? [...regs, camera] : regs,
    );
  } catch (err) {
    logService.error(`[system] failed to register system commands: ${err}`);
  }
}

export async function unregisterSystemCommands(): Promise<void> {
  try {
    await replaceDynamicCommandsBuiltin(SYSTEM_EXTENSION_ID, []);
  } catch (err) {
    logService.error(`[system] failed to unregister system commands: ${err}`);
  }
}
