<div align="center">
  <img src="./assets/logo.svg" width="72" height="72" alt="Colab Supervisor Logo">
  <h1>Colab Supervisor</h1>
  <p><strong>Google Colab GPU &amp; TPU Sidebar Plugin for Google Antigravity</strong></p>
  <p>
    <a href="#install--open-in-sidebar"><img src="https://img.shields.io/badge/Google%20Antigravity-Sidebar%20Plugin-0284c7?style=flat-square" alt="Google Antigravity Sidebar Plugin"></a>
    <a href="#supported-gpus--tpus-by-google-colab-plan"><img src="https://img.shields.io/badge/Flagship%20GPUs-H100%20%C2%B7%20A100%2080G%20%C2%B7%20G4-6d28d9?style=flat-square" alt="H100 · A100 80G · G4"></a>
    <a href="./package.json"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.0-047857?style=flat-square" alt="Node.js >= 22.0"></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-334155?style=flat-square" alt="MIT License"></a>
  </p>
  <p>
    <strong>English</strong> · <a href="./docs/README.zh-CN.md">简体中文</a> · <a href="./CHANGELOG.md">Changelog</a>
  </p>
</div>

---

**Colab Supervisor** is an install-and-use **Google Colab sidebar plugin built for Google Antigravity**. Once enabled, open it directly in the right sidebar (`+ → Colab Supervisor`) to allocate cloud GPUs/TPUs, launch and monitor deep learning training jobs, execute interactive Python/Shell commands, and manage Google Drive files without leaving your IDE — or simply ask the Antigravity agent in chat to upload your local code, run training end to end, pull back model weights, and release the instance when finished.

For compute-intensive workloads, the plugin supports Google Colab's full accelerator lineup — led by its **top three flagship GPUs: `NVIDIA H100 (80 GB HBM3)`, `NVIDIA A100 (80 GB High-RAM)`, and `NVIDIA G4 (96 GB Blackwell)`** — with parallel flagship allocation and automatic fallback across `A100 40G`, `TPU v6e-1`, `L4`, `T4`, and `TPU v5e-1`. Combined with live loss curves, in-place error recovery on the same VM, one-click Google Drive mounting, environment secret injection, and idle auto-shutdown, it brings the entire Colab training workflow into your Antigravity workspace.

> [!TIP]
> **Two ways to work right after installation**: click directly inside the **Antigravity right sidebar**, or ask the Agent in chat (e.g., *"Run `train.py` on Colab, pull `/content/checkpoints` back to `./checkpoints` when done, and automatically release the GPU"*).

<div align="center">
  <img src="./docs/images/en-01-overview.png" width="320" alt="Colab Supervisor Sidebar Overview">
</div>

---

## Supported GPUs & TPUs by Google Colab Plan

Google AI subscriptions include bundled Google Colab Compute Units and hardware tiers. The plugin automatically detects your account's unlocked accelerators and schedules within its eligible range:

| Google Subscription (Mapped Colab Tier) | Monthly Credits | Supported GPUs & TPUs | Key Tier Differences |
| :--- | :---: | :--- | :--- |
| **Free Account** (maps to `Colab Free`) | `0 CU` | `T4 (16G)`, `TPU v5e-1` | Dynamic best-effort base cards only, no extended keepalive |
| **Google AI Pro** (maps to `Colab Pro`) | `~100–200 CU/mo` | `A100 (80G / 40G)`, `L4 (24G)`, `T4 (16G)`, `TPU v6e-1 / v5e-1` | Unlocks `A100 / L4` & High-RAM VMs; no flagship priority pool or 24h closed-tab execution |
| **Google AI Ultra** (maps to `Colab Pro+`) | `~500+ CU/mo` | **`H100 (80G)`, `A100 (80G)`, `G4 (96G)`**, plus `A100 40G`, `L4`, `T4`, `TPU v6e-1 / v5e-1` | **Full priority access to all 3 flagship GPUs** + up to 24-hour background execution |

> **Default Availability Scope by Subscription**:
> - **Google AI Ultra (or standalone `Colab Pro+`)**: Full default access to all 8 hardware tiers, running the plugin's **Stage 1 flagship parallel race (`H100 + A100 80G + G4`)** and full fallback chain out of the box.
> - **Standard Google AI Pro (or standalone `Colab Pro` / Pay As You Go)**: Default available range covers **`A100 (80G / 40G)`, `L4`, `T4`, and `TPU v6e-1 / v5e-1`** (`H100` and `G4` belong to the Ultra / Pro+ priority pool and are rarely open to standard Pro); the plugin automatically skips locked tiers and starts from your account's highest eligible GPU.
> - **Free Account**: Dynamically limited to **`T4` or `TPU v5e-1`** when spare capacity is available.

---

## Core Features

### 1. End-to-End Automated Cloud Training

- **Full Closed-Loop Training Workflow**: Start a job with one sentence in Antigravity chat or via **Allocate → Submit job** (or **Run job** on any live runtime card). The plugin and Agent automatically handle the entire pipeline: **acquiring a GPU/TPU → uploading your local training code and configs → installing Python dependencies and environment secrets → running training in the background → downloading checkpoints and logs back to your workspace**.
- **Runtime Workflow Cards, Run Dropdown & Structured `train.log`**: Automatically parses logs from `tqdm`, PyTorch, Hugging Face `Trainer`, and Keras to display live progress, remaining ETA, `Epoch / Step / Loss / LR`, and an interactive **Loss / Val Loss chart**, with a full-width **`Run k/N · History ▾`** dropdown to inspect every run on that VM. The built-in structured `train.log` viewer strips ANSI codes, merges `\r` progress overwrites, folds verbose `pip` install output, and supports **Compact / Issues / Full** filtering with one-click Traceback navigation.
- **Detached Background Execution (Non-Blocking Console)**: Training runs as an independent Linux background process on the cloud VM (`Running job`) rather than blocking a Jupyter cell — closing the panel or brief network drops never interrupt your run, and **the interactive Jupyter kernel remains free throughout training** so you can run console commands anytime.
- **Optional Auto-Shutdown & Locked-VM Re-Runs**: Choose whether to **automatically release the instance upon completion** (or keep it online across multi-stage workflows). If a script exits with an error or you interrupt the active command, the acquired GPU stays locked online so the Agent (or you via **Run new command → Load last command**) can patch code and re-run immediately on the same machine.

<div align="center">
  <img src="./docs/images/en-02-training.png" width="285" alt="Runtime Workflow Card, Run Selector & Live Loss Curve">
  &nbsp;&nbsp;
  <img src="./docs/images/en-03-debug-keep.png" width="285" alt="Retained GPU Error Inspection & Structured train.log Locator">
</div>

---

### 2. Multi-Tier GPU / TPU Allocation, Fallback & Hardware Spec Inspector

- **Parallel Flagship GPU Allocation**: Requests Google Colab's top three GPUs — **`H100 (80G)`, `A100 (80G)`, and `G4 (96G)`** — in parallel during Stage 1 to maximize your chances of landing flagship compute during busy hours, with silent probe deduplication so concurrent retries never spam notifications.
- **Customizable Wait Times & Sequential Fallback**: If Stage 1 reaches your configured wait limit without available capacity, allocation automatically steps down through **`A100 40G → TPU v6e-1 → L4 → T4 → TPU v5e-1`**. Stage 1 duration (15m default), per-tier fallback duration (10m default), fallback order, and TPU inclusion (auto-detected from your task code or set manually) are all customizable.
- **Interactive Hardware Spec Inspector**: Click any accelerator tile in the catalog to inspect its full VRAM/HBM capacity, memory bandwidth, dense tensor TFLOPS, host vCPU/RAM matrix, 4-dimension capability & cost-efficiency bars, and estimated runtime hours from your live CU balance — with a 9-card quick switcher at the top to compare tiers and allocate in one click.

<div align="center">
  <img src="./docs/images/en-04-sniper-live.png" width="285" alt="Live Flagship GPU Allocation Queue">
  &nbsp;&nbsp;
  <img src="./docs/images/en-10-spec-inspector.png" width="285" alt="Interactive Hardware Spec Inspector & 9-Card Switcher">
</div>

---

### 3. Interactive Remote Console & Cloud Notebook Runner

- **Direct Sidebar Jupyter Console**: Connect directly to any active Colab runtime from the sidebar to run interactive Python code, Shell commands (`!cmd`), or `%%bash` scripts without opening a browser tab — even while a background training job is running at full GPU load (`Job active · Console free`).
- **Inline Plots & Quick Hardware Checks**: Streams standard output and **renders Matplotlib charts inline**, with one-click diagnostic buttons (`nvidia-smi`, `CUDA`, `Memory`, `Processes`) and clickable command history.
- **Remote `.ipynb` Execution**: Select a local Jupyter `.ipynb` notebook and execute it end to end on your cloud GPU, saving all cell outputs and generated plots back to a local result notebook.

<div align="center">
  <img src="./docs/images/en-06-console.png" width="320" alt="Interactive Remote Console & Inline Chart Output">
</div>

---

### 4. Cloud File Manager & One-Click Google Drive Mounting

- **Visual Cloud File Browser & Transfers**: Browse and manage both `/content` and Google Drive directories right inside the sidebar — jump across folders, upload local source files or datasets, download trained weights and logs, delete remote files, or copy remote paths in one click.
- **One-Click `/content/drive` Mounting with Auto-Detection**: Because Google Colab isolates DriveFS credentials per VM container (`dfs_ephemeral`), each runtime authorizes its own Drive session — click **Mount** on the runtime card and approve once in your browser, and the plugin automatically detects approval within ~2 seconds to mount `/content/drive` without blocking the Jupyter kernel (remaining active across kernel restarts for the lifetime of that VM).

<div align="center">
  <img src="./docs/images/en-07-drive.png" width="320" alt="Cloud File Manager & Mounted Google Drive">
</div>

---

### 5. Multi-Account Compute Management, Environment Secrets & Idle Auto-Shutdown

- **Multi-Account Pool, Concurrent VMs & Cloud Adoption**: Import existing [`google-colab-cli`](https://github.com/googlecolab/colab-cli) credentials in one click or sign in to multiple Google accounts directly in the sidebar. Switch accounts or race GPUs across accounts, run concurrent GPU + CPU / multi-VM workloads on the same account, adopt or release unmanaged runtimes opened in Colab web notebooks, and track live Compute Unit (CU) balance, burn rate, and upcoming credit expirations.
- **Model Tokens & Environment Variable Injection**: Configure `HF_TOKEN` (with one-click Hugging Face account verification and `HF Transfer` fast download toggle), `WANDB_API_KEY`, and custom environment variables in **Vault & models** so they are injected automatically into remote runtimes and training jobs without pasting tokens into chat.
- **Runtime Keepalive, Per-VM Pinning, Idle Auto-Release & Proxy Support**: Manage keepalive intervals, per-VM persistent keepalive pinning (exempting selected runtimes from idle shutdown via the sidebar switch or natural-language agent instructions), unattended idle auto-release (automatically shuts down unpinned runtimes left idle with no running job for 1 hour by default), one-click emergency stop-all, and HTTP / HTTPS / SOCKS5 proxy settings with connectivity testing.

<div align="center">
  <img src="./docs/images/en-08-vault.png" width="285" alt="Model Tokens & Environment Secret Auto-Injection">
  &nbsp;&nbsp;
  <img src="./docs/images/en-09-settings.png" width="285" alt="Keepalive, Idle Auto-Shutdown & Proxy Settings">
</div>

---

## Install & Open in Sidebar

**Requirements**: **Google Antigravity**, **Node.js `>= 22.0`**, and a Google account. The plugin has **zero external npm dependencies** — no `npm install` or build step is required.

### 1. Install into Google Antigravity

**Option A — Ask Antigravity in Chat (Recommended):**

Send this prompt directly in any Antigravity conversation:

> `Install the Antigravity plugin https://github.com/fengx1a0/Colab-Supervisor into ~/.gemini/config/plugins/colab-supervisor`

**Option B — One-Command Direct Clone:**

macOS / Linux:

```bash
git clone https://github.com/fengx1a0/Colab-Supervisor.git "$HOME/.gemini/config/plugins/colab-supervisor"
```

Windows (PowerShell):

```powershell
git clone https://github.com/fengx1a0/Colab-Supervisor.git "$env:USERPROFILE\.gemini\config\plugins\colab-supervisor"
```

*(If `agy` CLI is in your `PATH`, `agy plugin install https://github.com/fengx1a0/Colab-Supervisor` also works; or from an existing local checkout, run `npm run install-plugin`.)*

### 2. Enable & Open in the Right Sidebar

1. Open **Plugins / Customizations** in Antigravity (`customization://colab-supervisor`) and toggle **Colab Supervisor** on (refresh or restart Antigravity once on first install so the new sidebar plugin is loaded).
2. In any conversation, click **`+` → Colab Supervisor** on the right sidebar to open the visual panel and start using it immediately.

### 3. Or Dispatch Directly from Antigravity Chat

Once enabled, you can ask the Antigravity agent in natural language:

- *"Run `train.py` on Colab, download `/content/checkpoints` back to `./checkpoints` when finished, and release the instance."*
- *"Train on Colab: wait up to 1 hour for top-tier GPUs (`H100 / A100 80G / G4`) and 30 minutes for each fallback tier."*
- *"Check my Colab Compute Unit balance and make sure no idle instances are left running."*

---

## Project Structure

```text
colab-supervisor/
├── assets/                 # Plugin icon (logo.svg) & bundled Lucide icon license
├── docs/
│   ├── CHANGELOG.zh-CN.md  # Simplified Chinese release changelog
│   ├── README.zh-CN.md     # Simplified Chinese documentation
│   └── images/             # Framed sidebar UI screenshots (EN & ZH)
├── hooks/                  # Antigravity task lifecycle notification hook
├── lib/                    # Colab runtime allocator, training runner, Drive & MCP core
├── rules/                  # Agent workflow & runtime rules (AGENTS.md)
├── scripts/                # Local Antigravity plugin installer (install-plugin.mjs)
├── sidecars/colab_panel/   # Antigravity right-sidebar Web UI
├── skills/colab-supervisor/# Agent skill guide, background service & colab-ctl CLI
├── CHANGELOG.md            # Release history (Keep a Changelog & SemVer)
├── hooks.json              # Antigravity hook manifest
├── mcp_config.json         # Antigravity MCP manifest
├── plugin.json             # Antigravity plugin manifest
└── package.json            # Package metadata
```

## License

Released under the [MIT License](./LICENSE). Bundled Lucide icons retain their [ISC License](./assets/LUCIDE-LICENSE).
