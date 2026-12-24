<div align="center">
  <img src="../assets/logo.svg" width="72" height="72" alt="Colab Supervisor Logo">
  <h1>Colab Supervisor</h1>
  <p><strong>专为 Google Antigravity 打造的 Google Colab 云端 GPU/TPU 算力与训练侧边栏插件</strong></p>
  <p>
    <a href="#安装与启用"><img src="https://img.shields.io/badge/Google%20Antigravity-侧边栏插件-0284c7?style=flat-square" alt="Google Antigravity 侧边栏插件"></a>
    <a href="#google-colab-套餐与支持显卡对照"><img src="https://img.shields.io/badge/旗舰显卡-H100%20%C2%B7%20A100%2080G%20%C2%B7%20G4-6d28d9?style=flat-square" alt="H100 · A100 80G · G4"></a>
    <a href="../package.json"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.0-047857?style=flat-square" alt="Node.js >= 22.0"></a>
    <a href="../LICENSE"><img src="https://img.shields.io/badge/开源协议-MIT-334155?style=flat-square" alt="MIT License"></a>
  </p>
  <p>
    <a href="../README.md">English</a> · <strong>简体中文</strong> · <a href="./CHANGELOG.zh-CN.md">更新日志</a>
  </p>
</div>

---

**Colab Supervisor** 是一款安装在 **Google Antigravity** 右侧边栏即可直接使用的 Google Colab 算力管理与全自动训练插件。启用后无需在 IDE 与浏览器网页之间来回切换：你可以直接在右侧边栏打开可视化面板分配云端 GPU/TPU、创建并监控深度学习训练任务、交互运行远程 Python/Shell 命令以及管理 Google Drive 云盘文件；也可以在聊天框里用一句话交给 Agent 全自动上传本地代码、启动云端训练、拉回模型权重并在完成后释放实例。

插件全面覆盖 Google Colab 各类加速卡，重点支持并发抢占目前**最强的三张旗舰显卡 —— `NVIDIA H100 (80 GB HBM3)`、`NVIDIA A100 (80 GB High-RAM)` 与 `NVIDIA G4 (96 GB Blackwell)`**，并在高峰期满载时支持自动向 `A100 40G`、`TPU v6e-1`、`L4`、`T4`、`TPU v5e-1` 逐档回退。配合实时 Loss 曲线、报错原机调试复跑、Google Drive 一键挂载、模型密钥自动注入与闲置自动关机，在 Antigravity 内提供完整的云端训练工作流。

> [!TIP]
> **安装后即享两种使用方式**：既可在 Antigravity **右侧边栏面板**全程可视化点选操作，也可直接在聊天框对 Agent 说：*“用 Colab 跑当前项目的 `train.py`，跑完把 `/content/checkpoints` 下载回本地并自动释放实例。”*

<div align="center">
  <img src="./images/zh-01-overview.png" width="320" alt="Colab Supervisor 侧边栏主界面">
</div>

---

## Google Colab 套餐与支持显卡对照

Google AI 会员账号自带对应的 Google Colab 算力与显卡权益。插件会自动识别账号已解锁的硬件范围并按梯队调度：

| Google 订阅档位（对应 Colab 套餐） | 附赠算力 | 支持的 GPU / TPU 型号 | 订阅核心差异 |
| :--- | :---: | :--- | :--- |
| **Free 免费账号**（对应 `Colab Free`） | `0 CU` | `T4 (16G)`、`TPU v5e-1` | 仅基础卡按空闲余量动态分配，无长时保活 |
| **Google AI Pro**（对应 `Colab Pro`） | 约 `100–200 CU/月` | `A100 (80G / 40G)`、`L4 (24G)`、`T4 (16G)`、`TPU v6e-1 / v5e-1` | 解锁 `A100 / L4` 与大内存机型；无旗舰三卡优先权及 24h 网页关闭后台托管 |
| **Google AI Ultra**（对应 `Colab Pro+`） | 约 `500+ CU/月` | **`H100 (80G)`、`A100 (80G)`、`G4 (96G)`** 及 `A100 40G`、`L4`、`T4`、`TPU v6e-1 / v5e-1` | **完整解锁并优先分配最强三张旗舰卡**，支持最大 24 小时后台持续运行 |

> **说明（不同订阅默认可用范围）**：
> - **Ultra 订阅（或独立 `Colab Pro+`）**：默认完整可用全部 8 档硬件，可直接走插件默认的**第一梯队旗舰三卡并发（`H100 + A100 80G + G4`）**及后续回退队列。
> - **普通 Pro 订阅（或独立 `Colab Pro` / 按量购包）**：默认稳定可用范围为 **`A100 (80G / 40G)`、`L4`、`T4` 与 `TPU v6e-1 / v5e-1`**（`H100` 与 `G4` 默认归属 Ultra / Pro+ 优先池，普通 Pro 仅在极少空闲余量下受限开放）；插件会自动跳过当前账号未解锁机型，从最高可用档位开始抢占。
> - **Free 免费账号**：默认仅在有空闲资源时动态分配 **`T4` 或 `TPU v5e-1`**。

---

## 核心功能

### 1. 全自动云端训练闭环（从抢卡、上传代码到拉回产物与自动销毁）

- **Agent 自主完成训练全流程**：在对话框用一句话下达训练指令，或在侧边栏点击「抢卡 / 新建 → 提交后台任务」（或在线实例卡上的「运行任务」），即可全自动跑通 **获取算力实例 → 上传本地训练代码与配置文件 → 自动安装 Python 依赖包并注入密钥 → 启动云端后台训练 → 将模型权重与日志产物拉回本地目录** 的完整闭环。
- **实例工作流监控、多轮下拉切换与结构化 `train.log`**：自动解析 `tqdm`、PyTorch、Hugging Face `Trainer`、Keras 等主流框架输出，实时展示总进度、预计剩余时间（ETA）、`Epoch / Step / Loss / LR` 与可交互查看数值的 **Loss / Val Loss 双线曲线**，同一台实例的历次运行可通过全宽 **`第 k / N 轮 · 历史轮次 ▾`** 下拉选择器随时切换；内置结构化 `train.log` 查看器，自动清洗 ANSI 控制符与 `\r` 进度条刷屏、折叠冗长依赖安装日志，支持 **`精简 / 异常 / 全量`** 筛选与报错堆栈一键定位。
- **独立后台进程运行（不阻塞交互终端）**：训练任务在云端以独立脱离的 Linux 后台进程运行（实例卡片显示 `运行任务中`），既保证关闭面板或短暂断网绝不中断训练，又让 **Jupyter 交互内核在训练期间始终保持空闲可用**，可随时切到远程终端执行命令或排查状态。
- **可选完成后自动销毁 & 锁卡在线复跑**：支持自由设置**「训练完成后自动释放销毁实例」**（也可保留实例继续后续阶段实验）；若中途脚本报错退出或手动中断当前命令，已抢到的 GPU 会全程锁卡保留在线（绝不浪费抢卡时间），可由 Agent 直接修复代码，或点击 **`运行新命令 → 载入上轮命令`** 在原实例上秒级复跑。

<div align="center">
  <img src="./images/zh-02-training.png" width="285" alt="实例工作流监控、轮次下拉选择器与实时 Loss 曲线">
  &nbsp;&nbsp;
  <img src="./images/zh-03-debug-keep.png" width="285" alt="锁卡保留在线排错与结构化 train.log 异常堆栈定位">
</div>

---

### 2. 多档 GPU / TPU 智能抢卡、自动回退与硬件规格透视

- **最强三张旗舰卡并发抢占**：第一阶段默认同时并发申请 **`H100 (80G)`、`A100 (80G)` 与 `G4 (96G)`**，显著提高高峰期获取旗舰显卡的成功率，同时具备静默降噪机制避免并发探测弹窗打扰。
- **自定义等待时长与多级回退兜底**：当第一阶段到达设定时长仍无空位时，自动按 **`A100 40G → TPU v6e-1 → L4 → T4 → TPU v5e-1`** 顺序逐档尝试。旗舰并发等待时长（默认 15 分钟）、回退单档时长（默认 10 分钟）、回退先后顺序以及是否将 TPU 放入队列（默认按当前训练代码自动判断）均支持自由修改，也可在对话中直接用自然语言指定。
- **可视化算力规格详情与 9 卡横向快切对比**：点击卡池底部任意一款算力规格磁贴，即可直观查看显存/HBM 容量、访存带宽、峰值张量算力与宿主机配置矩阵、4 维性能与性价比水位对比条，以及基于当前账户余额换算的预计可跑时长，支持在详情页顶部一键快切对比全部 9 款硬件并直接发起抢占或提交任务。

<div align="center">
  <img src="./images/zh-04-sniper-live.png" width="285" alt="侧边栏实时并发抢卡队列与账号池">
  &nbsp;&nbsp;
  <img src="./images/zh-10-spec-inspector.png" width="285" alt="算力规格详情面板与 9 卡横向快切对比">
</div>

---

### 3. 远程交互终端与本地 Notebook 云端执行

- **侧边栏直连远程 Jupyter 终端**：无需打开浏览器切去 Colab 网页，直接在侧边栏连接任意在线实例的云端内核，交互式运行 Python 代码、Shell 命令（`!cmd`）或 `%%bash` 脚本；即使后台正满载跑着训练任务（显示 `任务运行中 · 终端可用`），交互终端也依然随时可用、互不阻塞。
- **内联图表输出与快捷硬件检查**：实时流式显示命令输出并在侧边栏**直接渲染 Matplotlib 图表**，内置 `nvidia-smi`、`CUDA`、`内存`、`进程` 一键诊断按钮，同时记录历史命令方便随时重跑。
- **本地 `.ipynb` 云端执行**：支持直接在侧边栏选择本地 `.ipynb` Notebook 文件发送到云端 GPU 逐单元格运行，并将执行输出与生成的图表保存回本地文件。

<div align="center">
  <img src="./images/zh-06-console.png" width="320" alt="远程交互终端与内联图表输出">
</div>

---

### 4. 云端文件管理与 Google Drive 一键挂载

- **可视化云端文件浏览与传输**：在侧边栏直接浏览和管理云端 `/content` 工作目录与 Google Drive 云盘目录，支持多级文件夹跳转、上传本地源码或数据集、下载训练好的权重与日志、删除云端文件以及一键复制远端路径。
- **Google Drive 一键挂载与授权自动检测**：Google Colab 官方按单台虚拟机容器隔离云盘临时凭据（`dfs_ephemeral`），每台新实例独立授权云盘访问；在实例卡片点击「挂载」并在浏览器点一次允许后，插件后台约 2 秒自动检测生效并挂载至 `/content/drive`（等待授权期间不阻塞 Jupyter 内核，且该实例存活期内重启内核会自动静默重挂）。

<div align="center">
  <img src="./images/zh-07-drive.png" width="320" alt="云端文件管理与已挂载的 Google Drive">
</div>

---

### 5. 多账号算力管理、环境变量注入与闲置自动关机

- **多账号管理、多实例并发与云端实例接管**：支持一键导入本机 [`google-colab-cli`](https://github.com/googlecolab/colab-cli) 登录凭据，或直接在侧边栏登录多个 Google 账号，一键切换活跃账号、开启多账号同时抢卡、在同一账号下并行开启 GPU + CPU 等多并发实例，并自动发现与一键接管/释放在 Colab 网页端开启的未纳管实例；实时查看算力单元（CU）余额、每小时消耗速率与即将到期额度提醒。
- **模型令牌与环境变量自动注入**：在「密钥与模型」页配置 `HF_TOKEN`（支持一键验证 Hugging Face 账号身份并开启 `HF Transfer` 加速拉取模型）、`WANDB_API_KEY` 及自定义环境变量，新建实例与启动训练时自动注入云端环境，无需在对话中手动粘贴密钥。
- **实例保活、单机锁定保活、闲置自动关机与网络代理**：支持单台实例独立开启「持续保活」豁免（可通过侧边栏卡片开关或直接让 Agent 锁定保活/定时保活）、全局默认 1 小时无人值守闲置自动释放（未锁定保活的实例无运行任务且连续 60 分钟无操作自动销毁避免忘关机扣费）、一键全停释放，以及 HTTP / HTTPS / SOCKS5 本地代理设置与连通性测速。

<div align="center">
  <img src="./images/zh-08-vault.png" width="285" alt="模型令牌与环境变量自动注入">
  &nbsp;&nbsp;
  <img src="./images/zh-09-settings.png" width="285" alt="保活策略、闲置自动关机与网络代理设置">
</div>

---

## 安装与启用

**环境要求**：已安装 **Google Antigravity**、**Node.js `>= 22.0`**，以及 Google 账号。本仓库**零第三方 npm 依赖，无需执行 `npm install` 或任何编译步骤**，克隆到插件目录即可直接使用。

### 1. 安装到 Google Antigravity

**方式一 — 直接在 Antigravity 对话中一句话安装（推荐）：**

在任意 Antigravity 聊天框直接发送：

> `帮我安装 https://github.com/fengx1a0/Colab-Supervisor 这个插件，克隆到 ~/.gemini/config/plugins/colab-supervisor`

**方式二 — 终端一行命令直装：**

macOS / Linux：

```bash
git clone https://github.com/fengx1a0/Colab-Supervisor.git "$HOME/.gemini/config/plugins/colab-supervisor"
```

Windows（PowerShell）：

```powershell
git clone https://github.com/fengx1a0/Colab-Supervisor.git "$env:USERPROFILE\.gemini\config\plugins\colab-supervisor"
```

*（如本机已配置 `agy` 命令行，也可执行 `agy plugin install https://github.com/fengx1a0/Colab-Supervisor`；或克隆到任意本地目录后执行 `npm run install-plugin` 同步安装。）*

### 2. 打开右侧边栏直接使用

1. 打开 Antigravity 的 **Plugins / Customizations（插件管理）** 页面（`customization://colab-supervisor`），开启 **Colab Supervisor**（首次克隆安装后如列表尚未刷新，刷新界面或重启一次客户端即可显示）。
2. 在任意对话窗口右侧边栏点击 **`+` → Colab Supervisor**，即可打开可视化面板立即开始使用。

### 3. 或在对话中直接让 Agent 调度

启用插件后，也可以直接在聊天框里用自然语言交给 Agent 全程执行：

- *“调用 Colab 训练当前项目的 `train.py`，跑完把 `/content/checkpoints` 下载回本地并自动释放实例。”*
- *“调用 Colab 训练：最优显卡等待时间 1 个小时，回退显卡类别等待时间 30 分钟。”*
- *“查看我当前的 Colab 算力余额和在线实例，确认没有闲置忘关的机器。”*

---

## 目录结构

```text
colab-supervisor/
├── assets/                 # 插件图标 (logo.svg) 与内置图标许可协议
├── docs/
│   ├── CHANGELOG.zh-CN.md  # 简体中文版本更新日志
│   ├── README.zh-CN.md     # 简体中文完整说明文档
│   └── images/             # 带浅色衬底边框的侧边栏功能截图（中英双语）
├── hooks/                  # Antigravity 任务生命周期通知钩子
├── lib/                    # Colab 算力分配、全自动训练执行、云盘挂载与工具服务核心
├── rules/                  # Agent 调度与运行规则 (AGENTS.md)
├── scripts/                # 本地插件安装同步脚本 (install-plugin.mjs)
├── sidecars/colab_panel/   # Antigravity 右侧边栏面板 Web 前端与服务入口
├── skills/colab-supervisor/# Agent 技能指南、后台服务与 colab-ctl 脚本
├── CHANGELOG.md            # 英文版本更新日志 (Keep a Changelog 规范)
├── hooks.json              # Antigravity 钩子配置清单
├── mcp_config.json         # Antigravity 工具服务清单
├── plugin.json             # Antigravity 插件主清单
└── package.json            # 项目包元数据
```

## 开源协议

基于 [MIT License](../LICENSE) 开源；内置 Lucide 图标遵循其 [ISC 许可协议](../assets/LUCIDE-LICENSE)。

