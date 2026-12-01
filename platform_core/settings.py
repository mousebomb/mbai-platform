"""配置：路径与引擎地址全部走环境变量，默认值只保证「能 clone、能起服务」。

跨机器约定：
- 所有可变的路径都写在仓库根目录的 `.env` 里（已被 git 忽略），模板见 `.env.example`
- `data_dir` 默认跟着仓库走（root/data），clone 到任何位置都成立
- `models_dir` 默认 `~/ai-models`，是本机的模型热池，**必须按实际情况改**
- 环境变量前缀 `PLATFORM_`；列表型用 JSON，例如
  `PLATFORM_EXTRA_MODEL_DIRS='["F:/AI/ComfyUI/models"]'`
- 外部引擎解释器（CosyVoice / FramePack 等）默认不设：没有配置时，
  对应变体在启动前直接报错，不会静默跑一个空路径
"""

from __future__ import annotations

import sys
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict

# 仓库根目录，从本文件位置推出来，不写死盘符
ROOT = Path(__file__).resolve().parent.parent


class Settings(BaseSettings):
    # env_file 钉在仓库根：从任何工作目录启动都读同一份 .env
    model_config = SettingsConfigDict(
        env_prefix="PLATFORM_",
        env_file=str(ROOT / ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    root: Path = ROOT
    # 热模型池：ComfyUI 的目录约定，权重可就地引用
    models_dir: Path = Path.home() / "ai-models"
    # 产物/SQLite：默认随仓库走，保证 clone 到别的机器不用改
    data_dir: Path = ROOT / "data"
    # 需要额外挂载的现存权重目录（只读引用，不复制）
    extra_model_dirs: list[Path] = []
    # 本地 CLI 工具根目录：scripts/download-tools.ps1 把 realesrgan 之类放这里
    tools_dir: Path = ROOT / "tools"

    comfy_url: str = "http://127.0.0.1:8188"
    # 平台自己的 HTTP 接口：MCP 入口（mbai mcp）当客户端连它
    # 端口要和 cli.py 里 serve 的默认端口一致（8010，避开 vLLM provider 写死的 8000）
    api_url: str = "http://127.0.0.1:8010"
    # GPU 单卡，串行执行；将来多卡/多引擎再调整
    worker_concurrency: int = 1

    # ---- 外部引擎：各自独立的 Python 环境，路径因机器而异，只能写 .env ----
    # 未配置（None）时，用到该引擎的变体会在启动进程前报错并提示配置哪个变量。
    # 本仓库自带的纯标准库脚本（视频超分等）用平台自己的解释器，不用另配环境
    platform_python: str = sys.executable
    # CosyVoice：torch 2.3.1+cu121，跟平台的 cu130 不能混用同一个解释器。
    # 这四项的还原由 scripts\bootstrap-cosyvoice.ps1 负责（建环境 + 下模型 + 写 .env）
    cosyvoice_python: Path | None = None
    cosyvoice_home: Path | None = None
    cosyvoice_model: Path | None = None
    # 音色目录：<名字>.wav + <名字>.txt（参考文本），文件名即音色名
    cosyvoice_voices: Path | None = None
    # 音色登记表：`名字|wav路径|参考文本`；没有这个文件就只扫目录
    cosyvoice_config: Path | None = None
    # ---- CosyVoice 3.0：与 2.0 并存，不覆盖 ----
    # 分工：3.0 只做 TTS（发音更准、支持拼音注音），2.0 保留做声纹插值（blend）。
    cosyvoice3_python: Path | None = None
    cosyvoice3_home: Path | None = None
    cosyvoice3_model: Path | None = None
    # ---- Qwen3-TTS：VoiceDesign 造音色卡 + Base 复用现有音色做零样本 TTS ----
    qwen3_tts_python: Path | None = None
    qwen3_tts_models: Path | None = None
    # FramePack：自带便携 Python（cu126 + torch 2.6），不装进平台环境
    framepack_python: Path | None = None
    framepack_home: Path | None = None
    # HF_HOME：模型缓存在它下面的 hub/ 里
    framepack_hf_home: Path | None = None
    # ---- ASR（SenseVoice）：两个独立 venv，不是 conda ----
    # funasr 在 Windows 全是 pip wheel，没有 CosyVoice 那种 conda-only 依赖。
    # CPU 版价值在「不碰显存」：ComfyUI 模型留在卡上，后续出图省一次重载
    asr_python: Path | None = None
    # 批量版走 CUDA；manifest 里用 free_comfy_vram 先卸载 ComfyUI 模型
    asr_cuda_python: Path | None = None
    # 权重只有一份，两个环境共用
    asr_model: Path | None = None
    # ---- 抠图（rembg）：独立 venv，CPU 推理，不占显存 ----
    # 现有 image.matting/birefnet 走 ComfyUI 核心节点，这条是备选链路
    matting_python: Path | None = None
    # rembg 用 U2NET_HOME 找 onnx 权重，脚本里会读这个值设环境变量
    matting_model_dir: Path | None = None
    # ---- 拆层（See-through）：独立仓库 + 独立 venv（torch 2.8 cu128）----
    # 官方脚本里 device='cuda' 写死，只能 CUDA；12 GB 必须 --group_offload
    seethrough_python: Path | None = None
    seethrough_home: Path | None = None
    # 权重（约 9.5 GB）由上游 from_pretrained 下到 HF 缓存，不进模型热池
    seethrough_hf_home: Path | None = None

    # ---- OpenAI 兼容层（/v1/audio/speech、/v1/images/generations） ----
    # 请求不传 model 时用这两个变体；名字不在注册表里则退回该能力下名字序第一个
    openai_tts_variant: str = "cosyvoice3-segmented"
    openai_image_variant: str = "z-image-turbo"
    # OpenAI 客户端发的是 alloy / onyx 这类名字，本机音色是自定义中文名。
    # 命中平台音色清单就直接用，没命中一律落到这个音色（不报错，保证客户端可用）；
    # 留空则优先用名为 default 的音色，没有就取名字序第一个
    openai_default_voice: str | None = None
    # OpenAI 的 instructions 是可选的，而 instruct 型变体把它声明成必填
    openai_default_instruct: str = "用自然、平稳的语气朗读。"
    # 同步等待上限（秒）：对齐 OpenAI SDK 默认超时 600s。超时返回 504，任务仍在队列里跑
    openai_wait_sec: float = 600.0
    # OpenAI 默认要 mp3，而 TTS 产物是 wav。留空从 PATH 找 ffmpeg；找不到时非 wav 返回 501
    ffmpeg: str | None = None

    # ---- 引擎生命周期（engine_supervisor）----
    # 默认关闭：行为与改动前一致，引擎由 scripts\start-engine.ps1 常驻。
    # 打开后：comfy 任务入队时自动拉起引擎，闲置先还显存、再久关进程。
    comfy_autostart: bool = False
    # 平台拉起的引擎目录；解释器默认用 <comfy_home>/.venv/Scripts/python.exe
    comfy_home: Path = ROOT / "engines" / "comfy"
    # 显式指定引擎解释器（默认从 comfy_home 推，换机器一般不用管）
    comfy_python: Path | None = None
    # 闲置多久卸载模型还显存（秒，0 = 不还）。进程保留，下次约 10~15 秒重载
    comfy_idle_unload_sec: int = 300
    # 闲置多久关掉引擎进程（秒，0 = 不关）。下次冷启动约 30 秒
    comfy_idle_stop_sec: int = 1800
    # 冷启动等待上限（秒）；超时让任务明确失败，不无限挂着
    comfy_start_timeout_sec: int = 180

    @property
    def comfy_python_path(self) -> Path:
        """引擎解释器：显式配置优先，否则用引擎目录下的 venv。"""
        if self.comfy_python:
            return self.comfy_python
        # 仓库只跑 Windows；保留 posix 分支只是为了在别的机器上不炸出奇怪路径
        venv = ".venv" / Path("Scripts" if sys.platform == "win32" else "bin")
        return self.comfy_home / venv / ("python.exe" if sys.platform == "win32" else "python")

    @property
    def artifacts_dir(self) -> Path:
        return self.data_dir / "artifacts"

    @property
    def uploads_dir(self) -> Path:
        return self.data_dir / "uploads"

    @property
    def logs_dir(self) -> Path:
        return self.data_dir / "logs"

    @property
    def db_path(self) -> Path:
        return self.data_dir / "platform.db"

    def ensure_dirs(self) -> None:
        self.artifacts_dir.mkdir(parents=True, exist_ok=True)
        self.uploads_dir.mkdir(parents=True, exist_ok=True)
        self.logs_dir.mkdir(parents=True, exist_ok=True)


settings = Settings()
