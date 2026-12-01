const $ = (id) => document.getElementById(id);
const {el, button, store} = window.UI;
const form = $("settings");
const dropzone = $("dropzone");
const stage = $("stage");
const image = $("original");
const video = $("orbit-video");
const model = $("splat-view");
const historyList = $("history-list");
const queueList = $("queue-list");
const prefs = store.get("3d.prefs", {});
const activeStates = new Set(["queued", "running", "cancelling"]);
const numberFields = ["density", "steps", "guidance", "shift", "opacity", "resolution", "seconds"];
const presetButtons = [...form.querySelectorAll("[data-sampling-preset]")];
const filePattern = /\.(png|jpe?g|webp)$/i;

let drafts = [];
let selected;
let view = "source";
let mediaKey;
let viewer;
let viewerKey;
let viewToken = 0;
let spinning = false;
let ready = false;
let uploading = false;
let stopped = false;
let filesDragged = 0;
let jobs = {active: [], history: [], total: 0};
let fetchJobs;
let historyLimit = 48;
let lastQueue;
let lastHistory;
let zoom = 1;
let panX = 0;
let panY = 0;
let drag;
let errorTimer;

const sourceUrl = (item, thumb = false) => "/sources/" + item.source + (thumb ? "/thumb" : "");
const assetUrl = (item, key) => "/jobs/" + item.id + "/assets/" + key;
const same = (left, right) => left?.id ? left.id === right?.id : left?.source === right?.source && !right?.id;
const terminalLabel = {complete: "3D", failed: "Failed", cancelled: "Cancelled"};
const elapsed = (seconds) => {
  const count = Math.max(0, Math.floor(seconds || 0));
  return Math.floor(count / 60) + ":" + String(count % 60).padStart(2, "0");
};

async function json(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(await response.text() || "Request failed.");
  return response.json();
}

function notice(message, isError = false, temporary = false) {
  clearTimeout(errorTimer);
  const target = $("status");
  target.textContent = message;
  target.classList.toggle("error", isError);
  if (temporary) errorTimer = setTimeout(() => { target.textContent = ""; }, 4500);
}

function settings() {
  const values = new FormData(form);
  return {
    ...Object.fromEntries(numberFields.map((name) => [name, Number(values.get(name))])),
    mode: values.get("mode"),
    seed: values.get("seed") === "" ? null : Number(values.get("seed")),
    turntable: values.has("turntable"), clockwise: values.has("clockwise"),
  };
}

const {density, steps, guidance, shift, opacity} = settings();
const referenceSampling = {density, steps, guidance, shift, opacity};
const samplingPresets = {
  quality: referenceSampling,
  dense: {...referenceSampling, density: 1048576},
};

function saveFormSettings() {
  settingsChanged();
  store.set("3d.settings", settings());
}

function settingsChanged() {
  const values = settings();
  for (const button of presetButtons) {
    const preset = samplingPresets[button.dataset.samplingPreset];
    const matches = Object.entries(preset).every(([name, value]) => values[name] === value);
    button.setAttribute("aria-pressed", String(matches));
  }
  $("animation-options").hidden = !$("turntable").checked;
  $("run-estimate").textContent = $("turntable").checked ? "IDOL · PLY + MP4" : "IDOL · PLY";
  for (const range of form.querySelectorAll("input[type=range]")) {
    form.querySelector('output[for="' + range.id + '"]').value = Number(range.value);
    range.style.setProperty("--fill", (100 * (range.value - range.min) / (range.max - range.min)) + "%");
  }
}

function updateRun() {
  $("run").disabled = !ready || !drafts.length || uploading;
  $("run").classList.toggle("busy", uploading);
  $("run").textContent = uploading ? "Adding images…" : drafts.length > 1 ? "Queue " + drafts.length + " images" : "Generate 3D";
}

function renderDrafts() {
  const current = drafts.find((item) => same(item, selected)) || drafts[0];
  const thumb = $("source-thumb");
  thumb.classList.toggle("has-image", Boolean(current));
  thumb.style.backgroundImage = current ? 'url("' + sourceUrl(current, true) + '")' : "";
  $("file-name").textContent = drafts.length > 1 ? drafts.length + " images selected" : current?.name || "Choose images";
  $("source-detail").textContent = current ? (drafts.length > 1 ? "Add more images" : current.width + " × " + current.height) : "PNG, JPEG or WebP";
  $("target-size").textContent = drafts.length ? drafts.length + (drafts.length === 1 ? " image" : " images") : "No images selected";
  $("batch-files").hidden = !drafts.length;
  $("batch-files").replaceChildren(...drafts.map((item) => el("li", {},
    el("button", {type: "button", class: "btn btn--ghost", title: item.name, "aria-pressed": String(same(item, selected)), onClick: () => select(item)},
      el("img", {src: sourceUrl(item, true), alt: ""}), el("span", {text: item.name})),
    button({icon: "x", title: "Remove " + item.name + " from batch", variant: "ghost icon", onClick: () => {
      drafts = drafts.filter((entry) => entry !== item);
      if (same(item, selected)) select(drafts[0]);
      else renderDrafts();
    }}))));
  updateRun();
}

async function addFiles(files) {
  if (!files.length || uploading) return;
  const accepted = files.filter((file) => filePattern.test(file.name));
  const pending = accepted.slice(0, 50 - drafts.length);
  if (!pending.length) {
    notice(accepted.length ? "This batch already contains 50 images." : "Choose PNG, JPEG, or WebP images.", true);
    return;
  }
  uploading = true;
  updateRun();
  const added = [];
  const failures = [];
  for (const [index, file] of pending.entries()) {
    notice("Uploading " + (index + 1) + " of " + pending.length + "…");
    try {
      if (file.size > 100 * 1024 * 1024) throw new Error("Image exceeds 100 MB.");
      added.push(await json("/sources?name=" + encodeURIComponent(file.name), {
        method: "POST", headers: {"Content-Type": "application/octet-stream"}, body: file,
      }));
    } catch (error) {
      failures.push(file.name + " · " + error.message);
    }
  }
  uploading = false;
  drafts.push(...added);
  if (added.length) select(added[0]);
  else renderDrafts();
  if (failures.length) notice(failures[0] + (failures.length > 1 ? " · " + (failures.length - 1) + " more failed" : ""), true);
  else if (pending.length < files.length) notice("Added " + added.length + " supported images to this batch.", false, true);
}

function setPanel(panel) {
  const queue = panel === "queue";
  $("queue-panel").hidden = !queue;
  $("history-scroll").hidden = queue;
  $("queue-tab").setAttribute("aria-pressed", String(queue));
  $("history-tab").setAttribute("aria-pressed", String(!queue));
}

function showHistory(open) {
  document.querySelector(".workbench").classList.toggle("no-history", !open);
  $("history-toggle").setAttribute("aria-pressed", String(open));
  $("history").inert = !open;
  store.set("3d.prefs", {...prefs, history: open});
}

function select(item) {
  selected = item;
  notice("");
  renderDrafts();
  renderSelected();
  showView(item?.state === "complete" ? "model" : "source");
  markSelected();
}

function markSelected() {
  for (const tile of historyList.querySelectorAll("[data-id]")) {
    tile.classList.toggle("current", tile.dataset.id === selected?.id);
    tile.setAttribute("aria-pressed", String(tile.dataset.id === selected?.id));
  }
  for (const row of queueList.querySelectorAll("[data-id]")) row.setAttribute("aria-pressed", String(row.dataset.id === selected?.id));
}

function renderSelected() {
  const item = selected;
  const complete = item?.state === "complete";
  const active = activeStates.has(item?.state);
  $("placeholder").hidden = Boolean(item);
  $("dimensions").hidden = !item;
  $("dimensions").textContent = item ? item.name + " · " + item.width + " × " + item.height : "";
  $("downloads").hidden = !complete;
  $("view-tools").hidden = !item || active;
  $("view-modes").hidden = !complete;
  $("view-modes").querySelector('[data-view="video"]').hidden = !item?.assets?.video;
  if (complete) {
    const name = item.name.replace(filePattern, "");
    $("download").href = assetUrl(item, "model");
    $("download").download = name + ".ply";
    $("download-video").hidden = !item.assets.video;
    if (item.assets.video) {
      $("download-video").href = assetUrl(item, "video");
      $("download-video").download = name + "-turntable.mp4";
    }
  }
  const progress = $("canvas-progress");
  progress.hidden = !active;
  progress.classList.toggle("waiting", item?.state === "queued");
  $("cancel-run").disabled = item?.state === "cancelling";
  if (active) {
    $("render-stage").textContent = item.state === "queued" ? (ready ? "Queue position #" + (item.position || 1) : "Waiting for IDOL") : item.stage;
    $("render-percent").textContent = item.progress + "%";
    $("ring-fg").style.strokeDashoffset = String(276.5 * (1 - item.progress / 100));
    progress.querySelector('[role="progressbar"]').setAttribute("aria-valuenow", item.progress);
    const step = item.state === "queued" ? 1 : item.progress >= 78 ? 3 : 2;
    [...progress.querySelectorAll("li")].forEach((li, index) => {
      li.classList.toggle("done", index < step);
      li.classList.toggle("active", index === step);
    });
    tickClock();
  }
  if (item?.state === "failed" || item?.state === "cancelled") notice(item.stage, item.state === "failed");
}

function tickClock() {
  const started = selected?.started || selected?.created;
  if (started && activeStates.has(selected.state)) $("render-time").textContent = elapsed(Date.now() / 1000 - started);
}

function imageLayout() {
  if (stage.hidden || !image.naturalWidth || !image.naturalHeight) return;
  const width = dropzone.clientWidth;
  const height = dropzone.clientHeight;
  const fit = Math.min(Math.max(1, width - 34) / image.naturalWidth, Math.max(1, height - 90) / image.naturalHeight, 1);
  const drawWidth = image.naturalWidth * fit * zoom;
  const drawHeight = image.naturalHeight * fit * zoom;
  const limitX = Math.max(0, (drawWidth - width) / 2 + 60);
  const limitY = Math.max(0, (drawHeight - height) / 2 + 60);
  panX = Math.max(-limitX, Math.min(limitX, panX));
  panY = Math.max(-limitY, Math.min(limitY, panY));
  Object.assign(stage.style, {width: drawWidth + "px", height: drawHeight + "px",
    left: (width - drawWidth) / 2 + panX + "px", top: (height - drawHeight) / 2 + panY + "px"});
  $("zoom-level").textContent = zoom === 1 ? "Fit" : Math.round(fit * zoom * 100) + "%";
  dropzone.classList.toggle("can-pan", zoom > 1);
}

function changeZoom(factor) {
  if (view === "model") viewer?.zoom(factor);
  else if (!stage.hidden) {
    zoom = Math.max(1, Math.min(20, zoom * factor));
    imageLayout();
  }
}

async function showView(next) {
  const token = ++viewToken;
  if (view === "model" && next !== "model") notice("");
  view = next;
  const item = selected;
  const isImage = Boolean(item) && !["model", "video"].includes(next);
  stage.hidden = !isImage;
  model.hidden = next !== "model";
  video.hidden = next !== "video";
  $("zoom-tools").hidden = next === "video";
  $("zoom-level").hidden = next === "model";
  $("spin").hidden = next !== "model";
  $("input-camera").hidden = next !== "model" || !item?.camera?.position;
  $("spin").setAttribute("aria-pressed", String(spinning));
  dropzone.classList.remove("can-pan", "panning");
  for (const control of $("view-modes").querySelectorAll("button")) control.setAttribute("aria-pressed", String(control.dataset.view === next));
  if (next !== "model") viewer?.setVisible(false);
  if (next !== "video") video.pause();
  if (isImage) {
    const url = next === "source" ? sourceUrl(item) : assetUrl(item, next === "poster" ? "preview" : next);
    if (mediaKey !== url) {
      zoom = 1;
      panX = panY = 0;
      image.src = url;
      image.alt = {source: "Source image", prepared: "Image prepared for IDOL", poster: "Rendered 3D result"}[next];
      mediaKey = url;
    }
    imageLayout();
  } else if (next === "video") {
    const url = assetUrl(item, "video");
    if (video.getAttribute("src") !== url) video.src = url;
    void video.play().catch(() => {});
  } else if (next === "model") {
    if (viewerKey !== item.id) {
      viewerKey = null;
      notice("Loading 3D canvas…");
      try {
        const {SplatViewer} = await import("./viewer.bundle.js");
        if (token !== viewToken) return;
        viewer ??= new SplatViewer(model);
        viewer.resize();
        if (!await viewer.load(assetUrl(item, "model"), item.camera) || token !== viewToken) return;
        viewerKey = item.id;
      } catch (error) {
        if (token !== viewToken) return;
        console.error(error);
        await showView("poster");
        notice("The interactive canvas could not open. The render and PLY are available.", true);
        return;
      }
    }
    viewer.setSpin(spinning);
    viewer.setVisible(true);
    notice("");
  }
}

function renderQueue() {
  $("queue-count").textContent = jobs.active.length;
  const groups = new Map();
  for (const item of jobs.active) {
    if (!groups.has(item.batch)) groups.set(item.batch, []);
    groups.get(item.batch).push(item);
  }
  const signature = JSON.stringify(jobs.active.map(({id, stage, state, progress, position}) => [id, stage, state, progress, position]));
  if (signature === lastQueue) return;
  lastQueue = signature;
  queueList.replaceChildren(...[...groups.values()].map((group) => el("section", {class: "queue-batch"},
    el("h3", {text: group.length + (group.length > 1 ? " images in batch" : " image in batch")}),
    group.map((item) => el("div", {class: "queue-job"},
      el("button", {type: "button", class: "btn btn--ghost", dataset: {id: item.id},
        title: item.name, onClick: () => select(jobs.active.find((job) => job.id === item.id) || item)},
      el("img", {src: sourceUrl(item, true), alt: ""}),
      el("span", {class: "queue-caption"}, el("strong", {text: item.name}),
        el("small", {text: item.state === "queued" ? "Queued · #" + item.position : item.stage + (item.state === "running" ? " · " + item.progress + "%" : "")}))),
      button({title: "Cancel " + item.name, icon: "x", variant: "ghost icon", disabled: item.state === "cancelling", onClick: () => act(item, "cancel")}))))));
  if (!jobs.active.length) queueList.append(el("p", {class: "history-empty", text: "The queue is empty."}));
}

function renderHistory() {
  const signature = jobs.history.map((item) => item.id).join(",");
  $("load-more").hidden = jobs.total <= jobs.history.length;
  if (signature === lastHistory) return;
  lastHistory = signature;
  historyList.replaceChildren(...jobs.history.map((item) => {
    const thumb = el("img", {src: item.assets?.preview ? assetUrl(item, "preview") : sourceUrl(item, true), alt: "",
      loading: "lazy", onLoad: (event) => event.target.classList.add("loaded")});
    const label = terminalLabel[item.state];
    const tile = el("button", {type: "button", class: "history-item", title: item.name + " · " + item.stage, "aria-label": item.name + " · " + label,
      dataset: {id: item.id, state: item.state}, onClick: () => select(item)}, thumb, el("span", {class: "badge", text: label}));
    const retry = item.state === "complete" ? null : button({title: "Retry " + item.name, icon: "refresh", variant: "icon",
      class: "btn btn--icon history-delete", onClick: () => act(item, "retry")});
    return el("li", {}, el("div", {class: "history-frame"}, tile, retry), el("span", {class: "history-cap", text: item.name, title: item.name}));
  }));
  if (!jobs.history.length) historyList.append(el("li", {class: "history-empty", text: "Completed jobs appear here."}));
}

function refreshJobs() {
  if (fetchJobs) return fetchJobs;
  fetchJobs = (async () => {
    const first = await json("/jobs");
    const pages = [];
    for (let offset = 48; offset < Math.min(historyLimit, first.total); offset += 48) pages.push(json("/jobs?offset=" + offset));
    const extra = (await Promise.all(pages)).flatMap((page) => page.history);
    first.history = [...new Map([...first.history, ...extra].map((item) => [item.id, item])).values()];
    jobs = first;
    $("history-status").textContent = "";
    renderQueue();
    renderHistory();
    if (selected?.id) {
      const current = [...jobs.active, ...jobs.history].find((item) => item.id === selected.id);
      if (current) {
        const previous = selected.state;
        selected = current;
        if (activeStates.has(current.state) || previous !== current.state) renderSelected();
        if (previous !== "complete" && current.state === "complete") {
          if (!jobs.active.length) setPanel("history");
          dropzone.classList.remove("revealed");
          requestAnimationFrame(() => dropzone.classList.add("revealed"));
          void showView("model");
        }
      }
    }
    markSelected();
  })().catch(() => {
    $("history-status").textContent = "Could not reach the local server.";
  }).finally(() => { fetchJobs = null; });
  return fetchJobs;
}

async function act(item, action) {
  try {
    const updated = await json("/jobs/" + item.id + "/" + action, {method: "POST"});
    if (action === "retry") {
      showHistory(true);
      setPanel("queue");
      select(updated);
    }
    await refreshJobs();
  } catch (error) {
    notice(error.message, true);
  }
}

form.addEventListener("input", settingsChanged);
for (const button of presetButtons) {
  button.onclick = () => {
    for (const [name, value] of Object.entries(samplingPresets[button.dataset.samplingPreset])) {
      form.elements[name].value = value;
    }
    saveFormSettings();
  };
}
$("settings-reset").onclick = () => {
  form.reset();
  saveFormSettings();
};
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!drafts.length || uploading || !ready || !form.reportValidity()) return;
  uploading = true;
  updateRun();
  try {
    const queued = await json("/jobs", {method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({sources: drafts.map((item) => item.source), settings: settings()})});
    drafts = [];
    store.set("3d.settings", settings());
    showHistory(true);
    setPanel("queue");
    select(queued[0]);
    await refreshJobs();
  } catch (error) {
    notice(error.message, true);
  } finally {
    uploading = false;
    updateRun();
  }
});

$("image-file").addEventListener("change", (event) => {
  const files = [...event.target.files];
  event.target.value = "";
  void addFiles(files);
});

function isFileDrag(event) {
  return event.dataTransfer?.types.includes("Files");
}

dropzone.addEventListener("dragenter", (event) => {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  filesDragged += 1;
  dropzone.classList.add("dragging");
});
dropzone.addEventListener("dragover", (event) => {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = uploading ? "none" : "copy";
});
dropzone.addEventListener("dragleave", () => {
  filesDragged = Math.max(0, filesDragged - 1);
  if (!filesDragged) dropzone.classList.remove("dragging");
});
dropzone.addEventListener("drop", (event) => {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  filesDragged = 0;
  dropzone.classList.remove("dragging");
  void addFiles([...event.dataTransfer.files]);
});
window.addEventListener("dragover", (event) => { if (isFileDrag(event)) event.preventDefault(); });
window.addEventListener("drop", (event) => { if (isFileDrag(event)) event.preventDefault(); });
dropzone.addEventListener("wheel", (event) => {
  if (stage.hidden || event.target.closest(".hud")) return;
  event.preventDefault();
  changeZoom(Math.exp(-event.deltaY * .002));
}, {passive: false});
dropzone.addEventListener("pointerdown", (event) => {
  if (stage.hidden || zoom <= 1 || event.button !== 0 || event.target.closest(".hud, button")) return;
  drag = {id: event.pointerId, x: event.clientX - panX, y: event.clientY - panY};
  dropzone.setPointerCapture(event.pointerId);
  dropzone.classList.add("panning");
});
dropzone.addEventListener("pointermove", (event) => {
  if (drag?.id !== event.pointerId) return;
  panX = event.clientX - drag.x;
  panY = event.clientY - drag.y;
  imageLayout();
});
dropzone.addEventListener("lostpointercapture", () => { drag = null; dropzone.classList.remove("panning"); });
image.addEventListener("load", imageLayout);
new ResizeObserver(imageLayout).observe(dropzone);
model.addEventListener("viewercontextlost", () => {
  if (view !== "model") return;
  viewerKey = null;
  const lostViewer = viewer;
  viewer = null;
  queueMicrotask(() => lostViewer?.dispose());
  void showView("poster");
  notice("WebGL was interrupted. Open 3D to try again.", true);
});
$("view-modes").addEventListener("click", (event) => {
  const next = event.target.closest("[data-view]")?.dataset.view;
  if (next && next !== view) void showView(next);
});
$("zoom-in").onclick = () => changeZoom(1.25);
$("zoom-out").onclick = () => changeZoom(.8);
$("zoom-fit").onclick = () => {
  if (view === "model") viewer?.fit();
  else {
    zoom = 1;
    panX = panY = 0;
    imageLayout();
  }
};
$("input-camera").onclick = () => viewer?.showInputView();
$("spin").onclick = () => {
  spinning = !spinning;
  $("spin").setAttribute("aria-pressed", String(spinning));
  viewer?.setSpin(spinning);
};
$("cancel-run").onclick = () => { if (selected?.id) void act(selected, "cancel"); };
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && ["queued", "running"].includes(selected?.state) && !document.querySelector("dialog[open], .confirm, .modal-backdrop")) void act(selected, "cancel");
});
$("history-toggle").onclick = () => showHistory($("history-toggle").getAttribute("aria-pressed") !== "true");
$("queue-tab").onclick = () => setPanel("queue");
$("history-tab").onclick = () => setPanel("history");
$("history-refresh").onclick = () => void refreshJobs();
$("load-more").onclick = async () => { await fetchJobs; historyLimit += 48; await refreshJobs(); };
$("analytics-open").onclick = () => {
  const {body} = UI.modal({title: "Job activity"});
  body.append(el("div", {class: "activity-metrics"},
    UI.stat("Queued", jobs.active.filter((job) => job.state === "queued").length),
    UI.stat("Running", jobs.active.filter((job) => job.state !== "queued").length),
    UI.stat("Finished", jobs.total)));
};
$("server-stop").onclick = async () => {
  if (!await UI.confirm(document.querySelector(".server-control"), {message: "Stop Xync-image-3d and its engine?", confirmLabel: "Stop", danger: true, popover: true})) return;
  try {
    await json("/shutdown", {method: "POST"});
    stopped = true;
    viewer?.setVisible(false);
    video.pause();
    $("server-stopped").hidden = false;
  } catch (error) { notice(error.message, true); }
};
$("server-reload").onclick = () => location.reload();

async function poll() {
  if (stopped) return;
  const state = await json("/status").catch(() => ({ready: false, message: "Local server unavailable"}));
  if (stopped) return;
  ready = state.ready;
  $("engine").textContent = state.message;
  $("engine-light").classList.toggle("ready", ready);
  updateRun();
  await refreshJobs();
  setTimeout(poll, jobs.active.length ? 750 : 2500);
}

const saved = store.get("3d.settings", {});
for (const name of numberFields.concat("seed")) if (saved[name] != null) form.elements[name].value = saved[name];
if (["synthetic", "real"].includes(saved.mode)) form.elements.mode.value = saved.mode;
form.elements.turntable.checked = Boolean(saved.turntable);
form.elements.clockwise.checked = Boolean(saved.clockwise);
settingsChanged();
showHistory(prefs.history !== false);
setPanel("history");
setInterval(tickClock, 500);
void poll();
