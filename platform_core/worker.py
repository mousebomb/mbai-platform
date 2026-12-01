"""执行器：从队列取任务 → 交给引擎适配器 → 收产物 → 落库。

引擎细节全部在 adapters/ 里：接新引擎只加适配器，这里的核心路径不动。
"""

from __future__ import annotations

import asyncio
import random
import time

from .adapters import get_adapter
from .adapters.base import Adapter, AdapterError, EngineState
from .contracts import Job, JobState
from .engine_supervisor import supervisor
from .refs import ref_path
from .registry import registry
from .settings import settings
from .store import JobStore
from .workflow import resolve_params


class Worker:
    def __init__(self, store: JobStore) -> None:
        self.store = store
        self._task: asyncio.Task[None] | None = None
        self._stopping = asyncio.Event()

    def start(self) -> None:
        self._task = asyncio.create_task(self._loop(), name="platform-worker")

    async def stop(self) -> None:
        self._stopping.set()
        if self._task:
            await self._task

    async def _loop(self) -> None:
        while not self._stopping.is_set():
            job = self.store.claim_next()
            if job is None:
                await asyncio.sleep(1.0)
                continue
            await self._execute(job)

    async def _execute(self, job: Job) -> None:
        # 队列路径已由 claim_next 置好状态；CLI 直跑时在这里补上
        if job.started_at is None:
            job.started_at = time.time()
            job.state = JobState.RUNNING
        try:
            spec = registry.get(job.capability, job.variant)
            # 只接受注册表中已声明的参数，防止前端塞入任意字段改工作流
            params = resolve_params(spec, job.params)
            # 负 seed 表示随机。必须在写回任务记录前物化，保证后续复现用的是实际注入工作流的值。
            # 只回写 seed，不替换整个 job.params：后面还要把素材 ID 转成绝对路径。
            if params.get("seed", 0) < 0:
                params["seed"] = random.randint(0, 2**53)
                job.params["seed"] = params["seed"]
            # image / audio / video / mask 参数存的是素材或产物引用（ast_/art_），
            # 这里解析成绝对路径再交给适配器；适配器不碰数据库/资产目录，只认文件路径。
            # multiple: true 时是数组
            for name, desc in spec.inputs.items():
                kind = desc.get("type")
                if kind in {"image", "audio", "video", "mask"} and name in params:
                    if isinstance(params[name], list):
                        paths: list[str] = []
                        for ref in params[name]:
                            p = ref_path(self.store, ref, kind)
                            if p is None:
                                raise ValueError(f"参数 {name} 的素材不存在: {ref}")
                            paths.append(str(p))
                        params[name] = paths
                    else:
                        p = ref_path(self.store, params[name], kind)
                        if p is None:
                            raise ValueError(f"参数 {name} 的素材不存在: {params[name]}")
                        params[name] = str(p)
            adapter = get_adapter(spec.engine)

            # 引擎按需启动：comfy 引擎可能已被闲置回收，提交前确保它在跑。
            # phase 只用来告诉前端「为什么还没开始出图」，不参与状态机。
            if spec.engine == "comfy" and settings.comfy_autostart and not await supervisor.is_alive():
                job.phase = "starting-engine"
                self.store.save(job)
            await supervisor.ensure_for(spec.engine)
            job.phase = None

            job.engine_ref = await adapter.submit(spec, params, job.id)
            self.store.save(job)

            status = await self._wait(adapter, job)
            if status.state == EngineState.FAILED:
                raise AdapterError(status.error or "引擎执行失败")
            # 引擎自己报取消（例如 CLI 适配器的进程被 kill）也要停，不能往下收产物
            if status.state == EngineState.CANCELLED:
                raise AdapterError(status.error or "任务已取消")

            job.artifacts = await adapter.collect(job.engine_ref or "", job.id, params)
            job.state = JobState.SUCCEEDED
        except Exception as e:  # noqa: BLE001 - 任何失败都要落库，不能吞掉
            # 用户主动取消的任务不能被覆盖成 failed
            fresh = self.store.get(job.id)
            cancelled = fresh is not None and fresh.state == JobState.CANCELLED
            job.state = JobState.CANCELLED if cancelled else JobState.FAILED
            job.error = f"{type(e).__name__}: {e}"
        finally:
            # 引擎启动阶段结束（成功或失败）都要清掉，避免失败任务永远显示「正在启动引擎」
            job.phase = None
            # 闲置计时从「任务真正结束」算起，不是从提交算起：长任务不该一结束就被判定闲置
            supervisor.touch()
            job.finished_at = time.time()
            job.progress = 1.0 if job.state == JobState.SUCCEEDED else job.progress
            self.store.save(job)

    async def _wait(self, adapter: Adapter, job: Job) -> EngineStatus:
        """轮询引擎状态，同时响应取消请求、把实时进度写进库。"""
        while True:
            status = await adapter.status(job.engine_ref or "")
            if status.state in {EngineState.SUCCEEDED, EngineState.FAILED, EngineState.CANCELLED}:
                return status
            # 进度变化 ≥0.01 才落库，避免每 2 秒刷一次 SQLite
            p = min(0.99, max(0.0, status.progress))
            if abs(p - job.progress) >= 0.01:
                job.progress = p
                self.store.save(job)
            fresh = self.store.get(job.id)
            if fresh and fresh.state == JobState.CANCELLED:
                await adapter.cancel(job.engine_ref or "")
                raise AdapterError("任务已取消")
            await asyncio.sleep(2.0)
