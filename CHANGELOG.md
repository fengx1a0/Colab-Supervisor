# Changelog

**English** · [简体中文](./docs/CHANGELOG.zh-CN.md)

All notable changes to **Colab Supervisor** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.2.1] - 2026-12-30

### Fixed
- **False `QUOTA_OR_ENTITLEMENT_DENIED (400)` When Clicking Mount Drive on a Fresh VM**: Fixed `mount()` and `completeDrive()` handling of Google Colab's `POST /tun/m/credentials-propagation/<endpoint>?dryrun=false`, which returns `HTTP 400 Bad Request` on brand-new VMs before browser consent (whereas `dryrun=true` returns `HTTP 200` with `unauthorized_redirect_uri`, and `dryrun=false` returns `HTTP 200` `{ success: true }` once approved). `mount()` now seamlessly falls back to `dryrun=true` to mint the consent URL when `dryrun=false` returns `400`, and `classifyColabError` scopes `QUOTA_OR_ENTITLEMENT_DENIED` strictly to `assign` requests.

---

## [1.2.0] - 2026-12-25

### Added
- **Per-VM Persistent Keepalive Pinning (`pinKeepAlive` / `holdMinutes`)**: Added per-instance persistent keepalive pinning across the runtime card toggle, Allocate / Submit Job drawers, `colab_kernel(action: "keepalive")`, `colab_job_run`, `colab_sniper_start`, `colab_runtime_create`, and `colab-ctl keepalive`. Pinned runtimes keep sending 4-minute pulses and are exempt from global idle auto-release (indefinitely or for `holdMinutes` minutes), without disabling idle protection for other VMs or triggering Stop-hook shutdown prompts.

### Changed
- **1-Hour Global Unattended Auto-Release Default**: Updated default unattended idle keepalive and auto-release from 30 minutes to **1 hour (`60 minutes`)** (`keepAliveHours: 1`, `idleWarnMinutes: 45`, `idleAutoStopMinutes: 60`).

---

## [1.1.9] - 2026-12-24

### Fixed
- **Post-Consent Google Drive Credential Commit (`dryrun=false`)**: Fixed `mount()` and `completeDrive()` checking `credentials-propagation` with `dryrun=true` (which stays `success: false` even after clicking **Allow** in Chrome until `dryrun=false` commits the ephemeral OAuth grant into the VM container). Clicking **Approved — mount now** or switching back to the window after browser consent now commits via `dryrun=false` and mounts `/content/drive` on the first pass.
- **Top-Layer Drawer Toast Visibility & Focus/Click Deduplication**: Reparented `#notifications` into the topmost open modal `<dialog>` (`syncToastHost`) so copy/error/mount toasts are never hidden underneath HTML5 top-layer drawers, and deduplicated `window.focus` auto-completion with manual submit clicks while displaying live inline mount status.

---

## [1.1.8] - 2026-12-24

### Fixed
- **System-Browser Google Drive Consent & Stable State Token**: Replaced internal WebView `window.open()` popups (which lacked Google/Colab `gsession` cookies and caused infinite sign-in loops on `response_type=none+gsession`) with Antigravity host `window.sidecar.ui.openExternal` + native OS browser fallback (`ui/open-external`), added one-click **Copy link** / **New link** controls and explicit target-account display in the Drive consent drawer, and removed background `2.5s` `dryrun=true` polling so Google's ephemeral OAuth `state.token` is never rotated while the user is approving access.

---

## [1.1.7] - 2026-12-24

### Changed
- **Expanded Per-Card Concurrency Cap (`1–8` Workers / Card)**: Raised the artificial `4`-worker ceiling on `singleSpecWorkers` (`Workers / card`) to **`8`** across the Allocate drawer, Settings, CLI, and MCP schema (Google Colab holds `/tun/m/assign` requests for ~30–35s on the server, so 5–8 workers per card stay well below rate limits while AIMD `HTTP 429` backoff remains active).

### Fixed
- **Full Per-Card Worker Fan-Out in Multi-Card Concurrent Racing**: Fixed `buildStageLanes(..., 'concurrent_top_tier')` ignoring `singleSpecWorkers` and launching only 1 worker per card (`2/2` on 2 cards) — every concurrent flagship card now launches its full configured `singleSpecWorkers` lanes interleaved round-robin (e.g., `2 cards × 4 workers = 8/8 lanes`, `1 card × 5 workers = 5/5 lanes`) without startup `hedged` throttling, while preserving simultaneous double-win cleanup, sibling `HTTP 412` 3.5s reconcile deferral, per-card `HTTP 400` entitlement drop, and `CPU` 1-worker protection.

---

## [1.1.6] - 2026-12-24

### Fixed
- **Long-Running Daemon CPU Burn & Redaction Complexity (`73% → <1%` CPU)**: Capped in-memory registered runtime proxy JWT tokens (`lib/redact.mjs`) to a bounded 96-slot LRU ring, compiled secret redaction into a cached single-pass `RegExp`, and added revision-stamped per-job scrub caching (`JobRunner.#scrubCache`), cutting full snapshot serialization after 2,500 token refreshes + 48 historical jobs from `~720–2,560 ms` down to `~6.8 ms`.
- **Sidebar `Standby ↔ Syncing` Flicker & 1-Second Poll Storm**: Consolidated 5 per-poll HTTP requests + `scutil --proxy` checks into a single `panel/snapshot` IPC route, removed the hair-trigger `180ms` `warming: true` race that dropped UI polling to `1s` without advancing `nextRemote`, hydrated initial boot state (`__CB_BOOT_DATA__`), and preserved live daemon state whenever the daemon PID is running so the header badge never flickers between `Standby`, `Syncing`, and `Idle`.
- **Offline Network/Disk Hammering & `scutil --proxy` Subprocess Deduplication**: Added exponential offline sync backoff (`15s → 30s → 60s → 120s`), deduplicated concurrent macOS `/usr/sbin/scutil --proxy` checks with a 60s cache, dirty-checked `daemon-state.json` writes so `700+ KB` state files are never rewritten on repeated `fetch failed` errors, and suppressed false `cleanup_failed` inbox alerts during local Wi-Fi outages.
- **30-Minute Idle Daemon Auto-Exit & Zombie Cloud Session Reaper**: Marked all passive sidecar UI inspection routes (`panel/snapshot`, `overview`, `jobs/list`, `settings/get`, `vault/list-masked`, `wait`, `inbox` peek) as passive so open sidebar tabs no longer block `daemonIdleMs` (30m) auto-shutdown, and pruned remotely reclaimed/expired sessions from `sessions` once confirmed absent from Google Colab's `assignments` (with full sniper/allocation guards).

---

## [1.1.5] - 2026-12-24

### Changed
- **Per-VM Google Drive Authorization Alignment & Non-Blocking Mount Flow**: Aligned Drive mounting with Google Colab's per-endpoint `dfs_ephemeral` security boundary (which isolates DriveFS tokens per VM container rather than across an entire Google account). Removed the misleading account-level **Auto Drive** switch, defaulted **Mount Drive (per-VM auth)** in the Allocate drawer to opt-in (`false`), added a one-click `×` cancel button (`runtimes/cancel-drive`) on pending Drive consent rows, and updated all sidebar tooltips, drawers, skill docs, and bilingual READMEs.

### Fixed
- **Zero-Kernel-Blocking Drive Pre-Flight & Consent Polling**: Added lightweight HTTP `dryrun` pre-checks (`credentials-propagation/<endpoint>`) before touching the Jupyter kernel so unauthorized new VMs no longer spawn or block `drive.mount()` on startup, and kept the Python kernel `idle` while polling for browser approval in the background.

---

## [1.1.4] - 2026-12-24

### Changed
- **Minimal Active-Account Caption Line**: Removed the bulky yellow inactive-account burn warning card from the top of the overview tab and replaced it with a subtle single-line active-account caption (`Active account: ...`) with a quick jump link to the account pool when multiple accounts are connected.

---

## [1.1.3] - 2026-12-24

### Fixed
- **Cold-Boot Hardware Probe Resilience**: Preserved newly assigned GPUs when cold-boot IPython kernel initialization exceeds the initial `nvidia-smi` probe window (`vramTotalMb === 0` is no longer misclassified as `INSUFFICIENT_VRAM`), expanded initial hardware probe timeout to `45s`, hardened `nvidia-smi` CSV parsing against `[N/A]` / decimal fields, and scheduled automatic background telemetry backfill 6 seconds after attach.
- **Strict No-Early-Stop Queue Enforcement**: Prohibited premature queue termination on `5xx` errors, transient network/proxy drops, undersized VRAM draws, or single-tier transient `400` responses — allocation queues now run strictly for their configured duration unless won, manually stopped, or confirmed at Google Colab's per-account concurrent VM cap (`HTTP 412`) / revoked OAuth credentials (`401/403`).
- **Paused Redundant Sibling Probes During VM Attach**: Suspended new sibling probe launches on an account while an assigned runtime on that account is actively booting (`status === 'starting'`), preventing redundant `412` probe spam during kernel startup.

---

## [1.1.2] - 2026-12-24

### Changed
- **Non-Wrapping Allocation Status Header**: Split the live allocation card header into a fixed single-line title + action bar and a secondary metadata row so `Retry` / `Dismiss` / `Stop` controls never wrap onto a second line in narrow (`400px`) sidebars.

### Fixed
- **Per-Tier Physical VRAM Floor Clamping**: Clamped global `minVramGb` settings to each accelerator's physical VRAM ceiling (`L4 → 20 GB`, `T4 → 14 GB`, `A100 40G → 35 GB`, `H100 → 70 GB`) across primary, fallback, and direct single-shot allocations so saved high-VRAM thresholds (e.g., `70 GB` from `G4` / `A100 80G`) no longer reject newly acquired lower-VRAM GPUs while preserving `A100 80G >= 70 GB` downgrade protection.
- **Multi-Worker Sibling `HTTP 412` Race Condition**: Prevented sibling concurrent probes on the same account from falsely aborting with `TOO_MANY_ASSIGNMENTS` while another worker lane is actively initializing and probing a newly assigned runtime.

---

## [1.1.1] - 2026-12-24

### Fixed
- **Cross-Conversation Global Notice Dismissal**: Persisted `×` dismissal of finished allocation status cards via `sniper/dismiss` and shared `ui-dismissed.json` state (plus unread inbox and hook filtering), ensuring dismissed notices disappear across all open and future Antigravity conversations instead of reappearing per tab.
- **CPU Total-Concurrency `HTTP 412` Copy & Alert Spacing**: Tailored `HTTP 412` guidance when a `CPU` request itself hits Google Colab's per-account total VM cap, and fixed spacing in inactive-account burn alerts.

---

## [1.1.0] - 2026-12-24

### Added
- **Live Runtime Workflows & Run History Selector**: Redesigned the **Training** tab around per-instance workflow cards with a two-tier hardware telemetry header, full-width `Run k/N · History` dropdown to switch across multiple runs on the same VM, adaptive progress/metrics grid, interactive Loss / Val Loss curve, and compact 2-line archived session bars.
- **Structured `train.log` Viewer**: Added automatic ANSI escape stripping, `\r` progress-bar deduplication, collapsible `pip` install noise blocks, `Compact / Issues / Full` filtering, and one-click Python Traceback navigation.
- **Interactive Hardware Spec Inspector**: Added a dedicated drawer for all 9 Colab compute tiers (`H100`, `A100 80G`, `G4 96G Blackwell`, `A100 40G`, `v6e-1`, `L4`, `T4`, `v5e-1`, `CPU`) featuring a 9-card quick switcher, 2×2 hardware spec matrix, 4-dimension capability & CU efficiency bars, and live CU runway estimates.
- **Cloud Unmanaged Runtime Discovery & One-Click Adoption**: Automatically syncs cloud assignments on account switch and baseline probing, rendering web/Notebook-opened VMs as unmanaged cloud cards with one-click **Adopt** (with automatic GPU model reconciliation) or **Stop**.
- **Concurrent GPU + CPU / Multi-VM Support**: Normalized Google Colab's `NONE` / `DEFAULT` CPU accelerator tokens end to end (`0.07 CU/hr`, dedicated `RAM + CPU` gauges), defaulted `CPU` allocation to direct single-shot creation (`Create once · no retry`), capped `CPU` sniper lanes to 1 worker, and protected active/Notebook VMs from baseline cleanup during GPU racing.

### Changed
- **Quiet Notification Deduplication**: Removed per-probe `sniper_tier_limit` popup noise, suppressed background desktop notifications while the sidebar panel is visible, added 60-second per-session desktop notification cooldowns, and capped in-panel toasts.
- **Narrow-Sidebar (`400px–512px`) Responsive Polish**: Eliminated text clipping and badge wrapping across all tabs and drawers in both English and Simplified Chinese.

### Fixed
- **Independent TPU & Per-Card Queue Toggling**: Fixed coupled `v6e-1` / `v5e-1` selection in the allocation queue so every GPU, TPU, and CPU card toggles independently with `exactSpecs` preservation across the Allocate drawer, Settings, and Job submission.
- **Target-Account-Scoped `HTTP 412` Diagnostics**: Recorded `targetAccountIds` on every allocation run so concurrency limit notices strictly report runtimes belonging to the targeted account(s) and never misattribute GPUs from other accounts.

---

## [1.0.0] - 2026-12-21

### Added
- **Initial Release for Google Antigravity**: Right-sidebar visual panel (`sidecars/colab_panel`), background supervisor daemon, `colab-ctl` CLI, lifecycle hooks, and 18 `colab_*` MCP tools with zero external npm dependencies.
- **Two-Stage Flagship GPU Racing & Sequential Fallback**: Sub-second parallel probing across `H100 + A100 80G + G4` (15m default) with automatic fallback across `A100 40G → TPU v6e-1 → L4 → T4 → TPU v5e-1` (10m/tier default) and task-aware TPU inclusion.
- **Detached Background Training & Locked-VM Recovery**: Non-blocking Linux process monitor on remote Colab VMs with live `tqdm` / PyTorch / Hugging Face progress parsing, optional post-success auto-shutdown, and in-place runtime retention on non-zero exit for debugging and re-runs.
- **Remote Jupyter Console, Notebook Runner & Auto-Mounted Google Drive**: Interactive Python / Shell / `%%bash` execution with inline Matplotlib plots, end-to-end `.ipynb` execution, cloud file browser, and silent automatic `/content/drive` mounting after one-time browser consent.
- **Multi-Account CU Ledger, Local `0600` Secret Vault & Watchdog**: One-click `colab-cli` credential import and multi-account OAuth login, live Compute Unit balance and burn tracking, automatic `HF_TOKEN` / `WANDB_API_KEY` injection, keepalive pulses, 30-minute unattended idle auto-release, and HTTP / HTTPS / SOCKS5 proxy support.

[1.1.8]: https://github.com/fengx1a0/Colab-Supervisor/compare/v1.1.7...v1.1.8
[1.1.7]: https://github.com/fengx1a0/Colab-Supervisor/compare/v1.1.6...v1.1.7
[1.1.6]: https://github.com/fengx1a0/Colab-Supervisor/compare/v1.1.5...v1.1.6
[1.1.5]: https://github.com/fengx1a0/Colab-Supervisor/compare/v1.1.4...v1.1.5
[1.1.4]: https://github.com/fengx1a0/Colab-Supervisor/compare/v1.1.3...v1.1.4
[1.1.3]: https://github.com/fengx1a0/Colab-Supervisor/compare/v1.1.2...v1.1.3
[1.1.2]: https://github.com/fengx1a0/Colab-Supervisor/compare/v1.1.1...v1.1.2
[1.1.1]: https://github.com/fengx1a0/Colab-Supervisor/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/fengx1a0/Colab-Supervisor/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/fengx1a0/Colab-Supervisor/releases/tag/v1.0.0
