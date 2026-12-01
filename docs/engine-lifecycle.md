# 引擎生命周期：按需拉起 / 闲置释放

> 状态：**已实现并实测通过**（`platform_core/engine_supervisor.py`）。
> 起因：想知道「开机自启会不会一直占显存」。结论是不会——占资源的是「跑完一单之后的引擎」，
> 不是「启动」。

---

## 1. 实测：资源到底什么时候被占

RTX 3060 12 GB / 64 GB RAM，`system_stats` 的 `vram_free` 和进程私有内存为准。

| 状态 | 显存剩 | 进程私有内存 | 整机内存剩 |
|---|---|---|---|
| 引擎刚启动、没跑过任务 | **10.99 GB** | 2.2 GB | 46.3 GB |
| 跑完 1 单 `z-image-turbo` 512²/8 步 | **1.23 GB** | **24.8 GB** | 33.6 GB |
| 之后 60 秒 | 1.24 GB | 24.8 GB | 33.6 GB |
| `POST /free` 之后 | **10.92 GB** | 3.3 GB | 45.4 GB |

三条结论：

1. **冷启动不占显存**，模型懒加载。
2. 跑完一单后常驻 **9.7 GB 显存 + 24.8 GB 内存**，不会自己还。
3. `/free` 能拿回 21.5 GB 内存 + 9.7 GB 显存，杀进程只再省最后 3.3 GB —— 但「关干净」
   对 12 GB 卡上跑别的模型（FramePack / See-through / 本地 LLM）是必要的。

`mbai serve` 本身不碰 GPU：`platform_core/` 没有任何 `import torch`。

---

## 2. 行为

| 时机 | 动作 |
|---|---|
| comfy 任务入队、引擎不在线 | 拉起引擎，等就绪（上限 `PLATFORM_COMFY_START_TIMEOUT_SEC`），期间任务 `phase=starting-engine` |
| 闲置 ≥ `PLATFORM_COMFY_IDLE_UNLOAD_SEC`（默认 300 秒） | `POST /free`：还显存 + 内存，**进程保留**，下次约 10~15 秒重载 |
| 闲置 ≥ `PLATFORM_COMFY_IDLE_STOP_SEC`（默认 1800 秒） | `/free` 后关进程，下次冷启动约 30 秒 |

**调用方完全不感知引擎**：`POST /v1/jobs` 只校验变体/参数/素材，然后 202 入队。
前端提交按钮不再因「引擎离线」禁用；顶栏把离线显示成「引擎待机 · 任务到达时自动启动」
（`/v1/health` 的 `comfy_autostart` 决定文案），只有接口断开才是故障。

cli 引擎（TTS / 超分 / FramePack）不受影响：本来就是一次性子进程，任务结束即退出。

---

## 3. 实现要点

```
platform_core/engine_supervisor.py   看门人（拉起 / 等就绪 / free / stop / 闲置计时）
platform_core/worker.py              提交前 ensure_for(engine)；结束时 touch() 重置计时
apps/api/main.py                     lifespan 起 60 秒看门循环；health 下发 comfy_autostart
platform_core/contracts.py           Job.phase（只用于前端提示，不参与状态机）
platform_core/adapters/comfy.py      health 2 秒超时 + 10 秒缓存
```

### 3.1 三条安全规则

1. **只杀自己拉起的进程**。`data/comfy.pid` 存 `{pid, start}`，`start` 是进程创建时间
   （ctypes `GetProcessTimes`）。Windows 会复用 pid，只比对 pid 会误杀无关进程。
2. **别人拉起的引擎只 `/free`、不 kill**。手工 `start-engine.ps1`、别的项目在同一个端口时，
   杀进程是不可逆事故。这种情况 pid 文件不存在 → `_read_pid()` 返回 None → 跳过 `_stop()`。
3. **杀之前查引擎自己的 `/queue`**。用户可能直接在 8188 原生界面出图，平台看不见那类任务。

关停前的检查顺序：`_read_pid()`（归属）→ `GET /queue`（空）→ `POST /free` → `taskkill /PID`
（精确 pid，不用命令行匹配，见 AGENTS.md 铁律 8）。

### 3.2 配置（`.env`）

```ini
PLATFORM_COMFY_AUTOSTART=true            # 默认 false，关掉即回到「手工起引擎」的行为
PLATFORM_COMFY_IDLE_UNLOAD_SEC=300       # 0 = 不还显存
PLATFORM_COMFY_IDLE_STOP_SEC=1800        # 0 = 不关进程
PLATFORM_COMFY_START_TIMEOUT_SEC=180
# PLATFORM_COMFY_HOME=<仓库>/engines/comfy  # 解释器默认用它的 .venv
```

---

## 4. 实测记录（本机，阈值临时改成 60/150 秒）

```
15:12:2x  平台启动（引擎 pid 32376 正在跑，pid 文件存在）
15:13:22  POST /free 200 → 「引擎闲置，已卸载模型释放显存（进程保留）」
15:15:22  GET /queue 200 → POST /free 200 → 「引擎闲置超时，已关闭进程 pid=32376」
          引擎端口消失，pid 文件删除
15:15:xx  提交任务 → 2 s 时 phase=starting-engine → 20 s 就绪开始出图 → 58 s succeeded
          （冷启动约 16 秒，模型加载 19 秒）
```

之后重启平台，引擎仍在运行且 pid 文件有效 → 新看门人直接沿用，不会起第二份。

---

## 5. 已知限制

- **闲置判定粒度是 60 秒**：阈值 1800 秒时，实际关停发生在 1800~1860 秒之间（看门循环的节拍）。
- **平台进程重启会把闲置计时归零**：`_last_used` 初始化为进程启动时刻，重启后重新从 0 算。
  对「关机重启」场景无害，对「频繁重启平台」会推迟回收。
- **不处理 `engines/comfy` 之外的引擎**：`ensure_for` 对非 comfy 直接返回。要按需拉起
  CosyVoice 之类，得先加常驻服务形态，目前它们都是一次性 CLI，没有可回收的东西。
- **pid 文件残留不致命**：记录对不上就当没有，下次任务重新拉起。
- **关停时若引擎正在被外部使用**（用户手动提交到 8188），`/queue` 检查能挡住；
  但如果外部只是「打开了网页没提交」，仍会被关掉——这是预期的，进程空闲就该回收。
