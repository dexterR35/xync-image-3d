import * as THREE from "three";
import {OrbitControls} from "three/addons/controls/OrbitControls.js";
import {SparkRenderer, SplatMesh} from "@sparkjsdev/spark";

export class SplatViewer {
  constructor(container) {
    this.container = container;
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(42, 1, .003, 5000);
    this.renderer = new THREE.WebGLRenderer({alpha: true, antialias: false});
    try {
      this.spark = new SparkRenderer({renderer: this.renderer, sortRadial: false, enableLod: false});
      this.scene.add(this.spark);
      this.canvas = this.renderer.domElement;
      this.canvas.tabIndex = 0;
      this.canvas.setAttribute("aria-label", "3D canvas · drag to orbit, right-drag to pan, scroll to zoom");
      this.controls = new OrbitControls(this.camera, this.canvas);
      this.controls.enableDamping = true;
      this.controls.autoRotateSpeed = .9;
      this.canvas.addEventListener("keydown", (event) => this.onKeydown(event));
      this.canvas.addEventListener("webglcontextlost", (event) => {
        event.preventDefault();
        this.setVisible(false);
        this.container.dispatchEvent(new Event("viewercontextlost"));
      });
      this.observer = new ResizeObserver(() => this.resize());
      this.observer.observe(container);
      container.append(this.canvas);
    } catch (error) {
      this.renderer.dispose();
      throw error;
    }
  }

  resize() {
    const {clientWidth: width, clientHeight: height} = this.container;
    if (!width || !height) return;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  async load(url, inputCamera) {
    const generation = this.generation = (this.generation || 0) + 1;
    this.clearModel();
    const mesh = new SplatMesh({url, fileName: "model.ply", raycastable: false, lod: false});
    try {
      await mesh.initialized;
      if (generation !== this.generation) {
        mesh.dispose();
        return false;
      }
      // ComfyUI exports its PLY frame with Y and Z opposite to the Three.js camera frame.
      mesh.rotation.x = Math.PI;
      mesh.updateMatrix();
      const bounds = mesh.getBoundingBox(true).applyMatrix4(mesh.matrix);
      this.center = bounds.getCenter(new THREE.Vector3());
      this.radius = Math.max(.05, bounds.getBoundingSphere(new THREE.Sphere()).radius);
      if (!Number.isFinite(this.radius) || !this.center.toArray().every(Number.isFinite)) {
        throw new Error("The PLY contains no visible Gaussians.");
      }
      this.mesh = mesh;
      this.inputCamera = inputCamera;
      this.scene.add(mesh);
      this.fit();
      return true;
    } catch (error) {
      mesh.dispose();
      if (this.mesh === mesh) this.mesh = null;
      throw error;
    }
  }

  clearModel() {
    if (!this.mesh) return;
    this.scene.remove(this.mesh);
    this.mesh.dispose();
    this.mesh = null;
  }

  setVisible(visible) {
    this.resize();
    this.renderer.setAnimationLoop(visible ? (time) => {
      const dt = this.lastFrame == null ? 0 : Math.min(.05, (time - this.lastFrame) / 1000);
      this.lastFrame = time;
      this.controls.update(dt);
      this.renderer.render(this.scene, this.camera);
    } : null);
    this.lastFrame = null;
  }

  fit() {
    if (!this.mesh) return;
    this.camera.fov = 42;
    const halfVertical = THREE.MathUtils.degToRad(this.camera.fov / 2);
    const halfHorizontal = Math.atan(Math.tan(halfVertical) * this.camera.aspect);
    const distance = this.radius * 1.08 / Math.sin(Math.min(halfVertical, halfHorizontal));
    this.controls.target.copy(this.center);
    this.controls.minDistance = this.radius * .15;
    this.controls.maxDistance = Math.max(distance * 12, 1250);
    const facing = this.inputCamera?.position;
    const direction = facing ? new THREE.Vector3(facing.x, facing.y, facing.z) : new THREE.Vector3(.5, .25, 1);
    this.camera.position.copy(this.center).addScaledVector(direction.normalize(), distance);
    this.camera.updateProjectionMatrix();
    this.controls.update();
  }

  showInputView() {
    const view = this.inputCamera;
    if (!view?.position || !view.target || !view.fov) return;
    this.controls.target.set(view.target.x, view.target.y, view.target.z);
    this.camera.position.set(view.position.x, view.position.y, view.position.z);
    this.camera.fov = view.fov;
    this.camera.updateProjectionMatrix();
    this.controls.update();
  }

  zoom(factor) {
    const offset = this.camera.position.clone().sub(this.controls.target);
    const distance = THREE.MathUtils.clamp(offset.length() / factor, this.controls.minDistance, this.controls.maxDistance);
    this.camera.position.copy(this.controls.target).add(offset.setLength(distance));
    this.controls.update();
  }

  setSpin(value) {
    this.controls.autoRotate = value;
  }

  onKeydown(event) {
    const deltas = {ArrowLeft: [-.14, 0], ArrowRight: [.14, 0], ArrowUp: [0, -.14], ArrowDown: [0, .14]};
    const delta = deltas[event.key];
    if (!delta || !this.mesh) return;
    event.preventDefault();
    const offset = this.camera.position.clone().sub(this.controls.target);
    const position = new THREE.Spherical().setFromVector3(offset);
    position.theta += delta[0];
    position.phi += delta[1];
    this.camera.position.copy(this.controls.target).add(offset.setFromSpherical(position.makeSafe()));
    this.controls.update();
  }

  dispose() {
    this.generation = (this.generation || 0) + 1;
    this.setVisible(false);
    this.observer.disconnect();
    this.controls.dispose();
    this.clearModel();
    this.spark.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.canvas.remove();
  }
}
