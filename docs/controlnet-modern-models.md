# 现代结构控制模型接入

## 已接入变体

| 变体 | 底座 / 控制权重 | 条件输入 | 新增权重 | 2026-11-29 冒烟 |
|---|---|---|---:|---|
| `image.controlnet/qwen-edit-2509-native` | Qwen-Image-Edit 2509 FP8 + Lightning 4 步 | 原图 `image` + 深度/边缘/骨架 `control_image` | 0 | 1024×1024，126.1s |
| `image.controlnet/z-image-turbo-depth` | Z-Image Turbo INT8 + Fun ControlNet Union 2.1 Lite 2602 | `depth` | 2.02GB | 1024×1024 / 8 步，60.1s |
| `image.controlnet/moss-color-depth` | MOSS-Image SFT INT8 + Color/Depth Control LoRA | `depth`（近白远黑） | 313MB | 1024×1024 / 25 步，102.9s |
| `image.controlnet/sd35-large-depth` | SD3.5 Large FP8 + 官方 Depth ControlNet | `depth` | 23.59GB | 1024×1024 / 20 步，214.4s |

四个变体均走 `image.controlnet`，产物为图片。控制强度、起止比例、seed、采样器等仍由 manifest 暴露。

## 目录与权重

- Qwen Edit：复用现有 `qwen-image-edit-2509` 模型，无新增权重。`control_image` 接到 `TextEncodeQwenImageEditPlus.image2`，正负条件都使用同一张控制图。
- Z-Image：补丁放 `model_patches/`，由 `ModelPatchLoader` + `ZImageFunControlnet` 应用。`bootstrap-comfy.ps1` 与当前 `extra_model_paths.yaml` 已增加 `model_patches` 映射。
- MOSS：LoRA 放 `loras/`，由 `LoraLoaderModelOnly` + `MOSSImageControl` 应用。默认控制到 60%，最后 40% 释放表面与光照细节。
- SD3.5：FP8 checkpoint 已包含 MODEL/CLIP/VAE；Depth ControlNet 放 `controlnet/`。直接使用外部深度图，因此没有下载 Lotus 深度估计模型及其 VAE。

## 调用示例

```json
{
  "capability": "image.controlnet",
  "variant": "moss-color-depth",
  "params": {
    "depth": "ast_xxx",
    "prompt": "photorealistic wooden furniture, realistic materials, preserve exact geometry",
    "width": 1024,
    "height": 1024,
    "steps": 25,
    "cfg": 2.5,
    "seed": 20261129303,
    "controlnet_strength": 1.0,
    "controlnet_end_percent": 0.6
  }
}
```

Qwen 原生控制变体使用 `image` + `control_image`，不接受 `depth` 键；Z-Image、MOSS、SD3.5 使用 `depth`。

## 选用边界

- Qwen Edit 原生条件：零新增权重，先做 A/B；它是多图编辑条件，不是硬性 ControlNet 分支。
- Z-Image Lite：速度与体积最平衡，适合批量抽卡；Lite 控制层较少，复杂遮挡可能弱于完整版。
- MOSS Color/Depth：最贴近 3D 白模/人偶布局，控制适配器为社区作品，ComfyUI 已原生集成。
- SD3.5 Large：官方厂商模型、控制稳定，但权重大、12GB 卡换页开销明显；商用前核对 Stability Community License。

## 验证记录

- `uv run mbai doctor`：注册表、模型文件、引擎与 MOSS 节点均通过。
- 四个工作流均通过 `build_workflow` 构造校验。
- 四个端到端任务均成功，产物分别为：
  - `job_0f3563a8e05a`
  - `job_8382ef451b15`
  - `job_4b4cc7395835`
  - `job_f731a44fa03a`
- 大文件 SHA-256：
  - SD3.5 FP8：`5ad94d6f951556b1ab6b75930fd4effbafaf3130fe9df440e7f2d05a220dd1be`
  - SD3.5 Depth ControlNet：`d6ded6aa4f60eda74ae48a8fdc1a9fa11b36f05488975916f1ecd4834fddffd0`
