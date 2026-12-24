---
name: colab-supervisor
description: Run Google Colab GPU or TPU training, evaluation, notebooks and persistent Python sessions. Use for runtime allocation, compute-unit budgeting, remote files, Drive, job supervision, in-place failure debugging, and verified post-completion shutdown.
---

# Colab Supervisor

Use the plugin's MCP tools (`colab-supervisor_colab`), CLI scripts, and the [Colab Supervisor](sidecar://colab-supervisor/colab_panel/) sidecar panel. The persistent bridge daemon owns remote sessions, sub-second sniper retries, keepalive/idle watchdog, and log metric parsing. Closing a browser tab or stopping the local daemon does **not** release a billed Google Colab VM.

```bash
# macOS / Linux paths
DAEMON="$HOME/.gemini/config/plugins/colab-supervisor/skills/colab-supervisor/scripts/bridge-daemon.mjs"
CTL="$HOME/.gemini/config/plugins/colab-supervisor/skills/colab-supervisor/scripts/colab-ctl.mjs"
```

## 0. Start the Persistent Bridge Daemon on Training Demand (Background-Suspended)

Passive Sidecar browsing stays in **Standby (`待命`)** mode using local cached state without spawning a background process. Whenever a user requests Google Colab training, evaluation, or GPU/TPU allocation in the current conversation, **the current conversation's main agent MUST start the Bridge Daemon first** as an Antigravity managed background daemon (`IsDaemon: true`, `WaitMsBeforeAsync: 2000`, matching `codex-supervisor`):

```bash
node "$HOME/.gemini/config/plugins/colab-supervisor/skills/colab-supervisor/scripts/bridge-daemon.mjs"
```

- Wait until it prints `{"ready":true,"mode":"primary",...}` (or `"mode":"attached"` if attaching to an already-active bridge). Antigravity's chat UI will show the service started by the main agent and suspended in the background (`后台挂起`) while training runs.
- Only after the entire training workflow has **genuinely succeeded and finished** and all VMs are verified at `0.00 CU/hr`, stop the local background daemon via `node "$CTL" daemon-stop` (it also auto-exits after 30 minutes of complete daemon inactivity).

## 1. Ironclad Runtime Lock & In-Place Debug Policy (CRITICAL)

**From the moment an instance is acquired (`colab_sniper_start`, `colab_runtime_create`, or `colab_job_run`) all the way until the user's training task genuinely succeeds and finishes, destroying or releasing the instance is STRICTLY FORBIDDEN** (unless the user explicitly orders aborting the entire training effort and releasing resources):

1. **Never Destroy on Failure — Debug & Modify Code In-Place**:
   - If environment preparation, dependency installation, startup script, or training execution **fails** (`exitCode !== 0`, syntax/import/code bug, missing package, wrong CLI arguments, path mismatch, CUDA OOM / batch-size tuning, NaN loss, etc.), **DO NOT call `colab_runtime_stop` and DO NOT set `stopOnFailure: true`**. Never waste hard-won GPU sniping time!
   - By built-in design, `autoStop: true` releases the VM **ONLY when the job completes successfully (`exitCode === 0`)**. On any failure (`job_failed` with `retainedForDebug: true`), the acquired `sessionId` remains online and protected by keepalive.
2. **Allowed Post-Acquisition Debug & Repair Actions (Reuse `sessionId`)**:
   - Inspect failure logs via `colab_job_status` or reproduce/diagnose interactively via `colab_exec` (keep `autoStop: false` on `colab_exec`!).
   - Fix local code/configs and re-upload changed files via `colab_files` (`action: "upload"`) or `uploadPaths`.
   - Install or patch missing/conflicting packages via `colab_install`.
   - If an active run exhibits wrong hyperparameters, NaN loss, or a hang and needs code modification mid-run, call `colab_job_cancel({ jobId })` with default `stopRuntime: false` — this terminates **only** the remote Python process group while keeping the GPU instance online.
   - Re-submit `colab_job_run` passing **`sessionId: "<retained_session_id>"`** (and `reuse: true`, never `reuse: false`!) so the fixed training script starts immediately on the already-acquired GPU with zero re-sniping delay.

## 2. Before Allocating

1. Call `colab_status` and retain the `cursor`. Check the active account, existing sessions (**always reuse an already-online matching session instead of sniping a second one!**), CU balance, hourly burn rate, expiry, and eligible hardware.
2. If needed, use `colab_account_switch` with `action:"list"`, `action:"switch"` plus `accountId`, or `action:"import_colab_cli"` for an existing CLI login. Add new accounts through the Sidecar panel. Never ask users for OAuth codes or credentials in chat.
3. Direct users to **Vault & models** (**密钥与模型**) in [Colab Supervisor](sidecar://colab-supervisor/colab_panel/) for `HF_TOKEN`, `WANDB_API_KEY`, and other secrets. Select auto-injection or pass only secret key names in `secretKeys` (`[]` disables injection for that job). Never print or echo secret values.
4. **Per-VM Google Drive Isolation (`dfs_ephemeral`)**: Google Colab scopes DriveFS grants to each individual VM `endpoint` (grants cannot be shared across different machines even on the same Google account). Prefer `/content` via `uploadPaths` / `downloadPaths` / `colab_files` unless `/content/drive` is needed; when a new VM needs Google Drive, call `colab_mount_drive` (non-blocking — keeps the Python kernel idle while the user clicks Allow once in their browser, then auto-mounts `/content/drive` within ~2s).

## 3. Default Two-Stage GPU/TPU Allocation & Natural-Language Mapping

Prefer a single `colab_job_run` over a long-running console cell. Always pass `sessionId` (or leave `reuse: true`) when reusing an already-acquired runtime.

- **Default GPU/TPU Preemption Policy (`sniperMode: "fallback"`)**: Unless the user explicitly mandates **one single accelerator only** (no fallback), **omit `specs` and `accelerator`** so the built-in two-stage schedule runs:
  1. **Stage 1 — Concurrent Flagship Race (`topTierMinutes: 15` min default, accepts any positive number of minutes)**: Races **`H100 ∥ A100_80G ∥ G4`** concurrently at sub-second (`0.5–0.9s`) staggered cadence with HTTP `429` AIMD protection (`A100_80G` enforces `shape=hm` + `>= 70 GB` VRAM so 40G downgrades are rejected in Stage 1).
  2. **Stage 2 — Sequential Tiered Fallback (`fallbackStepMinutes: 10` min per tier default, accepts any positive number of minutes)**: Steps down sequentially through **`A100_40G (10m) → [V6E1 (10m)] → L4 (10m) → T4 (10m) → [V5E1 (10m)]`** with 2-worker fan-out.
  3. **Automatic TPU Queue Policy (`tpuPolicy: "auto" | "include" | "exclude"` or `includeTpu: true | false`)**: Defaults to `"auto"`, inspecting `scriptPath`, `command`, `packages`, and `requirementsPath` to automatically exclude `V6E1`/`V5E1` for CUDA-only workloads (`torch.cuda`, `vllm`, `flash_attn`, `bitsandbytes`, etc.) and keep `V6E1`/`V5E1` in queue for JAX / `torch_xla` / TPU-compatible or generic tasks.

- **Natural-Language Parameter Mapping Examples**:
  - *"调用 colab 进行训练"* → `sniperMode: "fallback"`, `topTierMinutes: 15`, `fallbackStepMinutes: 10`, `tpuPolicy: "auto"`, `autoStop: true`, `stopOnFailure: false`.
  - *"调用 colab 训练，最优显卡等待时间 1 个小时，回退显卡类别等待时间 30 分钟"* → `sniperMode: "fallback"`, `topTierMinutes: 60`, `fallbackStepMinutes: 30`, `tpuPolicy: "auto"`, `autoStop: true` (do **not** hardcode `maxWaitMinutes: 65`; leaving `maxWaitMinutes` unset automatically computes `60 + N * 30` min).
  - *"必须只抢 A100 80G，最多等 45 分钟"* → `sniperMode: "strict"`, `specs: ["A100_80G"]`, `topTierMinutes: 45`, `autoStop: true`.
  - *"把 TPU 也放进抢卡队列"* / *"不要 TPU"* → `includeTpu: true` (`tpuPolicy: "include"`) / `includeTpu: false` (`tpuPolicy: "exclude"`).
  - *"训练成功后也先不要释放实例"* / *"帮我把这台卡一直保活不要自动销毁"* → pass `autoStop: false, pinKeepAlive: true` on `colab_job_run` / `colab_sniper_start` / `colab_runtime_create`, OR on an already-online VM call `colab_kernel({ action: "keepalive", sessionId, pinKeepAlive: true })` (if the user asks to keep it alive for a specific duration like *"保活 4 小时"*, pass `pinKeepAlive: true, holdMinutes: 240`). Never mutate global `settings.json` just to keep one VM alive!

Example `colab_job_run` payload (adjust absolute local paths to the project; omit `reuse: false` so acquired runtimes are reused on debug retries):

```json
{
  "name": "train-run",
  "sniperMode": "fallback",
  "topTierMinutes": 15,
  "fallbackStepMinutes": 10,
  "tpuPolicy": "auto",
  "reuse": true,
  "uploadPaths": [{"localPath": "/project/src", "remotePath": "/content/src"}],
  "requirementsPath": "/project/requirements.txt",
  "command": "python -u /content/src/train.py --output /content/checkpoints",
  "downloadPaths": [{"remotePath": "/content/checkpoints", "localPath": "/project/results"}],
  "autoStop": true,
  "stopOnFailure": false
}
```

Use `scriptPath` and `args` instead of `command` for a single local script. Include `downloadPaths` before launch when `autoStop: true`, because releasing a VM after successful completion destroys `/content`.

## 4. Event-Driven Supervision (Zero Polling)

1. Block on `colab_wait` with `jobId`, the saved `cursor`, and a bounded `timeoutSec` (keep `timeoutSec <= 120` so each MCP call returns cleanly before the host 3-minute tool deadline; or arm `node "$CTL" wait --cursor <cursor> --job-id <jobId> --timeout-sec 600` via `run_command` with `WaitMsBeforeAsync: 500`). For a standalone sniper race use `sniper: true`. Advance `cursor` on every wakeup. Never poll `colab_job_status` or `colab_sniper_status` in a sleep loop.
2. Rely on `PreInvocation` / `Stop` hook reminders and call `colab_inbox` to drain critical events.
   - If `job_failed` arrives: inspect `colab_job_status`, note the retained `sessionId`, **keep the VM alive**, debug/fix code or packages in place, and re-run `colab_job_run` with that `sessionId`!
   - If `job_completed` arrives: inspect `colab_job_status` for artifacts and `stopResult.verifiedClean`.

## 5. Post-Completion Instance Release, Per-VM Pinned Keepalive & 1-Hour Safety Net

1. **Release ONLY After Training Truly Completes (Unless User Asked to Keep / Pin Alive)**:
   - Default to `autoStop: true` (releases automatically **only on `exitCode === 0` success**; if multi-stage training/evaluation runs sequentially across multiple jobs, set `autoStop: false` on intermediate stages and `autoStop: true` on the final stage, or call `colab_runtime_stop` right after the final stage succeeds).
   - **Per-VM Pinned Keepalive (`pinKeepAlive` / `holdMinutes`)**: Whenever the user asks to keep a runtime alive without tasks (e.g., *"无任务帮我保活不要销毁"*, *"跑完先别释放给我留着"*, or *"帮我保活 6 小时"*), lock keepalive on **that single VM** via `colab_kernel({ action: "keepalive", sessionId, pinKeepAlive: true, holdMinutes?: N })` (or `autoStop: false, pinKeepAlive: true` on `colab_job_run` / `colab_sniper_start` / `colab_runtime_create`). Pinned VMs continue 4-minute pulses and are **exempt** from the global 1-hour idle auto-release without weakening safety on other VMs.
   - Once the overall training task **has genuinely completed** (and there are no remaining training/eval tasks in the workflow, and the user did **not** ask to retain/pin the instance) — or if the user explicitly cancels/abandons the entire training task — **you (the Agent) MUST verify runtime release**:
     - Confirm `stopResult.verifiedClean === true` (or call `colab_runtime_stop` for `sessionId`), then call `colab_status(force: true)` to verify **`0` remaining task assignments**, **empty `watchdogStatus.orphans`**, and **`0.00 CU/hr` burn rate**.
     - Once all Colab work is done and `0.00 CU/hr` is verified, stop the background bridge daemon via `node "$CTL" daemon-stop`.
2. **1-Hour (60-Minute) Unattended Safety Net (`默认无任何操作满 1 小时自动兜底销毁`)**:
   - Every interactive debug action (`colab_exec`, `colab_install`, `colab_files`, `colab_notebook_run`) and active job automatically refreshes `lastActivityAt`, so active jobs and debugging **never** trigger idle shutdown.
   - If an **unpinned** session sits **completely untouched with zero active jobs and zero debug operations for 60 continuous minutes (1 hour)**, built-in defaults (`keepAliveHours: 1`, `idleWarnMinutes: 45`, `idleAutoStopMinutes: 60`) stop keepalive and execute `stopAndVerify` to prevent forgotten billing.
   - Never run account-wide `colab_runtime_stop(all: true)` on unrelated workloads without explicit user authorization.
