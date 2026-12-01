# 引擎生命周期：按需拉起 / 闲置释放（方案，未实现）

> 状态：**方案备查，代码未改**。定案后再按本文的接线点动手。
> 起因：想知道「开机自启会不会一直占显存」。结论是不会——占显存的是「跑完一单之后的引擎」，
> 不是「启动」。

---

## 1. 实测：显存到底什么时候被占

RTX 3060 12 GB，`system_stats` 的 `vram_free` 为准（`torch_vram_total` 不反映真实占用，
占用 9.7 GB 时它仍显示 0.03 GB，别拿它判断）。

| 状态 | `vram_free` | 说明 |
|---|---|---|
| 引擎刚启动、没跑过任务 | **10.99 GB** | 12.88 − 10.99 ≈ 1.9 GB 是桌面/浏览器等 |
| 跑完 1 单 `z-image-turbo` 512²/8 步（16 s） | **1.23 GB** | 引擎拿走约 9.7 GB，60 s 内不回落 |
| `POST /free {"unload_models":true,"free_memory":true}` | **10.92 GB** | 立即归还；下一单多付 10~15 s 重载 |

两条结论：

1. **冷启动不占显存**，模型懒加载。所以「开机自启引擎」本身没有显存代价。
2. 真正的浪费是「用过一次之后一直挂着 9.7 GB」，直到有人 `/free` 或重启引擎。

`mbai serve` 侧完全不碰 GPU：`platform_core/` 没有任何 `import torch`，
`nvidia-smi --query-compute-apps` 里只有引擎那个 python 进程。

---

## 2. 三处必须先改的地方

「平时关着、用到再拉起」跑不通，不是因为显存，是因为这三处：

| 位置 | 现状 | 后果 |
|---|---|---|
| `apps/web/src/App.tsx:498` | `disabled={!variant \|\| (needsComfy && !engineOk) \|\| offline}` | 引擎离线时，comfy 变体的提交按钮是灰的，**压根没机会触发按需启动** |
| `apps/api/main.py:78` | `{k: await get_adapter(k).health() for k in kinds}` 串行，comfy `timeout=5` | 引擎离线时每次 `/v1/health` 卡 5 秒（前端 15 s 轮询一次，不致命但一直转圈） |
| `platform_core/worker.py:78` | 直接 `adapter.submit()` | 引擎没起来就整单失败，不会自己拉起 |

最小改法：

- 前端：`needsComfy && !engineOk` 时按钮**可点**，文案改成「引擎未启动，提交后自动拉起」；
- `/v1/health`：给 comfy 单独 1 s 超时 + 结果缓存 10 s，别让离线和慢引擎拖垮整个接口；
- `worker._execute`：提交前 `await supervisor.ensure("comfy")`。

---

## 3. 落点：新模块 + 三处接线

新增 `platform_core/engine_supervisor.py`（纯标准库 + httpx，约 150 行）：

```
POST /v1/jobs → worker._execute → supervisor.ensure("comfy")    # 不在线则启动并等 ready
lifespan 协程 → 每 60 s：无 queued/running 且闲置 > T → 释放
```

**不要动 `Adapter` 契约**。`base.py` 的 `submit/status/cancel/collect/health` 是「引擎语义」，
启动/关停是「进程管理」；塞进 `Adapter` 会让 cli 适配器背一个它根本不需要的生命周期。

### 3.1 进程归属（安全阀，必须有）

- 平台拉起的引擎：写 `data/comfy.pid`，记录 pid + 启动命令行。
- 接管校验：pid 存在 **且** 命令行含 `engines/comfy` 才认为是自己的。
- **不是自己拉起的（手工跑 `start-engine.ps1`、或别的项目在用）只 `/free`，不 kill。**
  杀掉别人正在用的引擎是不可逆事故，不能靠「应该没人用吧」。
- 平台启动时若发现孤儿 pid（上次被强杀留下的），接管它，不要再起一份。

### 3.2 杀之前的两个前置检查

1. `store` 里没有 `queued` / `running` 任务（worker 是单线程串行，`worker_concurrency=1`）；
2. 引擎自己的 `/queue` 也没有 running——**用户可能直接在 8188 原生界面上出图，平台看不见**。

`comfy_client.py` 已有查队列的能力，不用新写 HTTP。

---

## 4. 两档的代价（决定做到哪一级）

| 动作 | 省下 | 下次成本 |
|---|---|---|
| `POST /free` | 9.7 GB 显存 | 10~15 s 重载（权重还在 RAM 页里） |
| 终止进程 | 显存 + 进程 RAM | **30 s 冷启动**（实测到端口 ready）+ 首单图编译 |

「先 `/free` 再杀」有意义：闲置 10 分钟的概率远大于闲置 1 小时，只还显存、不杀进程能省掉那 30 秒。

建议默认：`/free` 用 10 分钟，kill 用 60 分钟，两个阈值都能单独关掉。

### 配置（走 `.env`，与现有风格一致）

```ini
PLATFORM_COMFY_AUTOSTART=false          # 默认关，不改变现有行为
PLATFORM_COMFY_IDLE_UNLOAD_SEC=600      # 0 = 关闭
PLATFORM_COMFY_IDLE_STOP_SEC=3600       # 0 = 关闭
PLATFORM_COMFY_START_TIMEOUT_SEC=180    # 冷启动上限，超时让任务明确失败
```

---

## 5. 未验证 / 风险

- [未知] 引擎进程空闲时的 RAM 占用没量过。如果只有 1~2 GB，「杀进程」的收益就只剩心理安抚，
  值不值 30 秒冷启动要实测后再定。
- [推断] kill-后首单要多付「图编译」时间，量级未测（H3 那种大模型实测是 196 s 里一半耗在编译，
  小模型应该少得多，但没数字）。
- [推断] 自动 kill 会让「点提交后等 30 秒才开始」成为常态。如果使用节奏是
  「开一次只用一分钟」，常驻反而更舒服——这条只能按实际使用习惯定。
- Windows 上子进程不随父进程退出：平台被强杀后引擎会残留，靠 pid 文件接管，不能指望父进程带死。

---

## 6. 开机自启（与上面独立，可以先做）

只自启**平台**，引擎交给 supervisor 管，自启列表里只有一个进程，好排障。

任务计划程序，登录时触发、无窗口：

```powershell
schtasks /Create /TN "mbai-platform" /SC ONLOGON /RL HIGHEST /TR ^
  "cmd /c cd /d D:\AI\mbai-platform && uv run mbai serve --host 0.0.0.0 --port 8010" /F
```

注意：

- 用 `uv run` 会拉起 `uv.exe` 再转 python，**停止时按 pid 杀不干净**，`/TR` 里最好直接写
  `.venv\Scripts\python.exe -m ...` 或 `uv run` 的绝对路径；启动后从 `Get-NetTCPConnection -LocalPort 8010`
  反查真实 pid。
- `--host 0.0.0.0` 会暴露到局域网，无鉴权，**不要映射公网**（AGENTS.md §9）。
- 开机自启后第一次打开页面，`/v1/health` 会显示引擎离线——这是正常的，按需启动生效后文案要改成
  「引擎未启动」而不是「引擎离线」，否则像故障。
