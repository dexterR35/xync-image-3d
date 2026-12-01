from copy import deepcopy
import json
from pathlib import Path

TEMPLATE = json.loads((Path(__file__).parent / "workflows" / "xync-image-3d-api.json").read_text(encoding="utf-8"))
DENSITIES = (65536, 131072, 262144, 524288, 1048576)


def make_workflow(job):
    s = job["settings"]
    prefix = job["id"] + "/"
    graph = deepcopy(TEMPLATE)
    graph["source"]["inputs"]["image"] = job["source"] + ".png"
    preprocess = graph["preprocess"]["inputs"]
    preprocess["mode"] = s["mode"]
    if job["alpha"]:
        del preprocess["bg_removal_model"], graph["background"]
        preprocess["mask"] = ["alpha", 0]
        graph["alpha"] = {"class_type": "InvertMask", "inputs": {"mask": ["source", 1]}}
    graph["sample"]["inputs"].update(seed=s["seed"], steps=s["steps"], cfg=s["guidance"])
    if s["shift"] != 3:
        graph["shift"] = {"class_type": "ModelSamplingSD3", "inputs": {"model": ["idol", 0], "shift": s["shift"]}}
        graph["sample"]["inputs"]["model"] = ["shift", 0]
    graph["decode"]["inputs"].update(num_gaussians=s["density"], seed=s["seed"])
    graph["prune"]["inputs"]["min_opacity"] = s["opacity"]
    for node, name in (("save_input", "prepared"), ("save_poster", "preview"), ("save_splat", "model")):
        graph[node]["inputs"]["filename_prefix"] = prefix + name
    if s["turntable"]:
        orbit = graph["orbit"]["inputs"]
        orbit.update(width=s["resolution"], height=s["resolution"], frames=s["seconds"] * 24)
        if s["clockwise"]:
            orbit["frames"] *= -1
        graph["save_video"]["inputs"]["filename_prefix"] = prefix + "turntable"
    else:
        for node in ("orbit", "video", "save_video"):
            del graph[node]
    return graph
