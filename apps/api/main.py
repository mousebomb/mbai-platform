"""HTTP 入口：前端和 Agent 都只调这一套接口。"""

from __future__ import annotations

import asyncio
import logging
import shutil
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, File, HTTPException, Request, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, PlainTextResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from platform_core.adapters import get_adapter
from platform_core.assets import (
    ASSET_EXTS,
    IMAGE_EXTS,
    MAX_ASSET_BYTES,
    MAX_VIDEO_BYTES,
    MEDIA_TYPES,
    VIDEO_EXTS,
    asset_path,
    detect_audio,
    detect_format,
    detect_video,
    ext_matches,
    image_size,
)
from platform_core.contracts import TERMINAL_STATES, Job, JobRequest, JobState
from platform_core.engine_supervisor import supervisor
from platform_core.openai_compat import install as install_openai_compat
from platform_core.registry import registry
from platform_core.refs import ref_path
from platform_core.service import store, worker
from platform_core.settings import settings
from platform_core.pool import resolve_options
from platform_core.guide import render_llms_txt
from platform_core.voices import find as find_voice
from platform_core.workflow import resolve_params

# 素材/产物下载用的 MIME：Windows 的 mimetypes 不认识 webp，也猜不准 wav/mp4
_ASSET_MEDIA = MEDIA_TYPES


@asynccontextmanager
async def lifespan(app: FastAPI):
    # 上次进程被杀时留下的 running 任务放回队列
    store.requeue_running()
    worker.start()
    idle_task = asyncio.create_task(_engine_idle_loop(), name="engine-idle")
    try:
        yield
    finally:
        idle_task.cancel()
        await worker.stop()


async def _engine_idle_loop() -> None:
    """看门循环：队列空着且闲置够久时还显存、再久关进程。

    60 秒一轮：阈值是分钟级的，查得再勤也没意义，反而多打几次引擎接口。
    异常必须吞掉——看门人自己挂了，等于引擎再也不回收。
    """
    while True:
        await asyncio.sleep(60)
        try:
            busy = store.count(JobState.QUEUED) + store.count(JobState.RUNNING) > 0
            await supervisor.idle_tick(busy)
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001 - 后台循环不能因为一次探测失败就退出
            logging.getLogger("platform.engine_idle").warning("看门循环异常: %s", e)


app = FastAPI(title="mbai-platform", version="0.1.0", lifespan=lifespan)

# 局域网前端直连，先放开；后续收敛到固定来源
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# OpenAI 兼容层：/v1/models、/v1/audio/speech、/v1/images/generations。
# 独立模块，只包现有队列与注册表，不新增执行路径
install_openai_compat(app)


@app.get("/v1/health")
async def health() -> dict:
    # 引擎按注册表声明的 kind 走适配器探活；前端顶栏展示的主引擎优先 comfy
    #（有 GPU 信息），CLI 引擎没有常驻服务，逐个探活结果放进 engines
    kinds = {spec.engine for spec in registry.list_variants()} or {"comfy"}
    engines = {k: await get_adapter(k).health() for k in kinds}
    engine = engines.get("comfy") or next(iter(engines.values()))

    missing = []
    for model in registry.models.values():
        # 角色集合 = 模型声明 + profile 覆盖；空集合表示权重随工具包分发，不检查
        roles = set(model.files) | set(registry.profiles.get(model.id, {}))
        if not roles:
            continue
        for role in roles:
            path = registry.resolve_file(model.id, role)
            if path is None or not path.exists():
                missing.append(f"{model.id}/{role}")
                break

    return {
        "engine": engine,
        "engines": engines,
        # 引擎是否会被平台按需拉起：前端据此把「引擎离线」显示成「待机」还是真故障
        "comfy_autostart": settings.comfy_autostart,
        "registry_errors": registry.errors,
        "missing_models": missing,
        "variants": len(registry.variants),
    }


@app.post("/v1/assets")
async def upload_asset(request: Request, file: UploadFile = File(...)) -> dict:
    """上传素材：图片（png/jpg/webp）/音频（wav/mp3/flac/ogg/m4a）/视频（mp4/webm/mov），
    落盘 data/uploads/<id>.<ext>。图片和音频 ≤ 20 MB，视频 ≤ 256 MB。"""
    original = Path(file.filename or "").name
    ext = Path(original).suffix.lower()
    if ext not in ASSET_EXTS:
        raise HTTPException(
            status_code=400,
            detail=f"不支持的素材类型 {ext or '(无扩展名)'}，只允许 "
            "png/jpg/jpeg/webp/wav/mp3/flac/ogg/m4a/mp4/webm/mov",
        )
    limit = MAX_VIDEO_BYTES if ext in VIDEO_EXTS else MAX_ASSET_BYTES

    # 先看 Content-Length 挡掉明显超限的请求，避免大文件先整个落进临时文件
    cl = request.headers.get("content-length")
    if cl and cl.isdigit() and int(cl) > limit + 1024 * 1024:
        raise HTTPException(status_code=413, detail=f"文件超过 {limit // (1024 * 1024)} MB 上限")

    data = await file.read(limit + 1)
    if not data:
        raise HTTPException(status_code=400, detail="文件为空")
    if len(data) > limit:
        raise HTTPException(status_code=413, detail=f"文件超过 {limit // (1024 * 1024)} MB 上限")

    # 文件头必须和扩展名对上，防止文本/伪造文件混进来
    is_image = ext in IMAGE_EXTS
    is_video = ext in VIDEO_EXTS
    if is_image:
        fmt = detect_format(data)
    elif is_video:
        fmt = detect_video(data)
    else:
        fmt = detect_audio(data)
    if fmt is None or not ext_matches(ext, fmt):
        expected = "PNG/JPEG/WebP 图片" if is_image else ("MP4/WebM/MOV 视频" if is_video else "WAV/MP3/FLAC/OGG/M4A 音频")
        raise HTTPException(status_code=400, detail=f"文件内容不是有效的 {expected}")

    # 宽高只对图片有意义；音频和视频没有
    size = image_size(data) if is_image else None
    asset_id = "ast_" + uuid.uuid4().hex[:12]
    (settings.uploads_dir / f"{asset_id}{ext}").write_bytes(data)
    return {
        "id": asset_id,
        "filename": original,
        "kind": "image" if is_image else ("video" if is_video else "audio"),
        "bytes": len(data),
        "width": size[0] if size else None,
        "height": size[1] if size else None,
        "url": f"/v1/assets/{asset_id}",
    }


@app.get("/v1/assets/{asset_id}")
async def get_asset(asset_id: str) -> FileResponse:
    path = asset_path(asset_id)
    if path is None:
        raise HTTPException(status_code=404, detail="素材不存在")
    return FileResponse(path, media_type=_ASSET_MEDIA[path.suffix.lower()])


@app.get("/v1/voices/{name}/audio")
async def voice_audio(name: str) -> FileResponse:
    """音色参考音频试听：路径永远来自音色清单，不接受调用方传任何路径。"""
    voice = find_voice(name)
    if voice is None:
        raise HTTPException(status_code=404, detail=f"音色不存在: {name}")
    return FileResponse(voice.wav, media_type="audio/wav")


@app.get("/v1/capabilities")
async def capabilities() -> list[dict]:
    # 音色这类动态候选项在请求时现读（用户往目录里丢 wav 后刷新即可见）
    out: list[dict] = []
    for v in registry.list_variants():
        info = v.info().model_dump()
        info["inputs"] = resolve_options(info["inputs"])
        out.append(info)
    return out


@app.get("/v1/matrix")
async def matrix() -> list[dict]:
    """能力矩阵：目标全集 18 项 × 成熟度等级（= 变体 maturity 最大值），前端「矩阵」tab 用。"""
    return registry.matrix()


@app.get("/llms.txt", include_in_schema=False)
async def llms_txt() -> PlainTextResponse:
    """能力指南（给 Agent 读）：从注册表现拼，避免静态文档和实际变体脱节。"""
    return PlainTextResponse(render_llms_txt(), media_type="text/plain; charset=utf-8")


@app.post("/v1/jobs", response_model=Job, status_code=202)
async def create_job(req: JobRequest) -> Job:
    # 未知变体以前直接抛 KeyError → 500，调用方（尤其 Agent）拿不到有用的信息
    try:
        spec = registry.get(req.capability, req.variant)
    except KeyError as e:
        raise HTTPException(
            status_code=422, detail=f"没有这个能力变体: {req.capability}/{req.variant}"
        ) from e
    job = Job(
        capability=req.capability,
        variant=req.variant,
        model_id=spec.model_id,
        params=req.params,
    )
    # 参数错误在入队前就暴露，而不是等执行到一半才失败
    try:
        resolved = resolve_params(spec, req.params)
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e)) from e
    # 素材/产物引用在入队前校验存在，避免任务排到一半才发现缺图、缺蒙版或产物已删
    for name, desc in spec.inputs.items():
        kind = desc.get("type")
        if kind in {"image", "audio", "video", "mask"} and name in resolved:
            # multiple: true 时是数组，逐个校验
            refs = resolved[name] if isinstance(resolved[name], list) else [resolved[name]]
            for ref in refs:
                if ref_path(store, ref, kind) is None:
                    raise HTTPException(
                        status_code=422, detail=f"参数 {name} 引用的素材不存在: {ref}"
                    )

    return store.add(job)


@app.get("/v1/jobs", response_model=list[Job])
async def list_jobs(limit: int = 50, offset: int = 0, state: JobState | None = None) -> list[Job]:
    return store.list(limit=limit, state=state, offset=offset)


# 必须声明在 /v1/jobs/{job_id} 之前，否则 "count" 会被当成任务 id
@app.get("/v1/jobs/count")
async def count_jobs(state: JobState | None = None) -> dict:
    """按状态统计任务数，作品墙分页取总条数用。"""
    return {"count": store.count(state=state)}


@app.get("/v1/jobs/{job_id}", response_model=Job)
async def get_job(job_id: str) -> Job:
    job = store.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="任务不存在")
    return job


@app.get("/v1/jobs/{job_id}/events")
async def job_events(job_id: str, request: Request) -> StreamingResponse:
    """SSE 任务事件流：state / progress 变化时推一帧，15 秒一次心跳，终态推完即断。

    任务不存在在流开始前就 404；客户端断开由 is_disconnected() 感知，
    不会留下僵尸协程。
    """
    if store.get(job_id) is None:
        raise HTTPException(status_code=404, detail="任务不存在")

    async def stream():
        # 首帧一定是快照；(state, 4 位小数进度) 相同就不推
        last_key: tuple[str, float] | None = None
        last_ping = time.monotonic()
        while True:
            job = store.get(job_id)
            if job is None:
                return
            key = (job.state.value, round(job.progress, 4))
            if key != last_key:
                last_key = key
                yield f"data: {job.model_dump_json()}\n\n"
                if job.state in TERMINAL_STATES:
                    return
            if time.monotonic() - last_ping >= 15:
                last_ping = time.monotonic()
                yield ": ping\n\n"
            if await request.is_disconnected():
                return
            await asyncio.sleep(0.5)

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.post("/v1/jobs/{job_id}/cancel", response_model=Job)
async def cancel_job(job_id: str) -> Job:
    job = store.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="任务不存在")
    if job.state in {JobState.SUCCEEDED, JobState.FAILED, JobState.CANCELLED}:
        return job

    job.state = JobState.CANCELLED
    store.save(job)

    # 已提交到引擎的，顺手中断；引擎 kind 从注册表拿
    if job.engine_ref:
        try:
            spec = registry.get(job.capability, job.variant)
            await get_adapter(spec.engine).cancel(job.engine_ref)
        except Exception:  # noqa: BLE001 - 取消失败不影响本地状态
            pass
    return job


@app.delete("/v1/jobs/{job_id}", status_code=204)
async def delete_job(job_id: str) -> Response:
    """删除任务及其产物文件。

    只允许删终态任务：排队/执行中的先取消。否则删除后执行器仍会回写该任务，
    变成「删了又冒出来」的幽灵记录。
    """
    job = store.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="任务不存在")
    if job.state not in TERMINAL_STATES:
        raise HTTPException(status_code=409, detail="任务还在排队或执行中，请先取消")

    store.delete(job_id)
    # 产物目录即使不存在也不报错：失败任务可能压根没产出
    shutil.rmtree(settings.artifacts_dir / job_id, ignore_errors=True)
    return Response(status_code=204)


@app.get("/v1/jobs/{job_id}/file/{filename}")
async def get_file(job_id: str, filename: str) -> FileResponse:
    # 只允许读该任务目录下的直接子文件，挡掉路径穿越
    if Path(filename).name != filename:
        raise HTTPException(status_code=400, detail="非法文件名")
    path = settings.artifacts_dir / job_id / filename
    if not path.exists():
        raise HTTPException(status_code=404, detail="文件不存在")
    # 显式给 MIME：浏览器靠它决定是 <audio>/<video> 内联播放还是下载
    return FileResponse(path, media_type=_ASSET_MEDIA.get(path.suffix.lower()))


# 前端构建产物由同一个进程托管：局域网只需 8010 一个地址
WEB_DIST = settings.root / "apps" / "web" / "dist"

if WEB_DIST.exists():
    app.mount("/", StaticFiles(directory=WEB_DIST, html=True), name="web")
else:

    @app.get("/")
    async def index_missing() -> dict:
        return {"detail": "前端未构建：npm --prefix apps/web run build"}
