# 3D 白模风格化：阶段 0 评测与 SD1.5 Depth ControlNet

## 结论

- 阶段 0（Z-Image i2i + Qwen Edit）36 张总体 **3.176 / 5**，未达到 3.5。
- Z-Image i2i 平均 **2.802**：低 denoise 保持白模但不上色，高 denoise 开始改变物体结构。
- Qwen Edit 平均 **4.296**：风格完成度高，但会添加房间内容或重绘局部结构。
- 阶段 2 SD1.5 Depth ControlNet 9 张平均 **4.185 / 5**；结构保留 3.778、风格达成 4.667、无畸变 4.111。

ControlNet 的价值不是画质超过 Qwen Edit，而是**保结构的同时上色**：床、桌、书架没有再变成建筑或长凳。

## 输入素材

`study-town-furniture.blend` 只有一个场景。本次按空间分区渲染三张 1024×1024 白模：

- `v01`：床铺卧室区
- `v02`：书桌工作区
- `v03`：书架区

每张同时从 Blender Z pass 输出 16 位深度 PNG，近处白、远处黑；不使用 `comfyui_controlnet_aux`。

## 工作流来源

`capabilities/image.controlnet/sd15-depth/v1/workflow.json` 不是手写节点字段：

1. 在 ComfyUI 前端加载官方 `sd3.5_large_depth` 模板。
2. 保留模板中的 `ControlNetApplyAdvanced`。
3. 替换为 SD1.5 `CheckpointLoaderSimple`、`EmptyLatentImage` 和直接 `LoadImage` 深度输入。
4. 用前端 `graphToPrompt()` 导出 API 格式。

这样 `ControlNetApplyAdvanced` 的字段与本机 commit `d07dff45` 实际注册的节点一致。

## 权重与模型

- ControlNet：`<PLATFORM_MODELS_DIR>/controlnet/control_v11f1p_sd15_depth.safetensors`
- 必须放在 `controlnet/` 根目录；工作流注入 basename，放子目录会导致 400。
- SHA-256：`999aca923ca5e19e70e6afc8d11073cc3c03553ca935b636bd5925df4a1c77d1`
- 模型清单：`models/sd15-depth-controlnet.yaml`
- 底座检查点仍由 `checkpoint` 参数从 `checkpoints/sd15/` 运行时选择。

## 调用

先上传深度 PNG：

```http
POST /v1/assets
Content-Type: multipart/form-data

file=@view_01_depth_0001.png
```

再入队：

```json
{
  "capability": "image.controlnet",
  "variant": "sd15-depth",
  "params": {
    "depth": "ast_xxx",
    "prompt": "photorealistic wooden furniture, soft linen, realistic materials, preserve exact geometry",
    "checkpoint": "sd15\\realisticVisionV20_v20.safetensors",
    "width": 512,
    "height": 512,
    "steps": 20,
    "cfg": 7.0,
    "seed": 20261129200,
    "sampler_name": "dpmpp_2m",
    "scheduler": "karras",
    "controlnet_strength": 0.8,
    "controlnet_start_percent": 0.0,
    "controlnet_end_percent": 1.0
  }
}
```

## 实测

### 显存

RTX 3060 12GB，`nvidia-smi` 每 250 ms 采样：

| 指标 | 实测 |
|---|---:|
| 基线占用 | 1464 MiB |
| SD1.5 + ControlNet 峰值占用 | 4891 MiB |
| 最小空闲 | **7220 MiB（约 7.05 GiB）** |
| GPU 利用率峰值 | 100% |

512×512 / 20 步：冷启动冒烟约 26.5 秒；热态单张 4.15~6.23 秒。

### 16 位深度转 8 位

ComfyUI `LoadImage → SaveImage` 往返结果：

| 指标 | 实测 |
|---|---:|
| 原图灰度级 | 43081 |
| ComfyUI 输出灰度级 | 256 |
| 输出像素格式 | `rgb24` |
| PSNR | 55.43 dB |
| 梯度相关 | 0.9970 |
| 边缘 IoU（绝对梯度阈值 2%） | 99.61% |

结论：对本任务**够用**。16→8 位只剩预期量化损失，空间边缘没有明显丢失；实际 ControlNet 输出也保持了床架、桌腿和书架层板。

## 边界

- 深度控制主要约束外形、透视和空间位置，不保证层内书籍/摆件语义完全不变。
- SD1.5 原生以 512 为主；本次未把 1024 输入深度直接用于 1024 生成。
- 本次三个输入来自同一 `.blend` 的空间分区，不是三个独立场景。
- 评分是单次视觉定性复核，不是多人盲评。
