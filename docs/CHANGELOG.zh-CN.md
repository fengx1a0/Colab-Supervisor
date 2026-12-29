# 更新日志 (Changelog)

[English](../CHANGELOG.md) · **简体中文**

本文件记录 **Colab Supervisor** 的所有重要版本变更。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范，版本号遵循 [语义化版本 2.0.0 (SemVer)](https://semver.org/lang/zh-CN/)。

---

## [1.2.1] - 2026-12-30

### 问题修复 (Fixed)
- **修复新开实例点击「挂载」Google Drive 时误报 `QUOTA_OR_ENTITLEMENT_DENIED (400)` 的问题**：Google Colab 的 `credentials-propagation` 接口在尚未完成浏览器授权的新实例上调用 `dryrun=false` 会直接返回 `HTTP 400 Bad Request`（仅 `dryrun=true` 返回 `HTTP 200` 与 `unauthorized_redirect_uri` 授权链接，而在浏览器点击允许后 `dryrun=false` 才返回 `HTTP 200` 提交凭据）。现已在 `mount()` 中自动回退调用 `dryrun=true` 获取授权链接、在 `completeDrive()` 中将未授权 `400` 转为明确的中文引导提示，并将 `QUOTA_OR_ENTITLEMENT_DENIED` 错误码严格限定于 `assign` 分配接口。

---

## [1.2.0] - 2026-12-25

### 新增功能 (Added)
- **单实例独立「持续保活」锁定（支持永久或按分钟定时豁免）**：在侧边栏实例卡片、抢卡建机抽屉、提交训练任务抽屉、`colab_kernel(action: "keepalive")`、`colab_job_run` / `colab_sniper_start` / `colab_runtime_create`（`pinKeepAlive: true`、可选 `holdMinutes`）及 `colab-ctl keepalive` 中新增单机锁定保活能力。开启后仅针对该台实例持续发送保活脉冲并豁免全局无任务自动销毁（同时自动豁免默认 `autoStop` 与 Stop Hook 关机提醒），不再需要修改全局设置影响其他实例的防空烧保护。

### 优化与变更 (Changed)
- **全局无任务自动销毁默认值调整为 `1 小时`（`60 分钟`）**：将未锁定保活实例的默认无任务保活与闲置自动释放阈值从 30 分钟调整为 **1 小时（`60 分钟`）**（`keepAliveHours: 1`、`idleWarnMinutes: 45`、`idleAutoStopMinutes: 60`）。

---

## [1.1.9] - 2026-12-24

### 问题修复 (Fixed)
- **修复浏览器点击“允许”后点确认挂载无响应（`dryrun=false` 凭据提交）**：修复 `mount()` 与 `completeDrive()` 仅使用 `dryrun=true` 校验授权状态的问题（Colab 服务端在浏览器点击允许后，`dryrun=true` 仍返回 `false`，必须调用 `dryrun=false` 才会将 OAuth 凭据正式下发至实例容器并返回 `success: true`）；现在浏览器点完允许后切回窗口或点击「我已在浏览器允许，立即挂载」即可一次提交并挂载 `/content/drive`。
- **修复抽屉打开时提示消息被遮挡及切回窗口与手动点击的并发竞态**：将 `#notifications` 动态挂载至当前顶层 `<dialog>`（`syncToastHost`，关闭抽屉时无损迁回 `body`），消除 HTML5 Top Layer 遮挡抽屉内复制/报错提示的问题；同时合并窗口 `focus` 自动核验与手动点击按钮的同一个 `inflight` Promise，并实时显示挂载进度与内联错误说明。

---

## [1.1.8] - 2026-12-24

### 问题修复 (Fixed)
- **修复 Google Drive 授权落入内置弹窗导致反复登录失效的问题**：将云盘授权、账号 OAuth 登录与打开 Colab 网页统一改为调用宿主 `window.sidecar.ui.openExternal` + 原生系统默认浏览器兜底（`ui/open-external`），直接调起外部 Chrome / Safari 复用已有登录态完成 `gsession` 回调，彻底解决内置隔离弹窗循环要求登录的问题；同时移除等待期间每 `2.5s` 盲轮询 `dryrun=true` 避免后台刷新覆盖 `state.token`，并在授权抽屉新增目标账号提示、**复制授权链接**（方便粘贴到指定 Chrome 多账号窗口）、**刷新链接**与切回窗口自动检测挂载。

---

## [1.1.7] - 2026-12-24

### 优化与变更 (Changed)
- **每卡并发探测路数上限放宽至 `1–8` 路**：解除原先硬编码的 `4` 路上限，在抢卡抽屉、全局设置、CLI 与 MCP 工具中统一支持 **`1–8` 路/卡**（Colab 服务端对单次 `POST /tun/m/assign` 排队保持约 30–35 秒，单卡 5–8 路平均发包率仅 `0.15–0.25 req/s`，并继续由 AIMD `HTTP 429` 自适应退避兜底）。

### 问题修复 (Fixed)
- **修复多张旗舰卡并发阶段忽略每卡并发路数（仅跑 `1 路/卡`）的问题**：修复 `buildStageLanes` 在 `concurrent_top_tier` 多卡并发阶段未乘算 `singleSpecWorkers`（导致选 2 张卡设 4 路实际只跑 `2/2` 即每卡 1 线程）以及单卡第 `2..N` 路被 `hedged` 延迟锁定的问题；现在每张并发候选卡均按设定的每卡路数轮询交错发射（如 `2 卡 × 4 路 = 8/8 并发`、`1 卡 × 5 路 = 5/5 并发`），同时完整保留多路同中自动退多余卡、同号 `HTTP 412` 3.5 秒建连防撞、单卡 `400` 降维续抢与 `CPU` 单路保护。

---

## [1.1.6] - 2026-12-24

### 问题修复 (Fixed)
- **长时运行后台高 CPU 占用根治（实测断网负载从 `~73.9%` 降至 `0.35%`）**：将 `lib/redact.mjs` 中随云端同步不断累积的动态 JWT 令牌限制为 `96` 条 LRU 有界缓存，改为单次预编译组合正则脱敏，并为历史训练任务增加按密钥版本绑定的脱敏结果缓存（`JobRunner.#scrubCache`），使 2,500 次令牌刷新 + 48 条 32KB 历史任务下的全量快照耗时从 `~720–2560 ms` 降至 `~6.8 ms`。
- **消除侧边栏「待命 ↔ 同步中/刷新」频繁跳变与 1 秒轮询风暴**：将侧边栏每次刷新的 5 次独立 IPC 请求与 `scutil --proxy` 调用合并为单次 `panel/snapshot` 快照请求；移除 `180ms` 超时即标记 `warming: true` 并退化为 `1s` 高频轮询且不推进 `nextRemote` 的竞态逻辑；注入首屏实时进程态（`__CB_BOOT_DATA__`）并在守护进程 PID 存活期间锁定非待命状态，彻底消除顶栏徽章跳变。
- **断网期间指数退避、磁盘写入去重与代理探测合并**：为云端账号同步加入断网指数退避（`15s → 30s → 60s → 120s`），对 macOS `/usr/sbin/scutil --proxy` 增加并发去重与 60 秒结果缓存；`daemon-state.json` 仅在实际持久化字段变更时落盘（断网期间 `0` 次重复 `fsync` 写入），并拦截本机断网引发的误报 `cleanup_failed` 告警。
- **修复满 30 分钟空闲自动退出失效与云端已回收僵尸会话清理**：将侧边栏全部被动只读查询路由（`panel/snapshot`、`overview`、`jobs/list`、`settings/get`、`vault/list-masked`、`wait`、`inbox` peek）纳入 `passive` 判定，避免开着侧边栏阻止守护进程 30 分钟无任务自动退出；当云端 `assignments` 确认非抢卡/非启动态旧会话已被 Google 回收时自动清理本地残留会话。

---

## [1.1.5] - 2026-12-24

### 优化与变更 (Changed)
- **对齐 Google Colab 单实例云盘授权机制与非阻塞按需挂载**：根据 Google Colab 官方 `dfs_ephemeral` 按单台虚拟机 `endpoint` 隔离云盘凭据的安全边界（同账号不同实例无法跨机器共享授权），移除账号卡片上易产生跨机误解的「自动挂 Drive」开关，将分配实例抽屉中的「挂载 Google Drive（新机需授权）」改为按需勾选（默认关闭），为待授权状态行新增 `×` 一键取消按钮（`runtimes/cancel-drive`），并统一修正侧边栏提示、授权抽屉、技能说明与中英文 README 描述。

### 问题修复 (Fixed)
- **云盘挂载预检与等待授权全程零阻塞内核**：在调用 Jupyter 内核执行 `drive.mount()` 前先通过轻量 HTTP `dryrun`（`credentials-propagation/<endpoint>`）预检当前实例授权状态，消除未授权新机开机时无效拉起或阻塞 Python 内核的问题；点击「挂载」等待浏览器点击允许期间保持内核 `idle` 可自由运行终端与训练任务。

---

## [1.1.4] - 2026-12-24

### 优化与变更 (Changed)
- **顶部极简当前账号小字状态行**：移除总览页顶部突兀的黄色非活跃账号扣费警告卡片，改为一行轻量灰字提示当前使用账号（多账号时支持一键平滑跳转至账号池切换）。

---

## [1.1.3] - 2026-12-24

### 问题修复 (Fixed)
- **冷启动内核探测超时防误毁真机**：新分配实例在容器冷启动阶段若首次 `nvidia-smi` 探测超时（`vramTotalMb === 0`），不再误判为 `INSUFFICIENT_VRAM` 释放真机；同时将首次硬件探测超时放宽至 `45s`、兼容 `nvidia-smi` 输出 `[N/A]` 或浮点字段，并在建连 6 秒后自动后台补测回填硬件遥测数据。
- **严禁非 `HTTP 412` 提前终止抢卡队列**：除抢卡命中、手动停止、确认超出账号最大并发实例上限（`HTTP 412`）或登录凭证失效（`401/403`）外，遇到任何 `5xx` 容量不足、显存重抽、连续网络抖动或单卡瞬时 `400` 均自动退避并持续抢占至设定时长结束，严禁中途提前停机。
- **实例建连期间暂停同号冗余并发请求**：当同账号已有通道拿到实例正在启动内核（`starting`）时自动暂停发射新的兄弟探测请求，消除建连窗口期的无意义 `412` 刷屏。

---

## [1.1.2] - 2026-12-24

### 优化与变更 (Changed)
- **抢卡状态卡顶栏防换行布局**：将抢卡卡片顶栏拆分为固定单行的「状态标题 + 右侧操作按钮」与次行「模式时长 + 目标账号徽章」，确保在 `400px` 窄侧边栏下「重配 / 关闭 / 停止」按钮始终右对齐不掉行。

### 问题修复 (Fixed)
- **按卡型物理显存上限自适应钳制 `minVramGb`**：无论首档单抢、两阶段回退还是单次直开，当全局 `minVramGb` 超过目标卡型的物理显存上限时自动按该卡型基准显存下限校验（`L4 → 20 GB`、`T4 → 14 GB`、`A100 40G → 35 GB`、`H100 → 70 GB`），修复历史保存的高显存下限（如 `70 GB`）误释放刚抢到的 `L4 / T4 / A100 40G` 的问题，同时完整保留 `A100 80G >= 70 GB` 防暗降保护。
- **单账号多路并发探测自撞 `HTTP 412` 竞态保护**：当同账号某一并发通道刚拿到实例正在初始化内核与探测硬件（`starting`）或另有兄弟探测在途时，其余并发通道收到的 `HTTP 412` 自动暂缓 `2s` 等待结果，不再误判为整轮并发上限失败或污染限流状态。

---

## [1.1.1] - 2026-12-24

### 问题修复 (Fixed)
- **跨所有 Agent 对话全局持久关闭抢卡提示**：新增 `sniper/dismiss` 接口与共享磁盘记录 `ui-dismissed.json`（同步清理 `inbox` 未读抢卡事件与生命周期 Hook 提醒），在任一对话侧边栏点击 `×` 关闭抢卡提示后，所有已打开及新建的 Agent 对话均同步消失，不再跨对话重复弹出；后续新发起的抢卡任务仍正常展示。
- **`CPU` 触及单账号总实例上限提示文案与间距优化**：区分 `CPU` 请求自身触发单账号总并发上限与 GPU 并发受限的 `HTTP 412` 指引文案，并修正非活跃账号扣费提示条的分隔间距。

---

## [1.1.0] - 2026-12-24

### 新增 (Added)
- **在线实例工作流卡片与多轮历史切换器**：重构「训练任务」页为单实例工作流视图，配备双层硬件遥测头部、全宽 `第 k/N 轮 · 历史轮次` 下拉选择器、自适应进度与指标面板、实时可交互 Loss / Val Loss 双线曲线，以及双行紧凑的已结束实例归档栏。
- **结构化 `train.log` 日志查看器**：支持自动剥离 ANSI 控制符、合并 `\r` 进度条刷屏、折叠冗长依赖安装输出，提供 `精简 / 异常 / 全量` 三档筛选与 Python Traceback 报错堆栈一键滚动定位。
- **算力规格详情透视面板（9 卡快切对比）**：点击卡池任意算力磁贴即可查看全系 9 档硬件（`H100`、`A100 80G`、`G4 96G Blackwell`、`A100 40G`、`v6e-1`、`L4`、`T4`、`v5e-1`、`CPU`）的 2×2 核心参数矩阵、4 维性能与每 CU 性价比水位条及当前余额预计可跑时长，支持顶部 9 卡横向一键快切与直接分配。
- **云端未纳管实例自动发现与一键接管**：切换账号与抢卡基线探测时即时同步云端 `assignments`，自动展示在 Colab 网页 / Notebook 开启的未纳管实例卡片（含卡型与费率），支持一键**「接管」**（自动探测识别真实 GPU 型号）或**「释放」**。
- **同账号 GPU + CPU 多实例并发能力**：全链路将 Colab 为 CPU 实例返回的 `NONE` / `DEFAULT` 统一归一化为 `CPU`（`0.07 CU/hr`、专属 `RAM + CPU` 双仪表盘）；分配 `CPU` 默认启用「单次立即建机 · 不排队」直连创建并将并发探测锁为单路，同时保护在跑实例与网页新开实例不被 GPU 抢卡基线清理误碰。

### 优化与变更 (Changed)
- **通知静默降噪与防重机制**：移除并发探测过程中的 `sniper_tier_limit` 弹窗风暴；侧边栏处于前台可见时自动抑制系统桌面通知，后台通知按会话启用 60 秒冷却去重并限制面板内 Toast 并发数。
- **窄侧边栏（`400px–512px`）中英文全视图排版适配**：全面消除各标签页与抽屉在窄侧栏下的数字截断、徽章挤压与横向溢出。

### 问题修复 (Fixed)
- **TPU（`v6e-1` / `v5e-1`）与全卡独立点选/取消**：移除将两张 TPU 捆绑重注入的旧状态同步逻辑，改为单一队列状态源 + `exactSpecs` 保真传递，使全部 9 款硬件在抢卡抽屉、默认设置与后台任务提交中均支持独立选中与取消。
- **多账号 `HTTP 412` 按目标账号严格归因**：每次抢卡持久化记录 `targetAccountIds`，`HTTP 412` 并发上限诊断严格限定在本次目标账号范围内，彻底消除跨账号误报其他账号在线显卡的问题，并在切号后自动隐藏非当前账号的已结束失败提示卡。

---

## [1.0.0] - 2026-12-21

### 新增 (Added)
- **Google Antigravity 侧边栏插件首发版本**：内置右侧边栏可视化面板（`sidecars/colab_panel`）、后台守护服务、`colab-ctl` 命令行、生命周期钩子与 18 个 `colab_*` MCP 工具，零第三方 npm 依赖，克隆即用。
- **两阶段旗舰三卡并发抢占与逐级兜底**：第一阶段亚秒级并发抢占 `H100 + A100 80G + G4`（默认 15 分钟），超时自动按 `A100 40G → TPU v6e-1 → L4 → T4 → TPU v5e-1` 逐档回退（默认每档 10 分钟），并支持按任务代码自动抉择 TPU 入队。
- **独立脱离后台训练与锁卡在线复跑**：训练以云端独立 Linux 后台进程运行（不阻塞交互终端），自动解析 `tqdm` / PyTorch / Hugging Face 进度与指标，支持成功后自动释放核验及报错保留原机在线调试复跑。
- **远程交互终端、Notebook 执行与 Google Drive 自动挂载**：侧边栏直连云端 Jupyter 内核运行 Python / Shell / `%%bash` 并内联渲染 Matplotlib 图表，支持本地 `.ipynb` 云端执行、可视化云端文件浏览传输，以及一次授权后新实例全自动挂载 `/content/drive`。
- **多账号 CU 账本、本机 `0600` 密钥库与防空烧看门狗**：支持一键导入 `colab-cli` 登录态与多账号 OAuth 登录、实时算力余额与消耗速率统计、`HF_TOKEN` / `WANDB_API_KEY` 自动注入、定时保活脉冲、无操作满 30 分钟自动关机防空烧，以及 HTTP / HTTPS / SOCKS5 代理配置与测速。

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
