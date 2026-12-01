<div align="center">

<img src="web/favicon.svg" width="72" alt="Xync logo">

# Xync-image-3d

**Turn an image into an interactive 3D model, on your own PC.**

![IDOL](https://img.shields.io/badge/3D%20model-Speridlabs%20IDOL-8b5cf6?style=flat-square)
![Gaussian splat](https://img.shields.io/badge/output-Gaussian%20splat%20PLY-6d4bd1?style=flat-square)
![BiRefNet](https://img.shields.io/badge/background%20removal-BiRefNet-1f6feb?style=flat-square)
![ComfyUI](https://img.shields.io/badge/engine-ComfyUI-1f1f2e?style=flat-square)
![Three.js](https://img.shields.io/badge/viewer-Spark%20%2B%20Three.js-000000?style=flat-square&logo=threedotjs&logoColor=white)
![Windows](https://img.shields.io/badge/Windows-10%20%7C%2011-0078d4?style=flat-square&logo=windows&logoColor=white)
![NVIDIA](https://img.shields.io/badge/NVIDIA-GPU-76b900?style=flat-square&logo=nvidia&logoColor=white)
![Private](https://img.shields.io/badge/runs-100%25%20on%20your%20PC-2ea043?style=flat-square)

![Xync-image-3d showing a 3D mascot made from one image](docs/screenshots/app-3d-view.png)

</div>

---

## 👋 About

Make a 3D model from one picture of a character or object. Look at it from any side in your browser, then download it as a PLY file or a turntable video.

---

## 🚀 Quick start

1. Double-click **`Install.bat`** (first time only).
2. Double-click **`Start Server.bat`**. Open http://127.0.0.1:8013.
3. Drop an image, pick **Synthetic** or **Real photo**, and click **Generate 3D**.

---

## 💻 What you need

| | |
|---|---|
| **Computer** | Windows 10 or 11 |
| **Graphics card** | NVIDIA (tested on RTX 5060 Ti 16 GB) |
| **Tools** | Git and Node.js (the installer uses them) |
| **Free disk space** | about 4 GB for the models, plus room for your results |

---

## 📦 Install

Keep the `xync-image-3d` folder next to your other Xync apps (for example `D:\llm\xync-image-3d`), then double-click **`Install.bat`**.

It uses your existing ComfyUI Portable and sets up the rest:

| What | Size |
|---|---|
| **IDOL** node pack for ComfyUI | small |
| **IDOL** 3D model | 0.7 GB |
| **IDOL** decoder | 0.5 GB |
| **DINOv3 ViT-H** (understands the image) | 1.6 GB |
| **FLUX.2 VAE** | 0.3 GB |
| **BiRefNet** (removes backgrounds) | 0.4 GB |
| **3D viewer** (built with Node.js) | small |

Files you already have, such as BiRefNet from Xync-image-upscale, are reused. Every model is checked against its official SHA-256 fingerprint.

---

## ⏯️ Starting and stopping

| Double-click | What happens |
|---|---|
| ▶️ **`Start Server.bat`** | Starts the app. Open http://127.0.0.1:8013 |
| ⏹️ **`Stop Server.bat`** | Stops the app and its private engine |
| 🔄 **`Restart Server.bat`** | Stops and starts again |

You can also stop it with the ⏻ button in the app. Image 3D uses ports **8013** and **8192**, so it runs alongside Xync-image-upscale (8012) and Xync-swap-character (8014).

---

## 🧊 How to use it

### 1. Add images
Drop PNG, JPEG or WebP images on the canvas, or click to browse. You can queue up to 50 at once. Use one clear subject per image.

### 2. Choose the input type

| Type | Use it for |
|---|---|
| **Synthetic** | Renders, AI images and artwork |
| **Real photo** | Camera photos |

Backgrounds are removed automatically. Images that are already transparent keep their own cut-out.

### 3. Choose the quality

| Preset | Points in the model | Use it for |
|---|---|---|
| **Best Quality** | 262,144 | Most images |
| **Best 3D** | 1,048,576 | The densest, smoothest model (takes longer) |

Turn on **Render turntable MP4** for a 360° spinning video, and choose its size, length and direction.

### 4. Generate
Click **Generate 3D**. Jobs run one after another, even if you reload the page. Cancel a job from **Queue**, or retry one from **History**.

### 5. Look and download
Switch between **Source**, **Model input**, **Render**, **3D** and **Turntable**. In **3D**:

| Action | How |
|---|---|
| Rotate | Drag |
| Move | Right-drag |
| Zoom | Scroll |
| Recenter | **Fit** |
| Original camera angle | **Input view** |
| Spin | **Auto orbit** |

Download the **PLY** 3D file or the **MP4** turntable.

---

## 🧠 What's behind it

| Part | Role |
|---|---|
| **Speridlabs IDOL** | Builds the 3D Gaussian splat from one image (TripoSplat architecture) |
| **DINOv3 ViT-H** | Reads the image so the model understands its shape |
| **FLUX.2 VAE** | Encodes the image for the model |
| **IDOL decoder** | Turns the result into up to a million coloured 3D points |
| **BiRefNet** | Cuts the subject out of its background |
| **Spark + Three.js** | Shows the 3D model in your browser |
| **ComfyUI** | Runs it all as a private engine in the background |

**The process:** the background is removed → the image is prepared → IDOL generates the 3D shape in 50 steps → the decoder creates the coloured points → faint points are cleaned up → you get a PLY file, a preview, and an optional turntable video.

---

## 🧩 ComfyUI workflows

- [`xync-image-3d.json`](workflows/xync-image-3d.json): drag into ComfyUI
- [`xync-image-3d-api.json`](workflows/xync-image-3d-api.json): API format

---

## 🔒 Privacy

Your images, queue and 3D models stay on your PC. Results are saved in `output/<job-id>/`. Nothing is uploaded.

---

## 📜 Credits

- **IDOL** by [Speridlabs](https://github.com/speridlabs/idol-sdk) (Apache-2.0)
- **ComfyUI-Idol** nodes and workflow by [Nynxz](https://github.com/Nynxz/ComfyUI-Idol) (Apache-2.0)
- **TripoSplat** architecture by [VAST-AI-Research](https://github.com/VAST-AI-Research/TripoSplat)
- **DINOv3** by Meta, **FLUX.2 VAE** by Black Forest Labs, **BiRefNet** by [ZhengPeng7](https://huggingface.co/ZhengPeng7/BiRefNet) (MIT)
- **Spark** by [sparkjs.dev](https://sparkjs.dev/docs/) and **Three.js**
- **ComfyUI** by [Comfy Org](https://github.com/comfyanonymous/ComfyUI)
