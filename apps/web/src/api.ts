import axios from "axios";

export type JobState = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface Artifact {
  id: string;
  job_id: string;
  /** image/video/audio/text 内联预览；file 是二进制交付物（PSD/zip），只给下载 */
  kind: "image" | "video" | "audio" | "text" | "file";
  path: string;
  width: number | null;
  height: number | null;
  // 音视频时长（秒）；图片为 null
  duration: number | null;
  created_at: number;
}

export interface Job {
  id: string;
  capability: string;
  variant: string;
  model_id: string;
  params: Record<string, unknown>;
  state: JobState;
  progress: number;
  /** 执行阶段提示（如 starting-engine）：running 期间可能为 null */
  phase: string | null;
  engine_ref: string | null;
  error: string | null;
  artifacts: Artifact[];
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export interface InputSpec {
  type:
    | "string"
    | "int"
    | "float"
    | "prompt"
    | "text"
    | "image"
    | "audio"
    | "video"
    | "voice"
    | "mask"
    | "checkpoint"
    | "lora";
  required?: boolean;
  default?: string | number;
  min?: number;
  max?: number;
  multiple_of?: number;
  /** 固定候选值（后端按 options_from 展开，比如音色清单） */
  options?: string[];
}

export interface Asset {
  id: string;
  filename: string;
  kind?: "image" | "audio";
  bytes: number;
  width: number | null;
  height: number | null;
  url: string;
}

export interface VariantInfo {
  capability: string;
  variant: string;
  version: string;
  model_id: string;
  title: string;
  description: string;
  /** 引擎适配器 kind：comfy 需要 ComfyUI 在线，cli 起本地进程即可 */
  engine: string;
  inputs: Record<string, InputSpec>;
}

export interface Health {
  engine: { url: string; ok: boolean; error?: string; devices?: { name: string; vram_total: number }[] };
  /** 引擎是否由平台按需拉起（PLATFORM_COMFY_AUTOSTART） */
  comfy_autostart: boolean;
  registry_errors: string[];
  missing_models: string[];
  variants: number;
}

/** 成熟度等级：L0 清单 / L1 能跑 / L2 调优 / L3 验证 */
export type Maturity = "L0" | "L1" | "L2" | "L3";

export interface MatrixVariant {
  variant: string;
  maturity: Maturity;
  engine: string;
  model_id: string;
}

export interface CapabilityMatrixRow {
  capability: string;
  title: string;
  level: Maturity;
  stage: string;
  note: string;
  variants: MatrixVariant[];
}

const http = axios.create({ baseURL: "/v1", timeout: 20000 });

export const api = {
  health: () => http.get<Health>("/health").then((r) => r.data),
  capabilities: () => http.get<VariantInfo[]>("/capabilities").then((r) => r.data),
  matrix: () => http.get<CapabilityMatrixRow[]>("/matrix").then((r) => r.data),
  // offset 用于作品墙翻历史：按创建时间倒序，先跳过 offset 条再取 limit 条
  jobs: (limit = 50, offset = 0, state?: JobState) =>
    http.get<Job[]>("/jobs", { params: { limit, offset, state } }).then((r) => r.data),
  // 某状态下的任务总数，前端算总页数
  jobCount: (state?: JobState) =>
    http.get<{ count: number }>("/jobs/count", { params: { state } }).then((r) => r.data.count),
  createJob: (body: { capability: string; variant: string; params: Record<string, unknown> }) =>
    http.post<Job>("/jobs", body).then((r) => r.data),
  cancelJob: (id: string) => http.post<Job>(`/jobs/${id}/cancel`).then((r) => r.data),
  deleteJob: (id: string) => http.delete(`/jobs/${id}`).then(() => undefined),
  // 上传输入图：axios 对 FormData 自动带 multipart 边界
  uploadAsset: (file: File) => {
    const fd = new FormData();
    fd.append("file", file);
    return http.post<Asset>("/assets", fd).then((r) => r.data);
  },
};

/** 产物在磁盘上的完整路径 → HTTP 文件名（后端只暴露任务目录下的直接子文件） */
export function artifactUrl(a: Artifact): string {
  const name = a.path.split(/[\\/]/).pop() ?? "";
  return `/v1/jobs/${a.job_id}/file/${encodeURIComponent(name)}`;
}
