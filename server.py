import asyncio
import contextlib
import io
import json
import logging
import os
from pathlib import Path
import re
import secrets
import sqlite3
import subprocess
import sys
import time
import uuid

from aiohttp import ClientError, ClientSession, ClientTimeout, WSMsgType, web
from PIL import Image, ImageOps

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from workflow import DENSITIES, TEMPLATE, make_workflow
from modelhub import ModelHub

PORT = 8013
ENGINE_PORT = 8192
URL = f"http://127.0.0.1:{PORT}"
UPSTREAM = f"http://127.0.0.1:{ENGINE_PORT}"
PORTABLE = Path(sys.executable).resolve().parents[1]
INPUT = ROOT / "input"
OUTPUT = ROOT / "output"
RUNTIME = ROOT / ".runtime"
IDENTIFIER = re.compile(r"[a-f0-9]{32}")
MODELS = json.loads((ROOT / "models.json").read_text(encoding="utf-8"))
STAGES = {
    "source": (5, "Preparing input"), "background": (6, "Loading BiRefNet"),
    "preprocess": (8, "Cropping the subject"), "save_input": (12, "Saving model input"),
    "dino": (15, "Loading image encoder"), "condition": (19, "Encoding image"),
    "sample": (29, "Generating 3D shape"), "decode": (64, "Decoding Gaussians"),
    "prune": (75, "Cleaning splat"), "poster": (78, "Rendering preview"),
    "ply": (81, "Encoding PLY"), "save_splat": (83, "Saving splat"),
    "orbit": (85, "Rendering turntable"), "video": (96, "Encoding MP4"),
    "save_video": (97, "Saving MP4"),
}
OUTPUTS = {"model": "model_*.ply", "preview": "preview_*.png", "prepared": "prepared_*.png", "video": "turntable_*.mp4"}
LOG = logging.getLogger("xync-image-3d")
STATE = web.AppKey("studio", object)


class EngineError(Exception):
    pass


def source_info(source):
    if not isinstance(source, str) or not IDENTIFIER.fullmatch(source):
        raise web.HTTPNotFound(text="Source image not found.")
    try:
        return json.loads((INPUT / (source + ".json")).read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise web.HTTPNotFound(text="Source image not found.") from None


def normalize_upload(data, name):
    source = uuid.uuid4().hex
    try:
        with Image.open(io.BytesIO(data), formats=["PNG", "JPEG", "WEBP"]) as opened:
            if opened.width * opened.height > 64_000_000:
                raise ValueError("Image is too large.")
            oriented = ImageOps.exif_transpose(opened)
            image = oriented.convert("RGBA")
            low, high = image.getchannel("A").getextrema()
            if high == 0:
                raise ValueError("Image is entirely transparent.")
            if low == 255:
                image = image.convert("RGB")
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as error:
        raise web.HTTPBadRequest(text="Choose a readable PNG, JPEG, or WebP under 64 megapixels with a visible subject.") from error
    image.save(INPUT / (source + ".png"))
    info = {"source": source, "name": name, "width": image.width, "height": image.height, "alpha": low < 255}
    image.thumbnail((180, 180), Image.Resampling.LANCZOS)
    image.save(INPUT / (source + ".thumb.webp"), quality=82)
    (INPUT / (source + ".json")).write_text(json.dumps(info), encoding="utf-8")
    return info


def validate_settings(payload):
    if not isinstance(payload, dict):
        raise web.HTTPBadRequest(text="Missing job settings.")

    def number(key, low, high, integer=False):
        value = payload.get(key)
        if type(value) not in ((int,) if integer else (int, float)) or not low <= value <= high:
            raise web.HTTPBadRequest(text=f"Invalid setting: {key}.")
        return value

    def choice(key, options):
        value = payload.get(key)
        if value not in options or isinstance(value, bool):
            raise web.HTTPBadRequest(text=f"Invalid setting: {key}.")
        return value

    density = number("density", min(DENSITIES), max(DENSITIES), integer=True)
    choice("density", DENSITIES)
    result = {
        "mode": choice("mode", ("real", "synthetic")), "density": density,
        "steps": number("steps", 10, 100, integer=True), "guidance": number("guidance", 0, 10),
        "shift": number("shift", 1, 6), "opacity": number("opacity", 0, 0.3),
        "seed": None if payload.get("seed") is None else number("seed", 0, 4294967295, integer=True),
        "resolution": number("resolution", 384, 768, integer=True),
        "seconds": number("seconds", 2, 6, integer=True),
    }
    choice("resolution", (384, 512, 768))
    for key in ("turntable", "clockwise"):
        if type(payload.get(key)) is not bool:
            raise web.HTTPBadRequest(text=f"Invalid setting: {key}.")
        result[key] = payload[key]
    return result


class Studio:
    def __init__(self, http):
        self.http = http
        self.engine = None
        self.stop = asyncio.Event()
        self.wake = asyncio.Event()
        self.ready = False
        self.message = "Starting engine…"
        self.db = sqlite3.connect(RUNTIME / "queue.sqlite3")
        self.db.execute("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, data TEXT NOT NULL)")
        self.jobs = {}
        for (data,) in self.db.execute("SELECT data FROM jobs ORDER BY rowid"):
            job = json.loads(data)
            self.jobs[job["id"]] = job
        for job in self.jobs.values():
            if job["state"] in {"running", "cancelling"}:
                self.update(job, state="failed", stage="Server stopped during generation", finished=time.time())
        self.wake.set()

    def insert(self, jobs):
        with self.db:
            self.db.executemany("INSERT INTO jobs VALUES (?, ?)", [(job["id"], json.dumps(job)) for job in jobs])
        self.jobs.update((job["id"], job) for job in jobs)
        self.wake.set()

    def update(self, job, **fields):
        job.update(fields)
        with self.db:
            self.db.execute("UPDATE jobs SET data = ? WHERE id = ?", (json.dumps(job), job["id"]))

    def get(self, job_id):
        job = self.jobs.get(job_id)
        if job is None:
            raise web.HTTPNotFound(text="Job not found.")
        return job

    async def engine_request(self, path, payload=None):
        async with self.http.request("GET" if payload is None else "POST", UPSTREAM + path, json=payload) as response:
            if response.status >= 400:
                error = await response.text()
                LOG.error("ComfyUI %s returned %s: %s", path, response.status, error[:3500])
                raise EngineError("ComfyUI rejected the workflow. See server.err.log.")
            return await response.json()

    async def monitor_engine(self):
        required = {node["class_type"] for node in TEMPLATE.values()} | {"InvertMask", "ModelSamplingSD3"}
        while True:
            missing = [Path(asset["path"]).name for asset in MODELS if not (PORTABLE / "ComfyUI/models" / asset["path"]).is_file()]
            try:
                if missing:
                    self.message = "Run Install.bat · missing " + ", ".join(missing)
                elif not self.ready:
                    schemas = await self.engine_request("/object_info")
                    absent = sorted(required - schemas.keys())
                    gpu = any(device["type"] == "cuda" for device in (await self.engine_request("/system_stats"))["devices"])
                    self.ready = not absent and gpu
                    self.message = ("Missing ComfyUI nodes · " + ", ".join(absent) if absent else
                                    "NVIDIA acceleration unavailable" if not gpu else "IDOL ready")
                    if self.ready:
                        self.wake.set()
                    if not self.ready and not (PORTABLE / "ComfyUI/custom_nodes/ComfyUI-Idol/__init__.py").is_file():
                        self.message = "Run Install.bat to add ComfyUI-Idol"
                elif self.engine.poll() is not None:
                    self.ready = False
                    self.message = "Engine stopped · see comfy.log"
            except (ClientError, TimeoutError, EngineError):
                self.ready = False
                self.message = "Engine stopped · see comfy.log" if self.engine.poll() is not None else "Starting engine…"
            if missing:
                self.ready = False
            await asyncio.sleep(3)

    async def worker(self):
        while True:
            await self.wake.wait()
            self.wake.clear()
            while self.ready and (job := next((j for j in self.jobs.values() if j["state"] == "queued"), None)):
                self.update(job, state="running", stage="Submitting to ComfyUI", started=time.time(), progress=2)
                try:
                    await self.process(job)
                except (ClientError, TimeoutError, EngineError) as error:
                    LOG.exception("Generation failed for %s", job["id"])
                    message = str(error) if isinstance(error, EngineError) else "Lost connection to ComfyUI. See comfy.log."
                    self.update(job, state="failed", stage=message, finished=time.time())
                except Exception:
                    LOG.exception("Unexpected generation failure for %s", job["id"])
                    self.update(job, state="failed", stage="Generation failed. See server.err.log.", finished=time.time())

    async def process(self, job):
        job_id = job["id"]
        graph = make_workflow(job)
        async with self.http.ws_connect(UPSTREAM + "/ws", params={"clientId": job_id}) as socket:
            submitted = await self.engine_request("/prompt", {"prompt": graph, "client_id": job_id, "prompt_id": str(uuid.UUID(job_id))})
            prompt_id = submitted["prompt_id"]
            await self.track(job, socket, prompt_id)

    async def track(self, job, socket, prompt_id):
        next_check = 0.0
        cancel_sent = False
        absent = 0
        while True:
            if job["state"] == "cancelling" and not cancel_sent:
                cancel_sent = (await self.engine_request(f"/api/jobs/{prompt_id}/cancel", {}))["cancelled"]
            if socket.closed:
                await asyncio.sleep(.2)
            else:
                try:
                    message = await socket.receive(timeout=.25)
                    if message.type == WSMsgType.TEXT:
                        self.progress(job, message.json(), prompt_id)
                except TimeoutError:
                    pass
            if time.monotonic() < next_check:
                continue
            next_check = time.monotonic() + 1
            entry = (await self.engine_request(f"/history/{prompt_id}")).get(prompt_id)
            if entry is not None:
                self.finish(job, entry)
                return
            queue = await self.engine_request("/queue")
            running, pending = queue["queue_running"], queue["queue_pending"]
            active = any(item[1] == prompt_id for item in running)
            position = next((i for i, item in enumerate(sorted(pending, key=lambda item: item[0]), 1) if item[1] == prompt_id), 0)
            absent = 0 if active or position else absent + 1
            if position and job["state"] == "running":
                job["stage"] = f"ComfyUI queue · #{position}"
            if absent >= 3:
                if job["state"] == "cancelling" and cancel_sent:
                    self.update(job, state="cancelled", stage="Cancelled", finished=time.time())
                    return
                raise EngineError("ComfyUI lost the job before producing a result.")

    def progress(self, job, event, prompt_id):
        event_type, data = event.get("type"), event.get("data", {})
        if data.get("prompt_id") != prompt_id or job["state"] != "running":
            return
        if event_type == "executing" and data.get("node") in STAGES:
            progress, stage = STAGES[data["node"]]
        elif event_type == "progress" and data.get("node") in ("sample", "orbit") and data.get("max", 0):
            node = data["node"]
            start, stage = STAGES[node]
            progress = start + (34 if node == "sample" else 10) * data["value"] / data["max"]
            stage += f" · {data['value']}/{data['max']}"
        else:
            return
        job.update(stage=stage, progress=max(job["progress"], min(99, round(progress))))

    def finish(self, job, entry):
        status = entry.get("status", {})
        if not status.get("completed"):
            for kind, details in reversed(status.get("messages", [])):
                if kind == "execution_interrupted":
                    self.update(job, state="cancelled", stage="Cancelled", finished=time.time())
                    return
                if kind == "execution_error":
                    LOG.error("ComfyUI node %s: %s", details.get("node_id"), details.get("exception_message"))
                    raise EngineError(str(details.get("exception_message", "ComfyUI generation failed."))[:400].strip())
            raise EngineError("ComfyUI generation failed. See comfy.log.")
        folder = OUTPUT / job["id"]
        assets = {key: path.name for key, pattern in OUTPUTS.items() if (path := next(folder.glob(pattern), None))}
        expected = {"model", "preview", "prepared"} | ({"video"} if job["settings"]["turntable"] else set())
        if not expected <= assets.keys():
            raise EngineError("ComfyUI finished without saving every requested output.")
        camera = entry.get("outputs", {}).get("save_splat", {}).get("camera_info", [None])[0]
        self.update(job, state="complete", stage="Complete", progress=100, assets=assets, camera=camera, finished=time.time())


@web.middleware
async def local_requests(request, handler):
    origin = request.headers.get("Origin")
    if (request.host != f"127.0.0.1:{PORT}" or (origin and origin != URL)
            or request.headers.get("Sec-Fetch-Site") in {"cross-site", "same-site"}):
        raise web.HTTPForbidden()
    return await handler(request)


async def headers(request, response):
    response.headers.update({
        "Content-Security-Policy": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; "
                                   "worker-src 'self' blob:; img-src 'self' blob:; style-src 'self' 'unsafe-inline'; "
                                   "object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin",
    })
    if request.path.startswith("/assets/") or request.path == "/":
        response.headers["Cache-Control"] = "no-cache"


async def index(request):
    return web.FileResponse(ROOT / "web/index.html")


async def status(request):
    studio = request.app[STATE]
    return web.json_response({"app": "xync-image-3d", "ready": studio.ready, "message": studio.message})


async def upload(request):
    name = request.query.get("name", "Image").replace("\\", "/").rsplit("/", 1)[-1][:255] or "Image"
    return web.json_response(await asyncio.to_thread(normalize_upload, await request.read(), name))


async def source(request):
    info = source_info(request.match_info["source"])
    suffix = ".thumb.webp" if request.path.endswith("/thumb") else ".png"
    return web.FileResponse(INPUT / (info["source"] + suffix), headers={"Cache-Control": "private, max-age=31536000, immutable"})


async def payload(request):
    try:
        data = await request.json()
        if isinstance(data, dict):
            return data
    except (ValueError, UnicodeError):
        pass
    raise web.HTTPBadRequest(text="Invalid request data.")


def new_job(info, settings, batch):
    actual = dict(settings)
    if actual["seed"] is None:
        actual["seed"] = secrets.randbits(32)
    return {**info, "id": uuid.uuid4().hex, "batch": batch, "settings": actual, "state": "queued",
            "created": time.time(), "started": None, "finished": None, "progress": 0, "stage": "Queued"}


async def create_batch(request):
    data = await payload(request)
    sources = data.get("sources")
    if not isinstance(sources, list) or not 1 <= len(sources) <= 50:
        raise web.HTTPBadRequest(text="Choose 1 to 50 images per batch.")
    settings = validate_settings(data.get("settings"))
    batch = uuid.uuid4().hex
    jobs = [new_job(source_info(source), settings, batch) for source in sources]
    request.app[STATE].insert(jobs)
    return web.json_response(jobs, status=201)


async def list_jobs(request):
    studio = request.app[STATE]
    try:
        offset = max(0, int(request.query.get("offset", 0)))
    except ValueError:
        raise web.HTTPBadRequest(text="Invalid offset.") from None
    active, history = [], []
    position = 0
    for job in studio.jobs.values():
        if job["state"] == "queued":
            position += 1
            active.append({**job, "position": position})
        elif job["state"] in {"running", "cancelling"}:
            active.append(job)
        else:
            history.append(job)
    history.sort(key=lambda job: job["finished"], reverse=True)
    return web.json_response({"active": active, "history": history[offset:offset + 48], "total": len(history)})


async def cancel(request):
    studio = request.app[STATE]
    job = studio.get(request.match_info["job"])
    if job["state"] == "queued":
        studio.update(job, state="cancelled", stage="Cancelled", finished=time.time())
    elif job["state"] == "running":
        studio.update(job, state="cancelling", stage="Cancelling…")
    return web.json_response(job)


async def retry(request):
    studio = request.app[STATE]
    previous = studio.get(request.match_info["job"])
    if previous["state"] not in {"failed", "cancelled"}:
        raise web.HTTPConflict(text="Only failed or cancelled jobs can be retried.")
    job = new_job(source_info(previous["source"]), previous["settings"], previous["batch"])
    studio.insert([job])
    return web.json_response(job, status=201)


async def asset(request):
    job = request.app[STATE].get(request.match_info["job"])
    kind = request.match_info["kind"]
    filename = job.get("assets", {}).get(kind)
    if not filename:
        raise web.HTTPNotFound(text="Output not found.")
    response = web.FileResponse(OUTPUT / job["id"] / filename)
    if kind == "model":
        response.content_type = "application/octet-stream"
    return response


async def shutdown(request):
    request.app[STATE].stop.set()
    return web.json_response({"stopping": True})


# "Download models": into the shared ComfyUI models folder, same check as the engine (file present).
MODEL_HUB = ModelHub(
    PORTABLE / "ComfyUI" / "models",
    [{**asset, "url": f"https://huggingface.co/{asset['repo']}/resolve/main/{asset['path']}"} for asset in MODELS],
    present=lambda asset: (PORTABLE / "ComfyUI" / "models" / asset["path"]).is_file())


async def models_status(request):
    return web.json_response(MODEL_HUB.status())


async def models_download(request):
    if request.remote not in ("127.0.0.1", "::1"):
        raise web.HTTPForbidden(text="Only the server PC can download models.")
    MODEL_HUB.start()
    return web.json_response(MODEL_HUB.status())


async def run():
    for directory in (INPUT, OUTPUT, RUNTIME / "temp", RUNTIME / "user"):
        directory.mkdir(parents=True, exist_ok=True)
    try:
        _, writer = await asyncio.open_connection("127.0.0.1", ENGINE_PORT)
    except OSError:
        pass
    else:
        writer.close()
        await writer.wait_closed()
        raise RuntimeError(f"Engine port {ENGINE_PORT} is already in use.")
    async with ClientSession(timeout=ClientTimeout(total=20), trust_env=False) as http:
        studio = Studio(http)
        app = web.Application(client_max_size=100 * 1024 * 1024, middlewares=[local_requests])
        app[STATE] = studio
        app.on_response_prepare.append(headers)
        app.add_routes([
            web.get("/", index), web.get("/status", status), web.post("/shutdown", shutdown),
            web.get("/models", models_status), web.post("/models/download", models_download),
            web.post("/sources", upload), web.get("/sources/{source}", source), web.get("/sources/{source}/thumb", source),
            web.get("/jobs", list_jobs), web.post("/jobs", create_batch),
            web.post("/jobs/{job}/cancel", cancel), web.post("/jobs/{job}/retry", retry),
            web.get("/jobs/{job}/assets/{kind}", asset),
            web.static("/assets", ROOT / "web"),
        ])
        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        tasks = []
        try:
            await web.TCPSite(runner, "127.0.0.1", PORT).start()
            with (ROOT / "comfy.log").open("wb") as log:
                studio.engine = subprocess.Popen(
                    [sys.executable, "-s", "ComfyUI/main.py", "--windows-standalone-build",
                     "--listen", "127.0.0.1", "--port", str(ENGINE_PORT), "--disable-auto-launch", "--offline",
                     "--disable-assets", "--database-url", "sqlite:///:memory:", "--disable-metadata",
                     "--disable-all-custom-nodes", "--whitelist-custom-nodes", "ComfyUI-Idol",
                     "--input-directory", str(INPUT), "--output-directory", str(OUTPUT),
                     "--user-directory", str(RUNTIME / "user"), "--temp-directory", str(RUNTIME / "temp")],
                    cwd=PORTABLE, env={**os.environ, "AIOHTTP_NOSENDFILE": "1"},
                    stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
            tasks = [asyncio.create_task(studio.monitor_engine()), asyncio.create_task(studio.worker())]
            print(f"Xync-image-3d is running at {URL}", flush=True)
            await studio.stop.wait()
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await runner.cleanup()
            if studio.engine and studio.engine.poll() is None:
                studio.engine.terminate()
                await asyncio.to_thread(studio.engine.wait)
            studio.db.close()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    with contextlib.suppress(KeyboardInterrupt):
        asyncio.run(run())
