import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MaskEditor } from "./MaskEditor";
import {
  api,
  artifactUrl,
  type Artifact,
  type Asset,
  type CapabilityMatrixRow,
  type Health,
  type InputSpec,
  type Job,
  type JobState,
  type Maturity,
  type VariantInfo,
} from "./api";

const STATE_LABEL: Record<JobState, string> = {
  queued: "排队中",
  running: "生成中",
  succeeded: "完成",
  failed: "失败",
  cancelled: "已取消",
};

const TERMINAL: JobState[] = ["succeeded", "failed", "cancelled"];

const LEVELS: Maturity[] = ["L0", "L1", "L2", "L3"];

// 作品墙每页条数档位（按任务分页，一个任务的多个产物会一起出现在同一页）。
// 默认 24：12 太碎，翻几十页找不到东西；100 一次拉的任务里带产物，够用且不会明显卡。
const GALLERY_PAGE_SIZES = [12, 24, 48, 100];
const DEFAULT_GALLERY_PAGE_SIZE = 24;

// 能力下拉分组：顺序按常用程度排，未登记的新能力仍按原始 ID 显示，不会消失
const CAPABILITY_LABELS: Record<string, string> = {
  "image.txt2img": "文生图",
  "image.img2img": "参考图生图",
  "image.edit": "图像编辑",
  "image.inpaint": "蒙版重绘",
  "image.matting": "抠图",
  "image.layer_split": "图层分离",
  "image.controlnet": "结构控制",
  "image.upscale": "图片超分",
  "image.faceswap": "图片换脸",
  "image.face_restore": "人脸修复",
  "audio.tts": "语音合成",
  "audio.asr": "语音转写",
  "audio.voice_clone": "声音克隆",
  "audio.voice_design": "音色设计",
  "video.txt2video": "文生视频",
  "video.img2video": "图生视频",
  "video.upscale": "视频超分",
  "video.motion_transfer": "动作迁移",
  "video.faceswap": "视频换脸",
  "video.frame_extend": "视频延展",
  "video.first_last_frame": "首尾帧",
};
const CAPABILITY_ORDER = Object.keys(CAPABILITY_LABELS);
const CAPABILITY_GROUP_LABELS: Record<string, string> = {
  image: "图像",
  audio: "音频",
  video: "视频",
};

function groupVariants(variants: VariantInfo[]) {
  const byCapability = new Map<string, VariantInfo[]>();
  for (const variant of variants) {
    const items = byCapability.get(variant.capability) ?? [];
    items.push(variant);
    byCapability.set(variant.capability, items);
  }

  const rank = (capability: string) => {
    const index = CAPABILITY_ORDER.indexOf(capability);
    return index < 0 ? CAPABILITY_ORDER.length : index;
  };

  return [...byCapability.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([capability, items]) => {
      const group = capability.split(".")[0];
      const groupLabel = CAPABILITY_GROUP_LABELS[group] ?? group;
      const capabilityLabel = CAPABILITY_LABELS[capability] ?? capability;
      return { capability, label: `${groupLabel} · ${capabilityLabel}`, variants: items };
    });
}

// 顶部按钮复制给本地 Agent 的入口提示词：只依赖 HTTP，不要求启动 MCP
const AGENT_PROMPT = `你是 mbai-platform 的本地执行 Agent。请先完整读取能力指南：
http://192.168.50.8:8010/llms.txt

然后直接调用该平台的 REST API 完成我的需求，不要启动或依赖 MCP 服务。
1. 读取 http://192.168.50.8:8010/v1/capabilities，结合指南自主选择能力、变体和参数。
2. 需要图片、音频或视频素材时，按指南调用 POST /v1/assets 上传，并使用返回的 asset_id。
3. 调用 POST /v1/jobs 提交任务，再用 GET /v1/jobs/{id} 轮询，直到 succeeded / failed / cancelled。
4. 成功后读取任务 artifacts，把可访问的产物链接或文件路径返回给我；失败时根据错误信息决定重试或明确报告。
不要猜测不存在的参数，不要修改服务端代码。`;

function duration(job: Job): string {
  const end = job.finished_at ?? (job.state === "running" ? Date.now() / 1000 : null);
  if (!job.started_at || !end) return "-";
  return `${(end - job.started_at).toFixed(1)}s`;
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** 提示词来源：图片任务用 prompt，TTS 用 text，造卡用 description；对象类参数按 JSON 文本处理 */
function jobPrompt(job: Job): string {
  const src = job.params.prompt ?? job.params.text ?? job.params.description;
  if (typeof src === "string") return src;
  return src ? JSON.stringify(src) : "";
}

export default function App() {
  const [health, setHealth] = useState<Health | null>(null);
  const [variants, setVariants] = useState<VariantInfo[]>([]);
  const [selected, setSelected] = useState<string>("");
  const [form, setForm] = useState<Record<string, string>>({});
  // image 字段的已上传素材与上传中标记（按参数名存）
  const [assets, setAssets] = useState<Record<string, Asset>>({});
  const [uploading, setUploading] = useState<Record<string, boolean>>({});
  const [jobs, setJobs] = useState<Job[]>([]);
  const [matrix, setMatrix] = useState<CapabilityMatrixRow[]>([]);
  // 作品墙单独分页取数：队列只拉最近 60 条，历史作品翻到更早的要看这里的页码
  const [galleryJobs, setGalleryJobs] = useState<Job[]>([]);
  const [galleryTotal, setGalleryTotal] = useState(0);
  const [galleryPage, setGalleryPage] = useState(1);
  const [gallerySize, setGallerySize] = useState(DEFAULT_GALLERY_PAGE_SIZE);
  const [galleryLoading, setGalleryLoading] = useState(false);
  const [tab, setTab] = useState<"jobs" | "gallery" | "matrix">("jobs");
  const [notice, setNotice] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  // 「送去超分」等跨面板预填：切变体后由下面的 effect 合并进表单
  const prefillRef = useRef<Record<string, string> | null>(null);
  // 音色试听全局只保留一条：快速切换时先停掉上一条，避免多段音频重叠
  const voicePreviewRef = useRef<HTMLAudioElement | null>(null);
  const stopVoicePreview = useCallback(() => {
    voicePreviewRef.current?.pause();
    voicePreviewRef.current = null;
  }, []);
  const previewVoice = useCallback((name: string) => {
    stopVoicePreview();
    if (!name) return;
    const audio = new Audio(`/v1/voices/${encodeURIComponent(name)}/audio`);
    voicePreviewRef.current = audio;
    audio.onended = () => {
      if (voicePreviewRef.current === audio) voicePreviewRef.current = null;
    };
    audio.play().catch(() => {
      // 浏览器拦了就算了，不影响选择；下一次切换仍会先 pause
    });
  }, [stopVoicePreview]);

  // 组件卸载时停掉试听，避免离开页面后声音继续响
  useEffect(() => stopVoicePreview, [stopVoicePreview]);

  const variant = useMemo(
    () => variants.find((v) => `${v.capability}/${v.variant}` === selected),
    [variants, selected]
  );
  const variantGroups = useMemo(() => groupVariants(variants), [variants]);

  // 变体切换时用 manifest 里的默认值重置表单；跨面板预填（送去超分）优先
  useEffect(() => {
    stopVoicePreview();
    if (!variant) return;
    const next: Record<string, string> = {};
    for (const [name, spec] of Object.entries(variant.inputs)) {
      next[name] = spec.default === undefined ? "" : String(spec.default);
    }
    if (prefillRef.current) {
      Object.assign(next, prefillRef.current);
      prefillRef.current = null;
    }
    setForm(next);
    setAssets({});
    setUploading({});
  }, [variant, stopVoicePreview]);

  const loadHealth = useCallback(async () => {
    try {
      const h = await api.health();
      setHealth(h);
      setOffline(false);
      return h;
    } catch {
      setOffline(true);
      return null;
    }
  }, []);

  // 能力矩阵：进「矩阵」tab 时刷新，其余时间不动
  const loadMatrix = useCallback(async () => {
    try {
      setMatrix(await api.matrix());
    } catch (e) {
      setNotice(String(e));
    }
  }, []);

  useEffect(() => {
    (async () => {
      const h = await loadHealth();
      if (!h) return;
      try {
        const caps = await api.capabilities();
        setVariants(caps);
        if (caps.length) setSelected(`${caps[0].capability}/${caps[0].variant}`);
      } catch (e) {
        setNotice(String(e));
      }
    })();
  }, [loadHealth]);

  // 队列轮询：2 秒一次，页面关掉任务照跑
  const refreshJobs = useCallback(async () => {
    try {
      setJobs(await api.jobs(60));
      setOffline(false);
    } catch {
      setOffline(true);
    }
  }, []);

  useEffect(() => {
    refreshJobs();
    const timer = setInterval(refreshJobs, 2000);
    const healthTimer = setInterval(loadHealth, 15000);
    return () => {
      clearInterval(timer);
      clearInterval(healthTimer);
    };
  }, [refreshJobs, loadHealth]);

  // 最新一个 running 任务（列表按创建时间倒序，find 取到的就是最新）
  const runningJob = useMemo(() => jobs.find((j) => j.state === "running") ?? null, [jobs]);
  // 对它开 SSE 实时刷进度；出错（含服务端正常断流）静默关闭、退回轮询
  useEffect(() => {
    if (!runningJob) return;
    const es = new EventSource(`/v1/jobs/${runningJob.id}/events`);
    es.onmessage = (ev) => {
      try {
        const next = JSON.parse(ev.data) as Job;
        setJobs((prev) => prev.map((j) => (j.id === next.id ? next : j)));
      } catch {
        // 坏帧忽略，2 秒轮询会兜底
      }
    };
    es.onerror = () => es.close();
    return () => es.close();
  }, [runningJob?.id]);

  function setField(name: string, value: string) {
    setForm((prev) => ({ ...prev, [name]: value }));
  }

  /** image 字段选中文件后立即上传，表单里存的是 asset_id */
  async function uploadFile(name: string, file: File) {
    setUploading((prev) => ({ ...prev, [name]: true }));
    setNotice(null);
    try {
      const asset = await api.uploadAsset(file);
      setAssets((prev) => ({ ...prev, [name]: asset }));
      setField(name, asset.id);
    } catch (e: unknown) {
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail;
      setNotice(detail ?? String(e));
    } finally {
      setUploading((prev) => ({ ...prev, [name]: false }));
    }
  }

  async function submit() {
    if (!variant) return;
    setNotice(null);

    const params: Record<string, unknown> = {};
    for (const [name, spec] of Object.entries(variant.inputs)) {
      const raw = (form[name] ?? "").trim();
      if (!raw) {
        if (spec.required) {
          setNotice(`请填写 ${name}`);
          return;
        }
        continue;
      }
      try {
        params[name] = coerce(name, spec, raw);
      } catch (e) {
        setNotice(e instanceof Error ? e.message : String(e));
        return;
      }
    }

    try {
      await api.createJob({ capability: variant.capability, variant: variant.variant, params });
      setTab("jobs");
      await refreshJobs();
    } catch (e: unknown) {
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail;
      setNotice(detail ?? String(e));
    }
  }

  async function cancel(id: string) {
    try {
      await api.cancelJob(id);
      await refreshJobs();
    } catch (e) {
      setNotice(String(e));
    }
  }

  /**
   * 把作品直接填进超分表单：值是产物 id（art_），后端解析成服务器上的路径，
   * 不下载也不重传。表单在另一侧面板，切换变体后 useEffect 会重置表单，
   * 所以预填值先放 ref，由那个 effect 合并进去。
   */
  function sendToUpscale(artifact: Artifact) {
    const target = "video.upscale/realesrgan-2x";
    const prefill = { video: artifact.id, scale: form.scale || "2" };
    if (selected === target) {
      setForm((prev) => ({ ...prev, ...prefill }));
      // 表单里已经有旧素材预览的话要清掉，否则显示的是上传的那份而不是选中的作品
      setAssets({});
    } else {
      prefillRef.current = prefill;
      setSelected(target);
    }
    setNotice(`已填入超分：${artifact.path.split(/[\\/]/).pop() ?? artifact.id}`);
  }

  /** 删除任务与磁盘产物，不可恢复，所以先确认 */
  async function remove(id: string) {
    if (!window.confirm("删除这个任务和它的产物文件？不可恢复。")) return;
    try {
      await api.deleteJob(id);
      await refreshJobs();
      // 删的可能是 60 条队列之外的历史作品，succeededKey 不会变，得自己刷当前页
      if (tab === "gallery") await loadGallery(galleryPage);
    } catch (e: unknown) {
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail;
      setNotice(detail ?? String(e));
    }
  }

  /** 取一页已完成任务；页码越界（删掉了最后一页的最后一件）时自动退回上一页 */
  const loadGallery = useCallback(
    async (page: number) => {
      setGalleryLoading(true);
      try {
        const offset = (page - 1) * gallerySize;
        // 总数和这一页一起取：删掉历史作品后页码要能跟着收拢
        const [pageJobs, total] = await Promise.all([
          api.jobs(gallerySize, offset, "succeeded"),
          api.jobCount("succeeded"),
        ]);
        if (pageJobs.length === 0 && page > 1) {
          setGalleryPage(page - 1);
          return;
        }
        setGalleryJobs(pageJobs);
        setGalleryTotal(total);
      } catch {
        setOffline(true);
      } finally {
        setGalleryLoading(false);
      }
    },
    [gallerySize]
  );

  // 最近任务里已完成任务的签名：新增 / 完成 / 删除都会变，作品墙据此刷新
  const succeededKey = useMemo(
    () => jobs.filter((j) => j.state === "succeeded").map((j) => j.id).join(","),
    [jobs]
  );

  // 总数在「作品」tab 之外也要显示（tab 上的角标），所以单独取，不跟着翻页走
  useEffect(() => {
    api
      .jobCount("succeeded")
      .then(setGalleryTotal)
      .catch(() => {
        /* 接口不通由轮询统一报，这里不重复提示 */
      });
  }, [succeededKey]);

  useEffect(() => {
    if (tab !== "gallery") return;
    loadGallery(galleryPage);
  }, [tab, galleryPage, succeededKey, loadGallery]);

  const gallery = useMemo(
    () =>
      galleryJobs
        .flatMap((j) => j.artifacts.map((a) => ({ job: j, artifact: a })))
        .sort((a, b) => b.artifact.created_at - a.artifact.created_at),
    [galleryJobs]
  );

  const galleryPages = Math.max(1, Math.ceil(galleryTotal / gallerySize));

  /** 跳到指定页（夹到合法范围）；换每页条数时回到第 1 页，避免落在不存在的页码上 */
  const gotoGalleryPage = useCallback(
    (page: number) => {
      setGalleryPage(Math.min(galleryPages, Math.max(1, Math.trunc(page) || 1)));
    },
    [galleryPages]
  );

  function changeGallerySize(size: number) {
    setGallerySize(size);
    setGalleryPage(1);
  }


  // 顶部一行汇总：L0 x · L1 x · L2 x · L3 x，让「缺什么」一眼可见
  const levelCounts = useMemo(() => {
    const c: Record<Maturity, number> = { L0: 0, L1: 0, L2: 0, L3: 0 };
    for (const row of matrix) c[row.level] += 1;
    return c;
  }, [matrix]);

  // 蒙版画布的源图：优先取名为 image 的输入，没有就取第一个 image 类型的输入
  const sourceImageName = useMemo(() => {
    if (!variant) return "";
    const entries = Object.entries(variant.inputs);
    const named = entries.find(([n, s]) => n === "image" && s.type === "image");
    return named?.[0] ?? entries.find(([, s]) => s.type === "image")?.[0] ?? "";
  }, [variant]);

  const gpu = health?.engine.devices?.[0];
  const engineOk = health?.engine.ok ?? false;
  const autostart = health?.comfy_autostart ?? false;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <img className="logo" src="/icon-64.png" alt="" />
          <div>
            <div className="title">mbai-platform</div>
            <div className="subtitle">统一模型池 · 统一队列</div>
          </div>
        </div>
        <div className="topbar-actions">
          <div className="status">
            <span className={`dot ${offline ? "bad" : engineOk ? "ok" : autostart ? "idle" : "bad"}`} />
            <span>
              {offline
                ? "接口断开"
                : engineOk
                  ? `引擎在线 · ${gpu?.name.replace("cuda:0 ", "") ?? ""}`
                  : autostart
                    ? "引擎待机 · 任务到达时自动启动"
                    : "引擎未启动"}
            </span>
            {gpu && <span className="vram">{(gpu.vram_total / 1e9).toFixed(1)} GB</span>}
            <span className="variants">{health?.variants ?? 0} 个变体</span>
          </div>
          <CopyButton
            text={AGENT_PROMPT}
            label="复制 Agent 提示词"
            className="agent-copy card-copy"
            title="复制提示词给本地 Agent，通过 REST API 自主完成任务"
          />
        </div>
      </header>

      {health?.registry_errors?.length ? (
        <div className="banner bad">注册表错误：{health.registry_errors.join("；")}</div>
      ) : null}
      {health?.missing_models?.length ? (
        <div className="banner bad">缺模型文件：{health.missing_models.join("、")}</div>
      ) : null}

      <main className="layout">
        <section className="panel composer">
          <div className="panel-head">生成</div>

          <label className="field">
            <span>能力变体</span>
            <select value={selected} onChange={(e) => setSelected(e.target.value)}>
              {variantGroups.map((group) => (
                <optgroup key={group.capability} label={group.label}>
                  {group.variants.map((v) => (
                    <option key={`${v.capability}/${v.variant}`} value={`${v.capability}/${v.variant}`}>
                      {v.title || `${v.capability} · ${v.variant}`}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
          {variant?.description && <p className="hint">{variant.description}</p>}

          {variant &&
            Object.entries(variant.inputs).map(([name, spec]) => (
              <Field
                key={name}
                name={name}
                spec={spec}
                value={form[name] ?? ""}
                onChange={setField}
                onVoicePreview={previewVoice}
                asset={assets[name]}
                uploading={!!uploading[name]}
                onFile={uploadFile}
                // 蒙版要画在「同一变体的原图」上：取第一个 image 输入
                maskSource={assets[sourceImageName]}
              />
            ))}

          {notice && <div className="notice">{notice}</div>}

          <button
            className="primary"
            onClick={submit}
            // 引擎在不在线不是用户该操心的事：入队后由后端按需拉起。
            // 只有「没选变体」「接口断了」才禁止提交——这两个是用户侧问题。
            disabled={!variant || offline}
          >
            {!variant ? "选择变体" : "提交到队列"}
          </button>
          <p className="hint small">任务进队列后页面可关，回来看结果即可。</p>
        </section>

        <section className="panel results">
          <div className="tabs">
            <button className={tab === "jobs" ? "tab active" : "tab"} onClick={() => setTab("jobs")}>
              任务 <span className="count">{jobs.length}</span>
            </button>
            <button className={tab === "gallery" ? "tab active" : "tab"} onClick={() => setTab("gallery")}>
              作品 <span className="count">{galleryTotal}</span>
            </button>
            <button
              className={tab === "matrix" ? "tab active" : "tab"}
              onClick={() => {
                setTab("matrix");
                loadMatrix();
              }}
            >
              矩阵 <span className="count">{matrix.length}</span>
            </button>
          </div>

          {tab === "jobs" ? (
            <div className="joblist">
              {jobs.length === 0 && <div className="empty">还没有任务</div>}
              {jobs.map((job) => (
                <JobRow key={job.id} job={job} onCancel={() => cancel(job.id)} onDelete={() => remove(job.id)} />
              ))}
            </div>
          ) : tab === "gallery" ? (
            <div className="gallery-wrap">
              <div className="gallery">
                {gallery.length === 0 && !galleryLoading && <div className="empty">还没有作品</div>}
                {gallery.map(({ job, artifact }) => {
                  const prompt = jobPrompt(job);
                  return (
                    <div key={artifact.id} className="card">
                      {/* 图片点开看大图；音视频直接内联播放，套 <a> 会误触跳转 */}
                      {artifact.kind === "image" ? (
                        <a
                          href={artifactUrl(artifact)}
                          target="_blank"
                          rel="noreferrer"
                          className="card-media"
                        >
                          <ArtifactMedia artifact={artifact} />
                        </a>
                      ) : (
                        <div className="card-media">
                          {artifact.kind === "audio" && (
                            <span className="media-label">
                              {/* TTS 用音色名；造卡没有音色参数，标成「声音卡」而不是「克隆」 */}
                              {String(
                                job.params.voice ??
                                  (job.capability.startsWith("audio.voice_design") ? "声音卡" : "克隆")
                              )}
                            </span>
                          )}
                          <ArtifactMedia artifact={artifact} />
                        </div>
                      )}
                      {/* 提示词最多两行，完整内容在 title 里；右侧按钮一键复制 */}
                      {prompt && (
                        <div className="card-prompt" title={prompt}>
                          {prompt}
                        </div>
                      )}
                      <div className="card-meta">
                        <span>{artifactSpec(artifact)}</span>
                        <span>{job.variant}</span>
                        <CopyButton text={prompt} />
                      </div>
                      {/* 直接引用服务器上的产物做超分：不下载、不重传、不多存一份 */}
                      {artifact.kind === "video" && (
                        <button
                          className="card-actions"
                          title="把这个视频填进超分表单"
                          onClick={() => sendToUpscale(artifact)}
                        >
                          送去超分
                        </button>
                      )}
                      <button
                        className="card-del"
                        title="删除这张作品"
                        onClick={() => remove(job.id)}
                      >
                        ×
                      </button>
                    </div>
                  );
                })}
              </div>
              {/* 分页条：后台式，首页/末页/页码/跳页/每页条数都有；单页时也留着位置，避免切页时高度跳动 */}
              <Pager
                page={galleryPage}
                pages={galleryPages}
                total={galleryTotal}
                pageSize={gallerySize}
                pageSizes={GALLERY_PAGE_SIZES}
                onPage={gotoGalleryPage}
                onPageSize={changeGallerySize}
              />
            </div>
          ) : (
            <div className="matrix">
              <div className="matrix-summary">
                {LEVELS.map((lv) => (
                  <span key={lv} className={`m-badge ${lv}`}>
                    {lv} × {levelCounts[lv]}
                  </span>
                ))}
              </div>
              <div className="matrix-grid">
                {matrix.length === 0 && <div className="empty">还没有矩阵数据</div>}
                {matrix.map((row) => (
                  <div key={row.capability} className="mcard">
                    <div className="mcard-head">
                      <span className="m-title">{row.title}</span>
                      <span className={`m-badge ${row.level}`}>{row.level}</span>
                    </div>
                    <div className="m-sub">
                      {row.stage && <span className="mstage">{row.stage}</span>}
                      <span className="m-cap">{row.capability}</span>
                    </div>
                    {row.note && <p className="m-note">{row.note}</p>}
                    {row.variants.length > 0 && (
                      <div className="m-chips">
                        {row.variants.map((v) => (
                          <span key={v.variant} className="chip">
                            {v.variant} · {v.engine}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}

/** 作品墙分页条：后台式布局（总数 / 页码 / 跳页 / 每页条数），窄面板下自动换行 */
function Pager({
  page,
  pages,
  total,
  pageSize,
  pageSizes,
  onPage,
  onPageSize,
}: {
  page: number;
  pages: number;
  total: number;
  pageSize: number;
  pageSizes: number[];
  onPage: (page: number) => void;
  onPageSize: (size: number) => void;
}) {
  // 跳页输入是临时的：跳完就清空，占位符显示当前页
  const [jump, setJump] = useState("");
  const go = () => {
    const n = Number(jump.trim());
    if (!jump.trim() || !Number.isFinite(n)) return;
    onPage(Math.trunc(n));
    setJump("");
  };

  return (
    <div className="gallery-pager">
      <span className="pager-info">
        共 {total} 次生成 · 第 {page} / {pages} 页
      </span>
      <div className="pager-controls">
        <button className="pager-btn" disabled={page <= 1} onClick={() => onPage(1)}>
          首页
        </button>
        <button className="pager-btn" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          上一页
        </button>
        {pageNumbers(page, pages).map((item, i) =>
          item === "gap" ? (
            <span key={`gap-${i}`} className="pager-gap">
              …
            </span>
          ) : (
            <button
              key={item}
              className={`pager-btn pager-num${item === page ? " active" : ""}`}
              disabled={item === page}
              onClick={() => onPage(item)}
            >
              {item}
            </button>
          )
        )}
        <button className="pager-btn" disabled={page >= pages} onClick={() => onPage(page + 1)}>
          下一页
        </button>
        <button className="pager-btn" disabled={page >= pages} onClick={() => onPage(pages)}>
          末页
        </button>
        <span className="pager-jump">
          跳至
          <input
            type="number"
            min={1}
            max={pages}
            value={jump}
            placeholder={String(page)}
            onChange={(e) => setJump(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") go();
            }}
          />
          页
          <button className="pager-btn" onClick={go}>
            跳转
          </button>
        </span>
      </div>
      <label className="pager-size">
        每页
        <select value={pageSize} onChange={(e) => onPageSize(Number(e.target.value))}>
          {pageSizes.map((n) => (
            <option key={n} value={n}>
              {n} 条
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

/** 页码序列：总页数不多时全展开，多时保留首页、末页和当前页前后各一页，其余折叠成省略号 */
function pageNumbers(page: number, pages: number): (number | "gap")[] {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);

  const wanted = new Set<number>([1, pages]);
  for (let p = page - 1; p <= page + 1; p++) {
    if (p > 1 && p < pages) wanted.add(p);
  }

  const out: (number | "gap")[] = [];
  let prev = 0;
  for (const p of [...wanted].sort((a, b) => a - b)) {
    if (prev && p - prev > 1) out.push("gap");
    out.push(p);
    prev = p;
  }
  return out;
}

function Field({
  name,
  spec,
  value,
  onChange,
  onVoicePreview,
  asset,
  uploading,
  onFile,
  maskSource,
}: {
  name: string;
  spec: InputSpec;
  value: string;
  onChange: (name: string, value: string) => void;
  onVoicePreview?: (name: string) => void;
  asset?: Asset;
  uploading?: boolean;
  onFile?: (name: string, file: File) => void;
  /** mask 字段要用它当画布底图 */
  maskSource?: Asset;
}) {
  // 蒙版：不是上传文件，而是在原图上涂抹后自动导出 PNG
  if (spec.type === "mask") {
    return (
      <div className="field">
        <span>
          {name}
          {spec.required && <em> *</em>}
        </span>
        <MaskEditor source={maskSource} assetId={value} onChange={(id) => onChange(name, id)} />
      </div>
    );
  }

  // 图片 / 音频 / 视频输入：选择文件 → 立即上传 → 预览，表单值存 asset_id
  if (spec.type === "image" || spec.type === "audio" || spec.type === "video") {
    const isAudio = spec.type === "audio";
    const isVideo = spec.type === "video";
    return (
      <label className="field">
        <span>
          {name}
          {spec.required && <em> *</em>}
        </span>
        <input
          type="file"
          accept={
            isAudio
              ? "audio/wav,audio/mpeg,audio/flac,audio/ogg,audio/mp4"
              : isVideo
                ? "video/mp4,video/webm,video/quicktime"
                : "image/png,image/jpeg,image/webp"
          }
          disabled={uploading}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f && onFile) onFile(name, f);
          }}
        />
        {uploading && <p className="hint small">上传中…</p>}
        {value.startsWith("art_") && (
          <p className="hint small">
            已引用服务器上的作品（{value}），不下载也不重传；要换本地文件直接重选
          </p>
        )}
        {asset && !uploading && (
          <div className="asset-preview">
            {isAudio ? (
              <audio controls src={asset.url} />
            ) : isVideo ? (
              <video controls playsInline src={asset.url} />
            ) : (
              <img src={asset.url} alt={asset.filename} />
            )}
            <span className="asset-name">
              {asset.filename}
              {asset.width && asset.height ? ` · ${asset.width}×${asset.height}` : ""}
            </span>
          </div>
        )}
      </label>
    );
  }

  // 长文本：TTS 台词这类，给个大输入框
  if (spec.type === "text") {
    return (
      <label className="field">
        <span>
          {name}
          {spec.required && <em> *</em>}
        </span>
        <textarea
          rows={5}
          value={value}
          placeholder="要合成的文本"
          onChange={(e) => onChange(name, e.target.value)}
        />
      </label>
    );
  }

  if (spec.type === "prompt") {
    return (
      <label className="field">
        <span>
          {name}
          {spec.required && <em> *</em>}
        </span>
        <textarea
          rows={6}
          value={value}
          placeholder={'描述画面；以 { 开头则按 Layout JSON 解析，例如 {"summary":{"caption":"..."},"items":[...]}'}
          onChange={(e) => onChange(name, e.target.value)}
        />
      </label>
    );
  }

  const isNumber = spec.type === "int" || spec.type === "float";

  // 有固定候选值的参数（音色之类）渲染成下拉，避免手打错名字
  if (spec.options && spec.options.length > 0) {
    return (
      <label className="field">
        <span>
          {name}
          {spec.required && <em> *</em>}
        </span>
        <select
          value={value}
          onChange={(e) => {
            onChange(name, e.target.value);
            // 选音色就试听一次；统一入口会先停掉上一条，快速切换也不会重叠
            if (spec.type === "voice") onVoicePreview?.(e.target.value);
          }}
        >
          {spec.options.map((opt) => (
            <option key={opt || "__none"} value={opt}>
              {/* 空值是「不使用」这类显式空选项（LoRA 可以用它跳过节点） */}
              {opt || "（不使用）"}
            </option>
          ))}
        </select>
        {spec.type === "voice" && (
          <p className="hint small">候选来自音色目录（config.txt + 目录里的 wav/txt）；新增音色后刷新页面</p>
        )}
        {spec.type === "checkpoint" && (
          <p className="hint small">候选来自模型池 checkpoints 目录；换权重跑 scripts\link-local-models.ps1</p>
        )}
        {spec.type === "lora" && (
          <p className="hint small">候选来自模型池 loras 目录；选「（不使用）」时不加载 LoRA</p>
        )}
      </label>
    );
  }

  return (
    <label className="field">
      <span>
        {name}
        {isNumber && spec.min !== undefined && (
          <em className="range">
            {spec.min}~{spec.max ?? "∞"}
            {spec.multiple_of ? ` / ${spec.multiple_of} 的倍数` : ""}
          </em>
        )}
      </span>
      {isNumber ? (
        <input
          type="number"
          value={value}
          step={spec.multiple_of ?? (spec.type === "float" ? 0.1 : 1)}
          min={spec.min}
          max={spec.max}
          onChange={(e) => onChange(name, e.target.value)}
          onBlur={(e) => {
            // 失焦就把值收拢到合法范围，避免提交时才被后端 422 打回
            const next = normalizeNumber(e.target.value, spec);
            if (next !== e.target.value) onChange(name, next);
          }}
        />
      ) : (
        <input value={value} onChange={(e) => onChange(name, e.target.value)} />
      )}
    </label>
  );
}

/** 按产物类型渲染：图片缩略图 / 音频播放器 / 视频播放器 / 文本链接 / 二进制文件下载 */
function ArtifactMedia({ artifact, className }: { artifact: Artifact; className?: string }) {
  const url = artifactUrl(artifact);
  if (artifact.kind === "audio")
    // preload=metadata：卡片上直接显示时长，不用等用户点播放
    return <audio className={className} controls preload="metadata" src={url} />;
  if (artifact.kind === "video")
    return <video className={className} controls playsInline src={url} />;
  if (artifact.kind === "text")
    // 文本产物（ASR 转写等）不在卡片里铺长文本，新窗口打开看
    return (
      <a className={`${className ?? ""} text-artifact`} href={url} target="_blank" rel="noreferrer">
        {fileName(artifact.path)}
      </a>
    );
  if (artifact.kind === "file")
    // 二进制交付物（PSD / 层包）：浏览器渲染不了，给下载链接
    return (
      <a className={`${className ?? ""} text-artifact`} href={url} download={fileName(artifact.path)}>
        ↓ {fileName(artifact.path)}
      </a>
    );
  return <img className={className} src={url} alt={fileName(artifact.path)} loading="lazy" />;
}

/** 一键复制文本：局域网是 http 非安全上下文，没有 Clipboard API 时退回 execCommand */
function CopyButton({
  text,
  label = "复制",
  className = "card-copy",
  title = "复制提示词",
}: {
  text: string;
  label?: string;
  className?: string;
  title?: string;
}) {
  const [state, setState] = useState<"idle" | "done" | "fail">("idle");
  if (!text) return null;

  async function copy() {
    const ok = await copyText(text);
    setState(ok ? "done" : "fail");
    window.setTimeout(() => setState("idle"), 1200);
  }

  return (
    <button
      type="button"
      className={`${className} ${state}`}
      title={title}
      aria-label={title}
      onClick={(e) => {
        // 作品卡片外层有点击行为，顶部按钮也统一阻止事件冒泡
        e.stopPropagation();
        copy();
      }}
    >
      {state === "done" ? "已复制" : state === "fail" ? "复制失败" : label}
    </button>
  );
}

async function copyText(text: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 权限被拒就落回下面的兜底
    }
  }
  // 临时 textarea + execCommand：http 局域网下唯一能用的复制方式
  const el = document.createElement("textarea");
  el.value = text;
  el.style.position = "fixed";
  el.style.opacity = "0";
  document.body.appendChild(el);
  el.select();
  try {
    return document.execCommand("copy");
  } finally {
    document.body.removeChild(el);
  }
}

/** 产物规格：图片是宽高，音视频是时长，文本/文件没有规格 */
function artifactSpec(a: Artifact): string {
  if (a.kind === "image") return a.width && a.height ? `${a.width}×${a.height}` : "";
  if (a.kind === "text") return "文本";
  if (a.kind === "file") return fileName(a.path).split(".").pop()?.toUpperCase() ?? "文件";
  return a.duration ? `${a.duration.toFixed(1)}s` : "";
}

function JobRow({ job, onCancel, onDelete }: { job: Job; onCancel: () => void; onDelete: () => void }) {
  const [open, setOpen] = useState(false);
  // 图片任务用 prompt，TTS 用 text，造卡用 description；都没有就交给下面的占位符
  const prompt = jobPrompt(job);
  const done = TERMINAL.includes(job.state);

  return (
    <div className={`job ${job.state}`} onClick={() => setOpen((v) => !v)}>
      <div className="job-main">
        <span className={`pill ${job.state}`}>{STATE_LABEL[job.state]}</span>
        <div className="job-text">
          <div className="job-prompt">{prompt || "(无提示词)"}</div>
          <div className="job-sub">
            {job.variant} · {duration(job)} · {new Date(job.created_at * 1000).toLocaleTimeString()}
          </div>
        </div>
        {job.artifacts[0] && job.artifacts[0].kind === "image" && (
          <img className="thumb" src={artifactUrl(job.artifacts[0])} alt="" loading="lazy" />
        )}
        {job.artifacts[0] && job.artifacts[0].kind !== "image" && (
          <span className="thumb-tag">[{job.artifacts[0].kind}]</span>
        )}
        {!done && (
          <button
            className="ghost"
            onClick={(e) => {
              e.stopPropagation();
              onCancel();
            }}
          >
            取消
          </button>
        )}
        {done && (
          <button
            className="ghost danger"
            title="删除任务与产物文件"
            onClick={(e) => {
              e.stopPropagation();
              onDelete();
            }}
          >
            删除
          </button>
        )}
      </div>

      {job.state === "running" &&
        (job.phase === "starting-engine" ? (
          <div className="job-phase">正在启动引擎，首次约 30 秒，无需操作</div>
        ) : (
          <ProgressBar progress={job.progress} />
        ))}

      {open && (
        <div className="job-detail">
          {job.error && <div className="error">{job.error}</div>}
          <pre>{JSON.stringify(job.params, null, 2)}</pre>
          <div className="job-id">{job.id}</div>
        </div>
      )}
    </div>
  );
}

/** running 任务的细进度条：宽度 = progress*100%，旁边带百分比数字 */
function ProgressBar({ progress }: { progress: number }) {
  const pct = Math.min(100, Math.round(progress * 100));
  return (
    <div className="job-progress">
      <div className="job-progress-track">
        <div className="job-progress-fill" style={{ width: `${pct}%` }} />
      </div>
      <span className="job-progress-pct">{pct}%</span>
    </div>
  );
}

/** 数字输入失焦时收拢到合法值：先按 multiple_of 取最近倍数，再夹到 [min, max] */
function normalizeNumber(raw: string, spec: InputSpec): string {
  if (!raw.trim()) return raw;
  const n = Number(raw);
  // 不是数字就原样留着，提交时 coerce 会给出明确报错，不要偷偷改成别的值
  if (!Number.isFinite(n)) return raw;

  const m = spec.type === "int" ? spec.multiple_of : undefined;
  let v = spec.type === "int" ? Math.trunc(n) : n;
  if (m) v = Math.round(v / m) * m;
  if (spec.min !== undefined && v < spec.min) v = m ? Math.ceil(spec.min / m) * m : spec.min;
  if (spec.max !== undefined && v > spec.max) v = m ? Math.floor(spec.max / m) * m : spec.max;
  return String(v);
}

/** 把表单字符串按 manifest 里的类型还原成 API 需要的值 */
function coerce(name: string, spec: InputSpec, raw: string): unknown {
  if (spec.type === "int") {
    const n = Number(raw);
    if (!Number.isInteger(n)) throw new Error(`${name} 需要整数`);
    return n;
  }
  if (spec.type === "float") {
    const n = Number(raw);
    if (Number.isNaN(n)) throw new Error(`${name} 需要数字`);
    return n;
  }
  if (spec.type === "prompt" && raw.startsWith("{")) {
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error("Layout JSON 格式错误，检查引号和括号");
    }
  }
  return raw;
}
