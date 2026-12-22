// asyar-launcher/src/lib/ipc/dockerCommands.ts
// Tauri command wrappers for the Docker built-in feature, re-exported
// through ./commands (the barrel).
//
// Host-only surface: these commands are deliberately NOT mapped in the
// `asyar:api:*` permission table, so extension workers can never reach the
// Docker CLI through them. The built-in feature is the only caller.
import type { DockerContainer, DockerLogResult, DockerStats, DockerStatus } from '../../bindings';
import { invokeSafe } from './invokeSafe';

/** One-shot health probe: CLI presence (PATH + GUI fallbacks) and daemon reachability. */
export async function dockerStatus(): Promise<DockerStatus> {
  return invokeSafe<DockerStatus>('docker_status');
}

/** Running containers in the current Docker context. */
export async function dockerListContainers(): Promise<DockerContainer[]> {
  return invokeSafe<DockerContainer[]>('docker_list_containers');
}

/** Bounded plain-text log tail for one container. */
export async function dockerLogs(id: string): Promise<DockerLogResult> {
  return invokeSafe<DockerLogResult>('docker_logs', { id });
}

/** One-shot live utilization snapshot (CPU, memory, network, block I/O) for
 *  one container. The id must be the exact container ID. */
export async function dockerStats(id: string): Promise<DockerStats> {
  return invokeSafe<DockerStats>('docker_stats', { id });
}

/** Graceful stop (SIGTERM, Docker's own escalation). The id must be the exact container ID. */
export async function dockerStopContainer(id: string): Promise<void> {
  await invokeSafe<void>('docker_stop', { id });
}

/** Launch or activate Docker Desktop (macOS only). */
export async function dockerOpenDesktop(): Promise<void> {
  await invokeSafe<void>('docker_open_desktop');
}
