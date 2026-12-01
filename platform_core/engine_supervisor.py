"""引擎生命周期：按需拉起 ComfyUI、闲置还显存、再久关进程。

只处理 comfy 这种「常驻服务型」引擎。cli 引擎本来就是一次性子进程，任务结束即退出，
不归这里管；worker 对非 comfy 变体调用 ensure_for 会直接返回。

三条安全规则（改这里之前先读完）：

1. **只杀自己拉起的进程**。`data/comfy.pid` 里同时存 pid 和进程创建时间，
   因为 Windows 会复用 pid，只比对 pid 会把无关进程当成引擎杀掉。
2. **别人拉起的引擎只 /free、不 kill**。手工跑 `start-engine.ps1`、或者别的项目正在用
   同一个端口时，杀进程是不可逆事故。
3. **杀之前看引擎自己的队列**。用户可能直接在 8188 原生界面出图，平台看不见那类任务。
"""

from __future__ import annotations

import asyncio
import json
import logging
import subprocess
import sys
import time
from urllib.parse import urlparse

import httpx

from .adapters.base import AdapterError
from .comfy_client import ComfyClient
from .settings import settings

_logger = logging.getLogger("platform.engine_supervisor")

# 探活超时：比适配器的 5 秒短。这个函数在每次 comfy 任务提交前都会走一遍，
# 引擎离线时不能被拖住
_PROBE_TIMEOUT = 1.0
# 等引擎就绪的轮询间隔
_POLL_INTERVAL = 1.0
# pid 文件里的创建时间允许的误差（秒）
_START_TIME_TOLERANCE = 1.0


def _process_start_time(pid: int) -> float | None:
    """读 Windows 进程创建时间（Unix 秒）；进程不存在或非 Windows 返回 None。

    用途见模块头第 1 条：pid 会被复用，必须靠创建时间确认「这还是我拉起的那个进程」。
    """
    if sys.platform != "win32" or pid <= 0:
        return None
    import ctypes
    from ctypes import wintypes

    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    # 64 位句柄必须显式声明返回类型，否则被截断成 32 位
    kernel32.OpenProcess.restype = wintypes.HANDLE
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        return None
    try:
        creation = wintypes.FILETIME()
        exit_time = wintypes.FILETIME()
        kernel_time = wintypes.FILETIME()
        user_time = wintypes.FILETIME()
        ok = kernel32.GetProcessTimes(
            handle,
            ctypes.byref(creation),
            ctypes.byref(exit_time),
            ctypes.byref(kernel_time),
            ctypes.byref(user_time),
        )
        if not ok:
            return None
        # FILETIME 是自 1601-01-01 起的 100ns 计数
        ticks = (creation.dwHighDateTime << 32) | creation.dwLowDateTime
        return ticks / 1e7 - 11644473600
    finally:
        kernel32.CloseHandle(handle)


class EngineSupervisor:
    """引擎看门人：拉起、等就绪、还显存、关进程。

    单例在 service.py 里创建，生命周期跟着平台进程走。
    """

    def __init__(self) -> None:
        self._proc: subprocess.Popen | None = None
        self._lock = asyncio.Lock()
        # 最后一次「有任务在跑」的时间，闲置计时从这里起算
        self._last_used = time.time()
        # 本轮闲置周期里是否已经还过显存，避免每 60 秒重复 /free
        self._freed = False
        self.pid_file = settings.data_dir / "comfy.pid"

    # ---------- 对外接口 ----------

    async def is_alive(self) -> bool:
        """引擎是否可达。失败不抛异常，调用方只看 bool。"""
        try:
            async with httpx.AsyncClient(timeout=_PROBE_TIMEOUT) as client:
                resp = await client.get(f"{settings.comfy_url}/system_stats")
            return resp.status_code == 200
        except Exception:  # noqa: BLE001 - 探活失败就是「不在线」，不值得上报
            return False

    async def ensure_for(self, engine_kind: str) -> None:
        """任务执行前调用：引擎不在线就拉起来并等它就绪。

        只对 comfy 生效。autostart 关着时不做启动，但仍要给出可读的失败原因——
        否则调用方拿到的是 httpx 的 ConnectError，看不出「引擎没开」这件事。
        """
        if engine_kind != "comfy":
            return
        if not settings.comfy_autostart:
            if not await self.is_alive():
                raise AdapterError(
                    "引擎未启动：运行 scripts\\start-engine.ps1，或设置 PLATFORM_COMFY_AUTOSTART=true 让平台托管"
                )
            self._touch()
            return
        async with self._lock:
            if await self.is_alive():
                self._touch()
                return
            await self._start()

    def touch(self) -> None:
        """任务结束时调用，重置闲置计时。"""
        self._touch()

    async def idle_tick(self, busy: bool) -> None:
        """看门循环每 60 秒调一次。busy = 平台队列里还有排队/执行中的任务。"""
        if not settings.comfy_autostart:
            return
        if busy:
            self._touch()
            return

        idle = time.time() - self._last_used
        # 先看关停阈值：到点了就直接关，没必要再单独走一次 /free
        if settings.comfy_idle_stop_sec and idle >= settings.comfy_idle_stop_sec:
            if await self._may_stop():
                await self._stop()
                return
            # 关不掉（不是自己拉起的 / 引擎里还有别人的任务）：至少把显存还了，
            # 否则「不能杀」会连带「不能释放」，比什么都不做更糟
            if not self._freed and await self.is_alive():
                await self._free()
            return
        # 没到关停阈值但闲置够久：还显存，进程留着，下次回来只多等十几秒
        if (
            settings.comfy_idle_unload_sec
            and idle >= settings.comfy_idle_unload_sec
            and not self._freed
            and await self.is_alive()
        ):
            await self._free()

    # ---------- 内部 ----------

    def _touch(self) -> None:
        self._last_used = time.time()
        self._freed = False

    def _read_pid(self) -> dict | None:
        """读 pid 记录并校验创建时间；对不上就当没有（pid 被复用或记录过期）。"""
        if not self.pid_file.exists():
            return None
        try:
            rec = json.loads(self.pid_file.read_text(encoding="utf-8"))
            pid = int(rec.get("pid") or 0)
            recorded_start = float(rec.get("start") or 0.0)
        except Exception:  # noqa: BLE001 - 坏文件当不存在处理，下次启动会覆盖
            return None
        actual_start = _process_start_time(pid)
        if actual_start is None:
            return None
        if recorded_start and abs(actual_start - recorded_start) > _START_TIME_TOLERANCE:
            return None
        return rec

    def _write_pid(self, pid: int) -> None:
        # 刚启动的进程可能还读不到创建时间，重试几次；仍然失败就写 0（退化为只比对 pid）
        start = None
        for _ in range(10):
            start = _process_start_time(pid)
            if start is not None:
                break
            time.sleep(0.1)
        payload = {"pid": pid, "start": start or 0.0, "url": settings.comfy_url}
        self.pid_file.write_text(json.dumps(payload), encoding="utf-8")

    async def _start(self) -> None:
        """拉起引擎；已有可用记录时改为接管，不重复起第二份。"""
        parsed = urlparse(settings.comfy_url)
        # 引擎地址指到别的机器时，本机不该也不能替它起进程
        if (parsed.hostname or "") not in {"127.0.0.1", "localhost", "::1"}:
            raise AdapterError(
                f"引擎地址 {settings.comfy_url} 不是本机，无法自动启动；请手工起引擎或改 PLATFORM_COMFY_URL"
            )

        # 上次平台被强杀时引擎可能还活着，直接接管，避免再起一份抢显存
        if self._read_pid() is not None:
            _logger.info("接管已在运行的引擎 %s", settings.comfy_url)
            await self._wait_ready()
            return

        python = settings.comfy_python_path
        if not python.exists():
            raise AdapterError(f"引擎环境不存在: {python}（先跑 scripts\\install-comfy-env.ps1）")
        if not settings.comfy_home.exists():
            raise AdapterError(f"引擎目录不存在: {settings.comfy_home}")

        settings.logs_dir.mkdir(parents=True, exist_ok=True)
        log_path = settings.logs_dir / "comfy.log"
        cmd = [
            str(python),
            "main.py",
            "--listen",
            parsed.hostname or "127.0.0.1",
            "--port",
            str(parsed.port or 8188),
            "--disable-auto-launch",
        ]
        _logger.info("启动引擎: %s (cwd=%s, log=%s)", " ".join(cmd), settings.comfy_home, log_path)
        with open(log_path, "ab") as log:
            self._proc = subprocess.Popen(  # noqa: S603 - 命令来自本机配置，不是外部输入
                cmd,
                cwd=str(settings.comfy_home),
                stdout=log,
                stderr=subprocess.STDOUT,
                # 不弹控制台窗口（任务计划程序/后台启动时用）
                creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
            )
        self._write_pid(self._proc.pid)
        await self._wait_ready()

    async def _wait_ready(self) -> None:
        deadline = time.time() + settings.comfy_start_timeout_sec
        while time.time() < deadline:
            if await self.is_alive():
                self._touch()
                _logger.info("引擎就绪: %s", settings.comfy_url)
                return
            # 进程自己退出了就别干等到超时，直接把 stderr 的位置告诉调用方
            if self._proc is not None and self._proc.poll() is not None:
                raise AdapterError(
                    f"引擎进程退出（code={self._proc.returncode}），详见 {settings.logs_dir / 'comfy.log'}"
                )
            await asyncio.sleep(_POLL_INTERVAL)
        raise AdapterError(f"引擎启动超时 {settings.comfy_start_timeout_sec}s，详见 {settings.logs_dir / 'comfy.log'}")

    async def _free(self) -> None:
        """卸载模型、清显存缓存。实测能还回 9.7 GB 显存 + 21.5 GB 内存。"""
        try:
            async with ComfyClient(settings.comfy_url, timeout=30) as client:
                await client.free()
            self._freed = True
            _logger.info("引擎闲置，已卸载模型释放显存（进程保留）")
        except Exception as e:  # noqa: BLE001 - 释放失败不影响后续任务
            _logger.warning("释放引擎显存失败: %s", e)

    async def _may_stop(self) -> bool:
        """关进程前的两道闸：是不是自己拉起的、引擎队列是不是空的。"""
        if self._read_pid() is None:
            _logger.info("引擎不是本平台拉起的，只释放显存、不关进程")
            return False
        try:
            async with ComfyClient(settings.comfy_url, timeout=5) as client:
                queue = await client.queue()
        except Exception:  # noqa: BLE001 - 引擎已不可达，直接当可以关
            return True
        busy = len(queue.get("queue_running") or []) + len(queue.get("queue_pending") or [])
        if busy:
            _logger.info("引擎队列还有 %s 个任务，本轮不关", busy)
            self._touch()
            return False
        return True

    async def _stop(self) -> None:
        rec = self._read_pid()
        if rec is None:
            return
        pid = int(rec["pid"])
        # 先尽量让引擎自己把模型卸掉，避免直接 taskkill 留下半写的产物
        await self._free()
        try:
            if sys.platform == "win32":
                # /PID 精确匹配，不用命令行匹配（会误伤同命令行的包装进程）
                subprocess.run(
                    ["taskkill", "/PID", str(pid), "/T", "/F"],
                    capture_output=True,
                    creationflags=subprocess.CREATE_NO_WINDOW,
                    timeout=30,
                )
            else:
                if self._proc is not None:
                    self._proc.terminate()
        except Exception as e:  # noqa: BLE001 - 关不掉就留着，不能因此崩掉看门循环
            _logger.warning("关闭引擎失败 pid=%s: %s", pid, e)
            return
        self.pid_file.unlink(missing_ok=True)
        self._proc = None
        self._freed = False
        self._touch()
        _logger.info("引擎闲置超时，已关闭进程 pid=%s", pid)


# 进程级单例：worker 和 API 共用同一份闲置计时与 pid 记录。
# 放在这里而不是 service.py，是因为 service 导入 worker，两边都要用会循环导入
supervisor = EngineSupervisor()
