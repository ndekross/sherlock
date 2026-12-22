//! The Docker built-in service: CLI discovery, container listing, bounded
//! log tails, graceful stop, and Docker Desktop opening.
//!
//! Safety properties enforced here (not in the command layer):
//! - fixed argument arrays only — never a shell string;
//! - container IDs validated (12 or 64 lowercase hex) before any spawn;
//! - every run bounded by [`CommandRunner`] (deadline + output caps).

use crate::docker::error::DockerError;
use crate::docker::runner::CommandRunner;
use crate::docker::types::{DockerContainer, DockerLogResult, DockerStats, DockerStatus};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Default number of log lines requested with `--tail`.
pub const LOG_TAIL_DEFAULT: u32 = 200;
/// Upper bound for `--tail`, so a caller cannot ask for an unbounded dump.
pub const LOG_TAIL_MAX: u32 = 500;
/// Per-stream capture cap for `docker ps` output.
pub const PS_OUTPUT_CAP: usize = 256 * 1024;
/// Per-stream capture cap for `docker logs` output.
pub const LOG_OUTPUT_CAP: usize = 64 * 1024;
/// Per-stream capture cap for `docker stop` output.
pub const STOP_OUTPUT_CAP: usize = 16 * 1024;
/// Per-stream capture cap for `docker stats` output (a single JSON row).
pub const STATS_OUTPUT_CAP: usize = 16 * 1024;

/// Wall-clock deadline for `docker ps` probes and listings.
pub const LIST_TIMEOUT: Duration = Duration::from_secs(10);
/// Wall-clock deadline for `docker logs`.
pub const LOGS_TIMEOUT: Duration = Duration::from_secs(15);
/// Wall-clock deadline for `docker stop`: Docker's own graceful period is
/// 10 s by default, plus spawn and teardown overhead.
pub const STOP_TIMEOUT: Duration = Duration::from_secs(30);
/// Wall-clock deadline for `docker stats --no-stream`: the sample itself
/// takes about a second; the rest is CLI startup headroom.
pub const STATS_TIMEOUT: Duration = Duration::from_secs(10);
/// Wall-clock deadline for `open -a Docker`.
pub const DESKTOP_TIMEOUT: Duration = Duration::from_secs(5);

pub struct DockerService {
    runner: Box<dyn CommandRunner>,
    /// Test seam: an explicit CLI path that skips discovery entirely.
    cli_override: Option<PathBuf>,
}

impl DockerService {
    pub fn new(runner: Box<dyn CommandRunner>) -> Self {
        Self {
            runner,
            cli_override: None,
        }
    }

    /// Test seam: run against an explicit CLI path instead of discovery.
    pub fn with_cli(mut self, cli: PathBuf) -> Self {
        self.cli_override = Some(cli);
        self
    }

    fn resolve_cli(&self) -> Option<PathBuf> {
        self.cli_override.clone().or_else(|| self.locate_cli())
    }

    /// Locate the `docker` binary: PATH first, then the GUI-friendly
    /// fallbacks. A Finder-launched app gets a minimal PATH that misses
    /// `/usr/local/bin` and `/opt/homebrew/bin`, so the fallbacks matter.
    pub fn locate_cli(&self) -> Option<PathBuf> {
        self.locate_cli_with(std::env::var_os("PATH").as_deref(), &fallback_dirs())
    }

    /// PATH scan split out for tests: looks for `name` in `path_value`.
    pub fn path_lookup_in(
        &self,
        name: &str,
        path_value: Option<&std::ffi::OsStr>,
    ) -> Option<PathBuf> {
        let path_value = path_value?;
        std::env::split_paths(path_value)
            .map(|dir| dir.join(name))
            .find(|candidate| candidate.is_file())
    }

    /// Discovery split out for tests: PATH scan first, then the fallback
    /// candidates in order.
    pub fn locate_cli_with(
        &self,
        path_value: Option<&std::ffi::OsStr>,
        fallbacks: &[PathBuf],
    ) -> Option<PathBuf> {
        self.path_lookup_in("docker", path_value).or_else(|| {
            fallbacks
                .iter()
                .find(|candidate| candidate.is_file())
                .cloned()
        })
    }

    /// One-shot health probe. Never errors: the view renders from the
    /// returned status instead.
    pub fn status(&self) -> DockerStatus {
        let cli = self.resolve_cli();
        let probe = match cli.as_deref() {
            Some(path) => self.run_list(path).map(|_| ()),
            None => Err(DockerError::CliNotFound),
        };
        status_from_probe(cli, probe)
    }

    /// List running containers in the current Docker context.
    pub fn list_containers(&self) -> Result<Vec<DockerContainer>, DockerError> {
        let cli = self.resolve_cli().ok_or(DockerError::CliNotFound)?;
        self.run_list(&cli)
    }

    /// Bounded log tail for one container. `tail` is clamped to
    /// `[1, LOG_TAIL_MAX]`; `None` means [`LOG_TAIL_DEFAULT`].
    pub fn logs(&self, id: &str, tail: Option<u32>) -> Result<DockerLogResult, DockerError> {
        validate_container_id(id)?;
        let cli = self.resolve_cli().ok_or(DockerError::CliNotFound)?;
        let tail = tail.unwrap_or(LOG_TAIL_DEFAULT).clamp(1, LOG_TAIL_MAX);
        let out = self.runner.run(
            &cli,
            &["logs", "--tail", &tail.to_string(), id],
            LOGS_TIMEOUT,
            LOG_OUTPUT_CAP,
        )?;
        if out.code != Some(0) {
            return Err(classify_failure(&out));
        }
        // `docker logs` sends container stdout to the host's stdout and the
        // container's stderr to the host's stderr; the view shows both.
        let mut text = out.stdout;
        if !out.stderr.is_empty() {
            if !text.is_empty() && !text.ends_with('\n') {
                text.push('\n');
            }
            text.push_str(&out.stderr);
        }
        Ok(DockerLogResult {
            container_id: id.to_string(),
            text,
            truncated: out.truncated,
        })
    }

    /// One-shot live utilization snapshot for one container. `--no-stream`
    /// samples once and exits (unlike the streaming `docker stats`), so a
    /// poller can call this on an interval without overlapping streams.
    pub fn stats(&self, id: &str) -> Result<DockerStats, DockerError> {
        validate_container_id(id)?;
        let cli = self.resolve_cli().ok_or(DockerError::CliNotFound)?;
        let out = self.runner.run(
            &cli,
            &["stats", "--no-stream", "--format", "{{json .}}", id],
            STATS_TIMEOUT,
            STATS_OUTPUT_CAP,
        )?;
        if out.code != Some(0) {
            return Err(classify_failure(&out));
        }
        let line = out
            .stdout
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .ok_or_else(|| {
                DockerError::MalformedOutput("docker stats returned no output".to_string())
            })?;
        parse_stats_row(line).ok_or_else(|| {
            DockerError::MalformedOutput("docker stats returned an unrecognized row".to_string())
        })
    }

    /// Graceful stop: Docker sends SIGTERM and escalates after its own
    /// timeout. The ID must be the exact container ID, never a name.
    pub fn stop(&self, id: &str) -> Result<(), DockerError> {
        validate_container_id(id)?;
        let cli = self.resolve_cli().ok_or(DockerError::CliNotFound)?;
        let out = self
            .runner
            .run(&cli, &["stop", id], STOP_TIMEOUT, STOP_OUTPUT_CAP)?;
        if out.code != Some(0) {
            return Err(classify_failure(&out));
        }
        Ok(())
    }

    /// Launch or activate Docker Desktop (macOS only). Does not need the CLI.
    #[cfg(target_os = "macos")]
    pub fn open_desktop(&self) -> Result<(), DockerError> {
        self.open_desktop_inner(Path::new("/Applications/Docker.app"))
    }

    /// Launch or activate Docker Desktop (macOS only). Does not need the CLI.
    #[cfg(not(target_os = "macos"))]
    pub fn open_desktop(&self) -> Result<(), DockerError> {
        Err(DockerError::Platform(
            "Opening Docker Desktop is only supported on macOS".to_string(),
        ))
    }

    /// Inner desktop open with an injectable app path, so the
    /// "not installed" branch is testable without touching `/Applications`.
    #[cfg(target_os = "macos")]
    pub fn open_desktop_inner(&self, app_path: &Path) -> Result<(), DockerError> {
        if !app_path.exists() {
            return Err(DockerError::Platform(format!(
                "Docker Desktop is not installed at {}",
                app_path.display()
            )));
        }
        let out = self.runner.run(
            Path::new("/usr/bin/open"),
            &["-a", "Docker"],
            DESKTOP_TIMEOUT,
            STOP_OUTPUT_CAP,
        )?;
        if out.code != Some(0) {
            return Err(classify_failure(&out));
        }
        Ok(())
    }

    /// Inner desktop open with an injectable app path, so the
    /// "not installed" branch is testable without touching `/Applications`.
    #[cfg(not(target_os = "macos"))]
    pub fn open_desktop_inner(&self, app_path: &Path) -> Result<(), DockerError> {
        let _ = app_path;
        Err(DockerError::Platform(
            "Opening Docker Desktop is only supported on macOS".to_string(),
        ))
    }

    fn run_list(&self, cli: &Path) -> Result<Vec<DockerContainer>, DockerError> {
        let out = self.runner.run(
            cli,
            &[
                "ps",
                "--filter",
                "status=running",
                "--no-trunc",
                "--format",
                "{{json .}}",
            ],
            LIST_TIMEOUT,
            PS_OUTPUT_CAP,
        )?;
        if out.code != Some(0) {
            return Err(classify_failure(&out));
        }
        Ok(parse_ps_output(&out.stdout)
            .into_iter()
            .filter(|row| row.state == "running")
            .collect())
    }
}

/// Pure status composition: CLI discovery result + probe outcome → status.
pub fn status_from_probe(cli: Option<PathBuf>, probe: Result<(), DockerError>) -> DockerStatus {
    match cli {
        None => DockerStatus {
            cli_found: false,
            cli_path: None,
            daemon_reachable: false,
            error: Some("Docker CLI not found.".to_string()),
        },
        Some(path) => match probe {
            Ok(()) => DockerStatus {
                cli_found: true,
                cli_path: Some(path.display().to_string()),
                daemon_reachable: true,
                error: None,
            },
            Err(err) => DockerStatus {
                cli_found: true,
                cli_path: Some(path.display().to_string()),
                daemon_reachable: false,
                error: Some(err.to_string()),
            },
        },
    }
}

/// Fallback CLI locations tried when PATH has no `docker` (GUI launch has a
/// minimal PATH). Order matters: Docker Desktop's symlink first.
pub fn fallback_dirs() -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from("/usr/local/bin/docker"),
        PathBuf::from("/opt/homebrew/bin/docker"),
    ];
    if let Some(home) = dirs::home_dir() {
        dirs.push(home.join(".docker/bin/docker"));
    }
    dirs.push(PathBuf::from(
        "/Applications/Docker.app/Contents/Resources/bin/docker",
    ));
    dirs
}

/// Validate a container ID before it reaches the CLI: exactly 12 or 64
/// lowercase hexadecimal characters. Anything else is rejected — the ID is
/// passed as a single argv element, but strict validation keeps only IDs
/// Docker itself would print and blocks injection-shaped input outright.
pub fn validate_container_id(id: &str) -> Result<(), DockerError> {
    let valid_length = id.len() == 12 || id.len() == 64;
    let valid_chars = id
        .bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if valid_length && valid_chars {
        Ok(())
    } else {
        Err(DockerError::Validation(format!(
            "Invalid container ID: expected 12 or 64 lowercase hexadecimal characters, got {} characters",
            id.chars().count()
        )))
    }
}

/// One `docker ps --format '{{json .}}'` row. Docker's JSON uses its Go
/// field names; everything but the ID is optional so a partial row never
/// drops the whole listing.
#[derive(serde::Deserialize)]
struct PsRow {
    #[serde(rename = "ID")]
    id: String,
    #[serde(default, rename = "Names")]
    names: String,
    #[serde(default, rename = "Image")]
    image: String,
    #[serde(default, rename = "State")]
    state: String,
    #[serde(default, rename = "Status")]
    status: String,
    #[serde(default, rename = "Ports")]
    ports: String,
    /// Docker renders labels as a comma-joined `key=value` string.
    #[serde(default, rename = "Labels")]
    labels: String,
}

/// The label Compose writes on every container it manages.
const COMPOSE_PROJECT_LABEL: &str = "com.docker.compose.project";

/// Extract the Compose project name from a `docker ps` `Labels` string.
///
/// Docker joins labels with commas, but label *values* may themselves
/// contain commas (e.g. `depends_on=a:x,b:y` or timestamp values), so plain
/// splitting is ambiguous. Compose project names are single tokens with no
/// whitespace, so: match the key exactly (never the
/// `com.docker.compose.project.*` variants), take the first match, and
/// reject empty or whitespace-containing values — those are fragments of a
/// longer value split at an embedded comma, not a project name.
pub fn extract_compose_project(labels: &str) -> Option<String> {
    for part in labels.split(',') {
        let Some((key, value)) = part.split_once('=') else {
            continue;
        };
        if key != COMPOSE_PROJECT_LABEL {
            continue;
        }
        let value = value.trim();
        if value.is_empty() || value.chars().any(char::is_whitespace) {
            return None;
        }
        return Some(value.to_string());
    }
    None
}

/// Parse one `docker ps --format '{{json .}}'` line.
pub fn parse_ps_row(line: &str) -> Option<DockerContainer> {
    let row: PsRow = serde_json::from_str(line).ok()?;
    Some(DockerContainer {
        id: row.id,
        names: split_docker_list(&row.names),
        image: row.image,
        state: row.state,
        status: row.status,
        ports: split_docker_list(&row.ports),
        project: extract_compose_project(&row.labels),
    })
}

/// Parse the full `docker ps` output, skipping blank and malformed lines.
pub fn parse_ps_output(stdout: &str) -> Vec<DockerContainer> {
    stdout
        .lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(parse_ps_row)
        .collect()
}

/// Docker joins multi-value ps fields (names, ports) with commas.
fn split_docker_list(value: &str) -> Vec<String> {
    value
        .split(',')
        .map(|part| part.trim())
        .filter(|part| !part.is_empty())
        .map(|part| part.to_string())
        .collect()
}

/// One `docker stats --format '{{json .}}'` row. Docker's JSON uses its Go
/// field names; everything is optional so a partial row never drops the
/// whole snapshot.
#[derive(serde::Deserialize)]
struct StatsRow {
    #[serde(default, rename = "ID")]
    id: String,
    #[serde(default, rename = "Name")]
    name: String,
    #[serde(default, rename = "CPUPerc")]
    cpu_percent: String,
    #[serde(default, rename = "MemUsage")]
    memory_usage: String,
    #[serde(default, rename = "MemPerc")]
    memory_percent: String,
    /// Rendered as `input / output` (received / sent).
    #[serde(default, rename = "NetIO")]
    net_io: String,
    /// Rendered as `read / write`. Older Docker versions and some platforms
    /// omit the field entirely.
    #[serde(default, rename = "BlockIO")]
    block_io: String,
}

/// Parse one `docker stats --format '{{json .}}'` line.
pub fn parse_stats_row(line: &str) -> Option<DockerStats> {
    let row: StatsRow = serde_json::from_str(line).ok()?;
    let (network_rx, network_tx) = split_docker_pair(&row.net_io);
    let (block_read, block_write) = split_docker_pair(&row.block_io);
    Some(DockerStats {
        container_id: row.id,
        name: row.name,
        cpu_percent: row.cpu_percent,
        memory_usage: row.memory_usage,
        memory_percent: row.memory_percent,
        network_rx,
        network_tx,
        block_read,
        block_write,
    })
}

/// Split a Docker `first / second` pair (NetIO, BlockIO) into its halves.
/// A missing, empty, or malformed value yields `(None, None)` — the row
/// still parses, the pair simply is not shown.
fn split_docker_pair(value: &str) -> (Option<String>, Option<String>) {
    match value.trim().split_once('/') {
        Some((first, second)) => (
            Some(first.trim().to_string()),
            Some(second.trim().to_string()),
        ),
        None => (None, None),
    }
}

/// Classify a non-zero exit: daemon-unreachable messages become a typed
/// [`DockerError::DaemonUnreachable`]; anything else is a plain failure.
pub fn classify_failure(output: &crate::docker::runner::CommandOutput) -> DockerError {
    let lowered = output.stderr.to_lowercase();
    if lowered.contains("cannot connect to the docker daemon")
        || lowered.contains("is the docker daemon running")
    {
        return DockerError::DaemonUnreachable(output.stderr.trim().to_string());
    }
    DockerError::CommandFailed {
        code: output.code,
        stderr: output.stderr.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::docker::runner::{fake::FakeCommandRunner, CommandOutput};
    use std::ffi::OsStr;

    /// Arbitrary path used through the `with_cli` seam; never spawned.
    const FAKE_CLI: &str = "/sherlock/fixtures/fake-docker";

    const PS_ROW_RUNNING: &str = r#"{"Command":"/docker-entrypoint.sh","CreatedAt":"2026-12-20T10:00:00.000000000Z","ID":"a3f8c1d2e4b5a6c7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901234567890","Image":"nginx:1.27","Labels":"com.example=tier=web","LocalVolumeTemplate":"","Mounts":[],"Names":"web-1,api-gateway","Networks":{"networks":{}},"Ports":"0.0.0.0:8080->80/tcp, :::8080->80/tcp","RunningFor":"2 hours ago","Size":"0B (virtual 188MB)","State":"running","Status":"Up 2 hours"}"#;

    const PS_ROW_EXITED: &str = r#"{"Command":"redis-server","CreatedAt":"2026-12-19T08:00:00.000000000Z","ID":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","Image":"redis:7","Labels":"","LocalVolumeTemplate":"","Mounts":[],"Names":"cache","Networks":{"networks":{}},"Ports":"","RunningFor":"2 days ago","Size":"1.2kB (virtual 117MB)","State":"exited","Status":"Exited (0) 2 days ago"}"#;

    /// A Compose-managed running container. Its `Labels` string deliberately
    /// includes the tricky neighbours a real `docker ps` emits: `depends_on`
    /// values contain commas, and `project.config_files` /
    /// `project.working_dir` are near-miss keys whose values also contain
    /// commas. Only the exact `com.docker.compose.project` key counts.
    const PS_ROW_COMPOSE: &str = r#"{"Command":"docker-entrypoint.sh","CreatedAt":"2026-12-20T09:00:00.000000000Z","ID":"c0ffee0000000000000000000000000000000000000000000000000000000000","Image":"mystack-web","Labels":"com.docker.compose.config-hash=3b65f785,com.docker.compose.depends_on=db:service_healthy:false,redis:service_healthy:false,com.docker.compose.project.config_files=/srv/app/docker-compose.yml,/srv/app/override.yml,com.docker.compose.project.working_dir=/srv/app,com.docker.compose.project=mystack,com.docker.compose.service=web,com.docker.compose.version=2.29.0","Names":"web-1","Networks":{"networks":{}},"Ports":"0.0.0.0:8080->80/tcp","RunningFor":"1 hour ago","Size":"0B","State":"running","Status":"Up 1 hour"}"#;

    /// The `Labels` value of [`PS_ROW_COMPOSE`], for direct extraction tests.
    const LABELS_COMPOSE: &str = "com.docker.compose.config-hash=3b65f785,com.docker.compose.depends_on=db:service_healthy:false,redis:service_healthy:false,com.docker.compose.project.config_files=/srv/app/docker-compose.yml,/srv/app/override.yml,com.docker.compose.project.working_dir=/srv/app,com.docker.compose.project=mystack,com.docker.compose.service=web,com.docker.compose.version=2.29.0";

    const ID_64: &str = "a3f8c1d2e4b5a6c7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901234567890";
    const ID_12: &str = "a3f8c1d2e4b5";

    fn fixture_service(
        results: Vec<Result<CommandOutput, DockerError>>,
    ) -> (DockerService, FakeCommandRunner) {
        let fake = FakeCommandRunner::new(results);
        let service = DockerService::new(Box::new(fake.clone())).with_cli(PathBuf::from(FAKE_CLI));
        (service, fake)
    }

    fn unique_temp_dir(label: &str) -> PathBuf {
        static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "sherlock-docker-test-{label}-{}-{n}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    // ── status ────────────────────────────────────────────────────────────

    #[test]
    fn status_reports_reachable_when_probe_succeeds() {
        let (service, fake) = fixture_service(vec![Ok(CommandOutput::ok(""))]);
        let status = service.status();
        assert!(status.cli_found);
        assert_eq!(status.cli_path.as_deref(), Some(FAKE_CLI));
        assert!(status.daemon_reachable);
        assert_eq!(status.error, None);
        let (program, args) = fake.call(0);
        assert_eq!(program, FAKE_CLI);
        assert_eq!(
            args,
            vec![
                "ps",
                "--filter",
                "status=running",
                "--no-trunc",
                "--format",
                "{{json .}}"
            ]
        );
    }

    #[test]
    fn status_reports_daemon_unreachable_with_cli_message() {
        let (service, _fake) = fixture_service(vec![Ok(CommandOutput::fail(
            1,
            "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
        ))]);
        let status = service.status();
        assert!(status.cli_found);
        assert!(!status.daemon_reachable);
        assert!(
            status
                .error
                .as_deref()
                .unwrap()
                .contains("Cannot connect to the Docker daemon"),
            "got {:?}",
            status.error
        );
    }

    #[test]
    fn status_maps_other_probe_failure_to_unreachable_with_detail() {
        let (service, _fake) =
            fixture_service(vec![Ok(CommandOutput::fail(125, "permission denied"))]);
        let status = service.status();
        assert!(status.cli_found);
        assert!(!status.daemon_reachable);
        assert!(status
            .error
            .as_deref()
            .unwrap()
            .contains("permission denied"));
    }

    #[test]
    fn status_from_probe_composes_cli_missing() {
        let status = status_from_probe(None, Err(DockerError::CliNotFound));
        assert!(!status.cli_found);
        assert_eq!(status.cli_path, None);
        assert!(!status.daemon_reachable);
        assert!(status.error.is_some());
    }

    #[test]
    fn status_from_probe_composes_reachable() {
        let status = status_from_probe(Some(PathBuf::from("/x/docker")), Ok(()));
        assert!(status.cli_found);
        assert_eq!(status.cli_path.as_deref(), Some("/x/docker"));
        assert!(status.daemon_reachable);
        assert_eq!(status.error, None);
    }

    // ── list ──────────────────────────────────────────────────────────────

    #[test]
    fn list_parses_ps_rows_into_containers() {
        let (service, fake) = fixture_service(vec![Ok(CommandOutput::ok(&format!(
            "{PS_ROW_RUNNING}\n{PS_ROW_EXITED}\n"
        )))]);
        let containers = service.list_containers().expect("list");
        assert_eq!(containers.len(), 1);
        assert_eq!(
            containers[0],
            DockerContainer {
                id: ID_64.to_string(),
                names: vec!["web-1".to_string(), "api-gateway".to_string()],
                image: "nginx:1.27".to_string(),
                state: "running".to_string(),
                status: "Up 2 hours".to_string(),
                ports: vec![
                    "0.0.0.0:8080->80/tcp".to_string(),
                    ":::8080->80/tcp".to_string()
                ],
                // PS_ROW_RUNNING carries no `com.docker.compose.project` label.
                project: None,
            }
        );
        let (program, args) = fake.call(0);
        assert_eq!(program, FAKE_CLI);
        assert_eq!(
            args,
            vec![
                "ps",
                "--filter",
                "status=running",
                "--no-trunc",
                "--format",
                "{{json .}}"
            ]
        );
    }

    #[test]
    fn list_is_empty_when_no_containers_exist() {
        let (service, _fake) = fixture_service(vec![Ok(CommandOutput::ok(""))]);
        let containers = service.list_containers().expect("list");
        assert!(containers.is_empty());
    }

    #[test]
    fn list_skips_blank_and_malformed_lines() {
        let (service, _fake) = fixture_service(vec![Ok(CommandOutput::ok(&format!(
            "\nnot json at all\n{PS_ROW_RUNNING}\n\n"
        )))]);
        let containers = service.list_containers().expect("list");
        assert_eq!(containers.len(), 1);
        assert_eq!(containers[0].id, ID_64);
    }

    #[test]
    fn list_maps_daemon_unreachable_to_typed_error() {
        let (service, _fake) = fixture_service(vec![Ok(CommandOutput::fail(
            1,
            "Cannot connect to the Docker daemon. Is the docker daemon running?",
        ))]);
        let err = service.list_containers().expect_err("daemon down");
        assert!(
            matches!(err, DockerError::DaemonUnreachable(_)),
            "got {err:?}"
        );
    }

    #[test]
    fn list_maps_other_failures_to_command_failed() {
        let (service, _fake) = fixture_service(vec![Ok(CommandOutput::fail(1, "boom"))]);
        let err = service.list_containers().expect_err("failed");
        assert!(
            matches!(&err, DockerError::CommandFailed { code: Some(1), stderr } if stderr == "boom"),
            "got {err:?}"
        );
    }

    // ── logs ──────────────────────────────────────────────────────────────

    #[test]
    fn logs_builds_fixed_args_and_joins_streams() {
        let (service, fake) = fixture_service(vec![Ok(CommandOutput {
            stdout: "line1\nline2\n".to_string(),
            stderr: "warn: x\n".to_string(),
            code: Some(0),
            truncated: false,
        })]);
        let result = service.logs(ID_64, None).expect("logs");
        assert_eq!(result.container_id, ID_64);
        assert_eq!(result.text, "line1\nline2\nwarn: x\n");
        assert!(!result.truncated);
        let (_, args) = fake.call(0);
        assert_eq!(args, vec!["logs", "--tail", "200", ID_64]);
    }

    #[test]
    fn logs_clamps_tail_to_supported_range() {
        // None → default 200
        let (service, fake) = fixture_service(vec![Ok(CommandOutput::ok(""))]);
        service.logs(ID_64, None).expect("logs");
        assert_eq!(fake.call(0).1[2], "200");

        // Above max → clamped
        let (service, fake) = fixture_service(vec![Ok(CommandOutput::ok(""))]);
        service.logs(ID_64, Some(9999)).expect("logs");
        assert_eq!(fake.call(0).1[2], "500");

        // Below min → clamped to 1
        let (service, fake) = fixture_service(vec![Ok(CommandOutput::ok(""))]);
        service.logs(ID_64, Some(0)).expect("logs");
        assert_eq!(fake.call(0).1[2], "1");
    }

    #[test]
    fn logs_propagates_truncation_flag() {
        let (service, _fake) = fixture_service(vec![Ok(CommandOutput {
            stdout: "x".repeat(10),
            stderr: String::new(),
            code: Some(0),
            truncated: true,
        })]);
        let result = service.logs(ID_64, None).expect("logs");
        assert!(result.truncated);
    }

    #[test]
    fn logs_maps_daemon_unreachable() {
        let (service, _fake) = fixture_service(vec![Ok(CommandOutput::fail(
            1,
            "Cannot connect to the Docker daemon",
        ))]);
        let err = service.logs(ID_64, None).expect_err("daemon down");
        assert!(
            matches!(err, DockerError::DaemonUnreachable(_)),
            "got {err:?}"
        );
    }

    #[test]
    fn logs_rejects_invalid_ids_before_spawning() {
        for bad in invalid_ids() {
            let (service, fake) = fixture_service(vec![]);
            let err = service.logs(bad, None).expect_err("must reject");
            assert!(
                matches!(err, DockerError::Validation(_)),
                "got {err:?} for {bad:?}"
            );
            assert_eq!(fake.call_count(), 0, "spawned for {bad:?}");
        }
    }

    // ── stats ────────────────────────────────────────────────────────────

    /// A realistic `docker stats --no-stream --format '{{json .}}'` row.
    const STATS_ROW: &str = r#"{"BlockIO":"1.05MB / 0B","CPUPerc":"2.50%","ID":"a3f8c1d2e4b5a6c7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901234567890","MemPerc":"3.21%","MemUsage":"256MiB / 7.77GiB","Name":"web-1","NetIO":"1.1kB / 500B","PIDs":"12"}"#;

    #[test]
    fn stats_builds_fixed_args_and_parses_the_snapshot() {
        let (service, fake) = fixture_service(vec![Ok(CommandOutput::ok(STATS_ROW))]);
        let stats = service.stats(ID_64).expect("stats");
        assert_eq!(stats.container_id, ID_64);
        assert_eq!(stats.name, "web-1");
        assert_eq!(stats.cpu_percent, "2.50%");
        assert_eq!(stats.memory_usage, "256MiB / 7.77GiB");
        assert_eq!(stats.memory_percent, "3.21%");
        // NetIO is input/output (received/sent); BlockIO is read/write.
        assert_eq!(stats.network_rx.as_deref(), Some("1.1kB"));
        assert_eq!(stats.network_tx.as_deref(), Some("500B"));
        assert_eq!(stats.block_read.as_deref(), Some("1.05MB"));
        assert_eq!(stats.block_write.as_deref(), Some("0B"));
        let (program, args) = fake.call(0);
        assert_eq!(program, FAKE_CLI);
        assert_eq!(
            args,
            vec!["stats", "--no-stream", "--format", "{{json .}}", ID_64]
        );
    }

    #[test]
    fn stats_degrades_missing_or_malformed_pairs_to_none() {
        // Older Docker versions and some platforms omit `BlockIO` entirely,
        // and a malformed pair must never drop the whole row.
        let row = r#"{"CPUPerc":"0.50%","ID":"a3f8c1d2e4b5a6c7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901234567890","MemPerc":"1.00%","MemUsage":"10MiB / 1GiB","Name":"cache","NetIO":"garbage-no-slash"}"#;
        let (service, _fake) = fixture_service(vec![Ok(CommandOutput::ok(row))]);
        let stats = service.stats(ID_64).expect("stats");
        assert_eq!(stats.cpu_percent, "0.50%");
        assert_eq!(stats.memory_usage, "10MiB / 1GiB");
        assert_eq!(stats.network_rx, None);
        assert_eq!(stats.network_tx, None);
        assert_eq!(stats.block_read, None);
        assert_eq!(stats.block_write, None);
    }

    #[test]
    fn stats_maps_daemon_unreachable() {
        let (service, _fake) = fixture_service(vec![Ok(CommandOutput::fail(
            1,
            "Cannot connect to the Docker daemon",
        ))]);
        let err = service.stats(ID_64).expect_err("daemon down");
        assert!(
            matches!(err, DockerError::DaemonUnreachable(_)),
            "got {err:?}"
        );
    }

    #[test]
    fn stats_maps_missing_container_to_command_failed() {
        let (service, _fake) = fixture_service(vec![Ok(CommandOutput::fail(
            1,
            &format!("Error: No such container: {ID_64}"),
        ))]);
        let err = service.stats(ID_64).expect_err("gone");
        assert!(
            matches!(&err, DockerError::CommandFailed { code: Some(1), .. }),
            "got {err:?}"
        );
    }

    #[test]
    fn stats_rejects_unparseable_output_instead_of_returning_empty_stats() {
        // Exit 0 but no parseable row: surface a typed malformed-output
        // error, never empty stats the detail view would render as zeros.
        let (service, _fake) = fixture_service(vec![Ok(CommandOutput::ok("not json"))]);
        let err = service.stats(ID_64).expect_err("garbage");
        assert!(
            matches!(err, DockerError::MalformedOutput(_)),
            "got {err:?}"
        );
    }

    #[test]
    fn stats_rejects_empty_output() {
        let (service, _fake) = fixture_service(vec![Ok(CommandOutput::ok(""))]);
        let err = service.stats(ID_64).expect_err("empty");
        assert!(
            matches!(err, DockerError::MalformedOutput(_)),
            "got {err:?}"
        );
    }

    #[test]
    fn stats_rejects_invalid_ids_before_spawning() {
        for bad in invalid_ids() {
            let (service, fake) = fixture_service(vec![]);
            let err = service.stats(bad).expect_err("must reject");
            assert!(
                matches!(err, DockerError::Validation(_)),
                "got {err:?} for {bad:?}"
            );
            assert_eq!(fake.call_count(), 0, "spawned for {bad:?}");
        }
    }

    // ── stop ──────────────────────────────────────────────────────────────

    #[test]
    fn stop_invokes_graceful_stop_with_exact_id() {
        let (service, fake) = fixture_service(vec![Ok(CommandOutput::ok(""))]);
        service.stop(ID_64).expect("stop");
        let (program, args) = fake.call(0);
        assert_eq!(program, FAKE_CLI);
        assert_eq!(args, vec!["stop", ID_64]);
    }

    #[test]
    fn stop_maps_failure_to_command_failed() {
        let (service, _fake) = fixture_service(vec![Ok(CommandOutput::fail(
            1,
            &format!("Error: No such container: {ID_64}"),
        ))]);
        let err = service.stop(ID_64).expect_err("failed");
        assert!(
            matches!(&err, DockerError::CommandFailed { code: Some(1), .. }),
            "got {err:?}"
        );
    }

    #[test]
    fn stop_rejects_invalid_ids_before_spawning() {
        for bad in invalid_ids() {
            let (service, fake) = fixture_service(vec![]);
            let err = service.stop(bad).expect_err("must reject");
            assert!(
                matches!(err, DockerError::Validation(_)),
                "got {err:?} for {bad:?}"
            );
            assert_eq!(fake.call_count(), 0, "spawned for {bad:?}");
        }
    }

    // ── validation ────────────────────────────────────────────────────────

    fn invalid_ids() -> Vec<&'static str> {
        vec![
            "",
            "abc",
            "a3f8c1d2e4b",   // 11 chars
            "a3f8c1d2e4b56", // 13 chars
            "ABCDEF123456",  // uppercase
            "a3f8c1d2e4b5a6c7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f90123456789g", // non-hex (65)
            "a3f8 c1d2e4b5", // space
            "abc;rm -rf /",  // shell metacharacters
            "$(whoami)",     // command substitution shape
            "--help",        // flag shape
        ]
    }

    #[test]
    fn validate_container_id_accepts_12_and_64_lowercase_hex() {
        assert!(validate_container_id(ID_12).is_ok());
        assert!(validate_container_id(ID_64).is_ok());
        assert!(validate_container_id(&"0".repeat(64)).is_ok());
        assert!(validate_container_id("abcdef012345").is_ok());
    }

    #[test]
    fn validate_container_id_rejects_everything_else() {
        for bad in invalid_ids() {
            assert!(validate_container_id(bad).is_err(), "accepted {bad:?}");
        }
        // Wrong lengths around the two accepted sizes.
        assert!(validate_container_id(&"a".repeat(11)).is_err());
        assert!(validate_container_id(&"a".repeat(13)).is_err());
        assert!(validate_container_id(&"a".repeat(63)).is_err());
        assert!(validate_container_id(&"a".repeat(65)).is_err());
    }

    // ── parsing ───────────────────────────────────────────────────────────

    #[test]
    fn parse_ps_row_splits_names_and_ports() {
        let row = parse_ps_row(PS_ROW_RUNNING).expect("row");
        assert_eq!(
            row.names,
            vec!["web-1".to_string(), "api-gateway".to_string()]
        );
        assert_eq!(
            row.ports,
            vec![
                "0.0.0.0:8080->80/tcp".to_string(),
                ":::8080->80/tcp".to_string()
            ]
        );
        assert_eq!(row.state, "running");
        assert_eq!(row.image, "nginx:1.27");
    }

    #[test]
    fn parse_ps_row_handles_empty_ports_and_single_name() {
        let row = parse_ps_row(PS_ROW_EXITED).expect("row");
        assert_eq!(row.names, vec!["cache".to_string()]);
        assert!(row.ports.is_empty());
        assert_eq!(row.state, "exited");
    }

    #[test]
    fn parse_ps_output_skips_garbage() {
        let containers = parse_ps_output(&format!("garbage\n\n{PS_ROW_RUNNING}\n{PS_ROW_EXITED}"));
        assert_eq!(containers.len(), 2);
    }

    #[test]
    fn parse_ps_output_is_empty_for_empty_input() {
        assert!(parse_ps_output("").is_empty());
        assert!(parse_ps_output("\n\n").is_empty());
    }

    #[test]
    fn parse_stats_row_extracts_all_metrics() {
        let stats = parse_stats_row(STATS_ROW).expect("row");
        assert_eq!(stats.container_id, ID_64);
        assert_eq!(stats.name, "web-1");
        assert_eq!(stats.cpu_percent, "2.50%");
        assert_eq!(stats.network_rx.as_deref(), Some("1.1kB"));
        assert_eq!(stats.network_tx.as_deref(), Some("500B"));
        assert_eq!(stats.block_read.as_deref(), Some("1.05MB"));
        assert_eq!(stats.block_write.as_deref(), Some("0B"));
    }

    #[test]
    fn parse_stats_row_defaults_missing_fields() {
        // A row carrying only the ID: every metric degrades to an empty
        // string or None instead of failing the parse.
        let stats = parse_stats_row(r#"{"ID":"abcdef012345"}"#).expect("row");
        assert_eq!(stats.container_id, "abcdef012345");
        assert_eq!(stats.name, "");
        assert_eq!(stats.cpu_percent, "");
        assert_eq!(stats.memory_usage, "");
        assert_eq!(stats.network_rx, None);
        assert_eq!(stats.block_read, None);
    }

    #[test]
    fn parse_stats_row_rejects_garbage() {
        assert!(parse_stats_row("not json").is_none());
        assert!(parse_stats_row("").is_none());
    }

    // ── compose project extraction ───────────────────────────────────────

    #[test]
    fn extract_compose_project_reads_the_exact_key_not_similar_ones() {
        // `depends_on` and `project.config_files` values contain commas, and
        // `project.config_files` / `project.working_dir` are near-miss keys;
        // only the exact `com.docker.compose.project` key yields the project.
        assert_eq!(
            extract_compose_project(LABELS_COMPOSE),
            Some("mystack".to_string())
        );
    }

    #[test]
    fn extract_compose_project_returns_none_without_the_label() {
        assert_eq!(extract_compose_project(""), None);
        assert_eq!(extract_compose_project("com.example=tier=web"), None);
        // Only the `project.*` variants present: not the project label itself.
        assert_eq!(
            extract_compose_project(
                "com.docker.compose.project.config_files=/a.yml,com.docker.compose.project.working_dir=/srv"
            ),
            None
        );
    }

    #[test]
    fn extract_compose_project_rejects_empty_or_whitespace_values() {
        // Compose project names are single tokens; an empty or whitespace
        // value is not a project (it is a hand-edited or split fragment).
        assert_eq!(extract_compose_project("com.docker.compose.project="), None);
        assert_eq!(
            extract_compose_project("com.docker.compose.project=my project"),
            None
        );
    }

    #[test]
    fn parse_ps_row_extracts_compose_project() {
        let row = parse_ps_row(PS_ROW_COMPOSE).expect("row");
        assert_eq!(row.project, Some("mystack".to_string()));
        assert_eq!(row.names, vec!["web-1".to_string()]);
        assert_eq!(row.state, "running");
    }

    #[test]
    fn parse_ps_row_without_compose_labels_has_no_project() {
        let row = parse_ps_row(PS_ROW_RUNNING).expect("row");
        assert_eq!(row.project, None);
    }

    #[test]
    fn list_extracts_projects_from_a_single_listing_request() {
        let (service, fake) = fixture_service(vec![Ok(CommandOutput::ok(&format!(
            "{PS_ROW_COMPOSE}\n{PS_ROW_RUNNING}\n"
        )))]);
        let containers = service.list_containers().expect("list");
        assert_eq!(containers.len(), 2);
        assert_eq!(containers[0].project, Some("mystack".to_string()));
        assert_eq!(containers[1].project, None);
        assert_eq!(
            fake.call_count(),
            1,
            "grouping must never add per-container listing calls"
        );
    }

    // ── failure classification ────────────────────────────────────────────

    #[test]
    fn classify_failure_detects_daemon_unreachable_case_insensitively() {
        let err = classify_failure(&CommandOutput::fail(
            1,
            "CANNOT CONNECT TO THE DOCKER DAEMON at unix:///x. Is the docker daemon running?",
        ));
        assert!(
            matches!(err, DockerError::DaemonUnreachable(_)),
            "got {err:?}"
        );
    }

    #[test]
    fn classify_failure_passes_other_errors_through() {
        let err = classify_failure(&CommandOutput::fail(1, "permission denied"));
        assert!(
            matches!(&err, DockerError::CommandFailed { code: Some(1), stderr } if stderr == "permission denied"),
            "got {err:?}"
        );
    }

    // ── CLI discovery ─────────────────────────────────────────────────────

    #[test]
    fn path_lookup_finds_binary_in_path() {
        let dir = unique_temp_dir("path-hit");
        std::fs::write(dir.join("docker"), b"#!/bin/sh\n").expect("write fake docker");
        let service = DockerService::new(Box::new(FakeCommandRunner::new(vec![])));
        assert_eq!(
            service.path_lookup_in("docker", Some(dir.as_os_str())),
            Some(dir.join("docker"))
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn path_lookup_misses_when_absent_or_path_unset() {
        let dir = unique_temp_dir("path-miss");
        let service = DockerService::new(Box::new(FakeCommandRunner::new(vec![])));
        assert_eq!(
            service.path_lookup_in("docker", Some(dir.as_os_str())),
            None
        );
        assert_eq!(service.path_lookup_in("docker", None), None);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn fallback_dirs_cover_known_docker_locations() {
        let dirs = fallback_dirs();
        assert!(dirs.contains(&PathBuf::from("/usr/local/bin/docker")));
        assert!(dirs.contains(&PathBuf::from("/opt/homebrew/bin/docker")));
        assert!(
            dirs.iter()
                .any(|p| p.to_string_lossy().ends_with(".docker/bin/docker")),
            "missing ~/.docker/bin/docker in {dirs:?}"
        );
        assert!(dirs.contains(&PathBuf::from(
            "/Applications/Docker.app/Contents/Resources/bin/docker"
        )));
    }

    #[test]
    fn locate_cli_prefers_path_then_fallbacks_then_none() {
        let service = DockerService::new(Box::new(FakeCommandRunner::new(vec![])));

        // PATH hit wins over fallbacks.
        let dir = unique_temp_dir("locate-path");
        std::fs::write(dir.join("docker"), b"#!/bin/sh\n").expect("write");
        assert_eq!(
            service.locate_cli_with(
                Some(dir.as_os_str()),
                &[PathBuf::from("/nonexistent/sherlock/docker")]
            ),
            Some(dir.join("docker"))
        );

        // PATH miss falls through to the first existing fallback.
        let fb = unique_temp_dir("locate-fallback");
        std::fs::write(fb.join("docker"), b"#!/bin/sh\n").expect("write");
        assert_eq!(
            service.locate_cli_with(
                Some(OsStr::new("/nonexistent/sherlock/path")),
                &[
                    PathBuf::from("/nonexistent/sherlock/docker"),
                    fb.join("docker")
                ]
            ),
            Some(fb.join("docker"))
        );

        // Nothing anywhere → None.
        assert_eq!(service.locate_cli_with(None, &[]), None);

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&fb).ok();
    }

    // ── Docker Desktop ────────────────────────────────────────────────────

    #[test]
    fn open_desktop_inner_reports_missing_app_without_spawning() {
        let (service, fake) = fixture_service(vec![]);
        let err = service
            .open_desktop_inner(Path::new("/nonexistent/sherlock/Docker.app"))
            .expect_err("must report missing app");
        assert!(matches!(err, DockerError::Platform(_)), "got {err:?}");
        assert_eq!(fake.call_count(), 0);
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn open_desktop_is_macos_only() {
        let service = DockerService::new(Box::new(FakeCommandRunner::new(vec![])));
        let err = service.open_desktop().expect_err("unsupported");
        assert!(matches!(err, DockerError::Platform(_)), "got {err:?}");
    }

    // ── fixture runner ────────────────────────────────────────────────────

    #[test]
    fn fake_runner_records_calls_and_replays_results() {
        let fake = FakeCommandRunner::new(vec![Ok(CommandOutput::ok("x"))]);
        fake.run(
            Path::new("/bin/echo"),
            &["a", "b"],
            Duration::from_secs(1),
            10,
        )
        .expect("run");
        assert_eq!(
            fake.call(0),
            (
                "/bin/echo".to_string(),
                vec!["a".to_string(), "b".to_string()]
            )
        );
        assert_eq!(fake.call_count(), 1);
    }
}
