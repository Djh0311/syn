import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { MascotAttachAngle, MascotForm } from "../../shared/contracts/mascot";

interface TransformSnapshot {
  pos: THREE.Vector3;
  rot: THREE.Euler;
  scale: THREE.Vector3;
}

// All 4 forms align their contact base (ink puddle, cloak hem, bat claws) to world y ≈ -0.56
// (hoverboard floats ~3% above at -0.52), giving an exact 12.0% outer margin in all 4 rotations.
const FORM_OFFSET_Y: Record<MascotForm, number> = {
  ink: -0.22,
  hood: 0.02,
  hover: -0.24,
  bat: -0.44,
};

const FORM_SCALE: Record<MascotForm, number> = {
  ink: 1.05,
  hood: 0.96,
  hover: 0.98,
  bat: 0.84,
};

function buildStudioEnvMap(renderer: THREE.WebGLRenderer): THREE.Texture {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const envScene = new THREE.Scene();
  // Deep charcoal surround keeps obsidian ink & eyes genuinely jet-black with crisp toy highlights.
  envScene.background = new THREE.Color(0x0b0d12);

  const addPanel = (
    color: number,
    intensity: number,
    pos: [number, number, number],
    scale: [number, number, number],
    rot?: [number, number, number],
  ) => {
    const geo = new THREE.PlaneGeometry(1, 1);
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(color).multiplyScalar(intensity),
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(...pos);
    mesh.scale.set(...scale);
    if (rot) mesh.rotation.set(...rot);
    envScene.add(mesh);
  };

  addPanel(0xfff8f0, 2.2, [-4.2, 5.4, 5.0], [5.2, 4.2, 1], [0.55, 0.52, 0]);
  addPanel(0xddeaff, 1.4, [5.6, 2.6, 2.6], [2.0, 6.2, 1], [0, -Math.PI / 2.4, 0]);
  addPanel(0xfff9f2, 1.9, [1.5, 6.4, -3.8], [5.2, 2.4, 1], [Math.PI / 2.1, 0, 0]);
  addPanel(0xfff2e4, 0.35, [0, -6.0, 0], [10, 10, 1], [-Math.PI / 2, 0, 0]);

  const rt = pmrem.fromScene(envScene, 0.032);
  envScene.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      obj.geometry.dispose();
      if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
      else obj.material.dispose();
    }
  });
  pmrem.dispose();
  return rt.texture;
}

function buildOrbGlowTexture(): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const grad = ctx.createRadialGradient(32, 32, 2, 32, 32, 32);
  grad.addColorStop(0, "rgba(255, 232, 185, 0.98)");
  grad.addColorStop(0.32, "rgba(255, 114, 56, 0.78)");
  grad.addColorStop(0.68, "rgba(229, 77, 46, 0.28)");
  grad.addColorStop(1, "rgba(229, 77, 46, 0)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export interface MascotSceneController {
  setForm(form: MascotForm, animatePop?: boolean): void;
  setAttachAngle(angleDeg: MascotAttachAngle): void;
  setTucked(flag: boolean): void;
  setPatrolling(flag: boolean): void;
  setHovered(flag: boolean): void;
  setDropActive(flag: boolean): void;
  setCursorNdc(nx: number, ny: number): void;
  setCursorStyle(cursor: string): void;
  impulse(strength?: number): void;
  hitTest(clientX: number, clientY: number): boolean;
  resize(): void;
  dispose(): void;
}

export function createMascotScene3D(
  container: HTMLElement,
  opts: {
    initialForm: MascotForm;
    initialAttachAngle?: MascotAttachAngle;
    loadGlbBuffer: () => Promise<ArrayBuffer>;
    onReady?: () => void;
    onError?: (err: unknown) => void;
  },
): MascotSceneController {
  const renderer = new THREE.WebGLRenderer({
    alpha: true,
    antialias: true,
    powerPreference: "low-power",
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.06;
  renderer.domElement.style.width = "100%";
  renderer.domElement.style.height = "100%";
  renderer.domElement.style.display = "block";
  container.replaceChildren();
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const envMap = buildStudioEnvMap(renderer);
  scene.environment = envMap;

  const camera = new THREE.PerspectiveCamera(30, 1, 0.05, 40);
  camera.position.set(0, 0, 2.75);

  scene.add(new THREE.HemisphereLight(0xfffaf2, 0x262830, 0.86));
  const key = new THREE.DirectionalLight(0xfff8ee, 1.55);
  key.position.set(-2.4, 4.2, 4.0);
  scene.add(key);
  const fill = new THREE.DirectionalLight(0xe4eeff, 0.6);
  fill.position.set(3.4, 1.6, 2.2);
  scene.add(fill);
  const rim = new THREE.DirectionalLight(0xfff9f2, 0.95);
  rim.position.set(1.2, 3.6, -3.4);
  scene.add(rim);

  const root = new THREE.Group();
  scene.add(root);
  const modelHolder = new THREE.Group();
  root.add(modelHolder);

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();

  let disposed = false;
  let glbReady = false;
  let currentForm: MascotForm = opts.initialForm;
  const initAttachRad = ((opts.initialAttachAngle ?? 90) * Math.PI) / 180;
  let targetAttachRad = initAttachRad;
  let tucked = false;
  let patrolling = false;
  let hovered = false;
  let dropActive = false;
  let cursorNX = 0;
  let cursorNY = 0;
  let lastInteract = performance.now();

  let antAngleZ = 0;
  let antVelZ = 0;
  let antAngleX = 0;
  let antVelX = 0;
  let twitchTimer = 2.4;
  let tuckGlow = 0;
  let morphScale = 1;
  let morphVel = 0;
  let currentAttachRad = initAttachRad;
  let blinkTimer = 3.2;
  let rafId = 0;
  let paused = false;

  let formGroups: Partial<Record<MascotForm, THREE.Object3D | undefined>> = {};
  let refs: Record<string, THREE.Object3D | undefined> = {};
  const restPos: Record<string, TransformSnapshot> = {};
  let orbMat: THREE.MeshStandardMaterial | null = null;
  let orbHaloMat: THREE.SpriteMaterial | null = null;
  let orbHaloSprite: THREE.Sprite | null = null;
  let orbGlowTex: THREE.CanvasTexture | null = null;
  const orbBaseColor = new THREE.Color(0xe54d2e);
  const orbGlowColor = new THREE.Color(0xff7e47);
  const orbBaseEmissive = new THREE.Color(0x2c0702);
  const orbGlowEmissive = new THREE.Color(0xff541e);

  function applyFormVisibility(form: MascotForm, animatePop: boolean) {
    currentForm = form;
    if (glbReady) {
      for (const keyName of ["ink", "hood", "hover", "bat"] as const) {
        const g = formGroups[keyName];
        if (g) g.visible = keyName === form;
      }
      modelHolder.position.y = FORM_OFFSET_Y[form];
      modelHolder.scale.setScalar(FORM_SCALE[form]);
    }
    if (animatePop) {
      morphScale = 0.8;
      morphVel = 6.2;
      antVelZ += (Math.random() > 0.5 ? 1 : -1) * 4.8;
    }
    wake();
  }

  function wake() {
    lastInteract = performance.now();
    if (paused && !disposed) {
      paused = false;
      lastFrame = performance.now();
      rafId = requestAnimationFrame(tick);
    }
  }

  function resize() {
    if (disposed) return;
    const rect = container.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
    if (glbReady) renderer.render(scene, camera);
  }

  void opts
    .loadGlbBuffer()
    .then(
      (buf) =>
        new Promise<{ scene: THREE.Group }>((resolve, reject) => {
          const loader = new GLTFLoader();
          loader.parse(buf.slice(0), "", resolve, reject);
        }),
    )
    .then((gltf) => {
      if (disposed) return;
      const model = gltf.scene;
      modelHolder.add(model);
      const byName = (name: string) => model.getObjectByName(name) ?? undefined;
      formGroups = {
        ink: byName("Form_Ink"),
        hood: byName("Form_Hood"),
        hover: byName("Form_Hover"),
        bat: byName("Form_Bat"),
      };
      refs = {
        headPivot: byName("HeadPivot"),
        antennaPivot: byName("AntennaPivot"),
        eyesGroup: byName("EyesGroup"),
        inkDroop: byName("InkHangingDroop"),
        inkSpire: byName("InkReboundSpire"),
        cloakOuter: byName("CloakOuterBlack"),
        cloakInner: byName("CloakInnerRed"),
        wingPivotL: byName("BatWingPivotL"),
        wingPivotR: byName("BatWingPivotR"),
        hoverGroup: formGroups.hover,
      };
      for (const [k, obj] of Object.entries(refs)) {
        if (obj) {
          restPos[k] = {
            pos: obj.position.clone(),
            rot: obj.rotation.clone(),
            scale: obj.scale.clone(),
          };
        }
      }
      model.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const mat of mats) {
            if (!mat || !("envMapIntensity" in mat)) continue;
            const std = mat as THREE.MeshStandardMaterial;
            const name = (std.name || "").toLowerCase();
            if (name === "cloth" || name === "velvet") {
              std.envMapIntensity = 0.4;
            } else if (name === "ink") {
              std.color.setHex(0x050608);
              std.roughness = 0.08;
              std.metalness = 0.04;
              std.envMapIntensity = 0.58;
            } else if (name === "steel" || name === "coal") {
              std.envMapIntensity = 0.85;
            } else if (name === "ceramic" || name === "white") {
              std.envMapIntensity = 0.95;
            } else if (name === "orange" || name === "vent") {
              std.color.setHex(0xe54d2e);
              std.emissive.setHex(0x2c0702);
              std.emissiveIntensity = 0.3;
              std.envMapIntensity = 0.65;
            }
            std.needsUpdate = true;
          }
        }
      });

      const orbObj = byName("AntennaVermilionOrb");
      if (orbObj instanceof THREE.Mesh && !Array.isArray(orbObj.material)) {
        const cloned = (orbObj.material as THREE.MeshStandardMaterial).clone();
        cloned.color.copy(orbBaseColor);
        cloned.emissive.copy(orbBaseEmissive);
        cloned.emissiveIntensity = 0.3;
        orbObj.material = cloned;
        orbMat = cloned;

        orbGlowTex = buildOrbGlowTexture();
        if (orbGlowTex) {
          orbHaloMat = new THREE.SpriteMaterial({
            map: orbGlowTex,
            transparent: true,
            opacity: 0,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
          });
          orbHaloSprite = new THREE.Sprite(orbHaloMat);
          orbObj.geometry.computeBoundingBox();
          const center = new THREE.Vector3();
          orbObj.geometry.boundingBox?.getCenter(center);
          orbHaloSprite.position.copy(center);
          orbHaloSprite.scale.setScalar(0.24);
          orbHaloSprite.visible = false;
          orbObj.add(orbHaloSprite);
        }
      }
      glbReady = true;
      applyFormVisibility(currentForm, false);
      resize();
      opts.onReady?.();
    })
    .catch((err) => {
      if (!disposed) opts.onError?.(err);
    });

  let lastFrame = performance.now();

  function tick(now: number) {
    if (disposed) return;

    const pageHidden = document.visibilityState === "hidden";
    const idleMs = now - lastInteract;
    // Tier 3 power-save: pause RAF (0 FPS) when page hidden; run gentle 8 FPS beacon breathe when tucked.
    if (pageHidden) {
      paused = true;
      if (glbReady) renderer.render(scene, camera);
      return;
    }

    rafId = requestAnimationFrame(tick);

    const tuckedSleep = tucked && !hovered && !dropActive && idleMs > 1200;
    const active = hovered || dropActive || patrolling || idleMs < 3500;
    const minInterval = tuckedSleep ? 1000 / 8 : active ? 1000 / 60 : 1000 / 24;
    if (now - lastFrame < minInterval) return;

    const dt = Math.min(0.05, (now - lastFrame) / 1000);
    lastFrame = now;
    const t = now * 0.001;

    if (glbReady) {
      // Lively playful antenna spring: periodic curiosity twitches + juicy underdamped bounce
      twitchTimer -= dt;
      if (twitchTimer <= 0) {
        twitchTimer = 2.8 + Math.random() * 3.0;
        const dir = Math.random() > 0.5 ? 1 : -1;
        antVelZ += dir * (2.6 + Math.random() * 1.8);
        antVelX += (Math.random() - 0.5) * 1.8;
        lastInteract = now - 1800; // Brief 60fps window (~1.7s) for silky wobble
      }

      const stiffness = 46;
      const damping = 2.4;
      antVelZ += (-stiffness * antAngleZ - damping * antVelZ) * dt;
      antAngleZ += antVelZ * dt;
      antVelX += (-stiffness * antAngleX - damping * antVelX) * dt;
      antAngleX += antVelX * dt;

      const ant = refs.antennaPivot;
      const antRest = restPos.antennaPivot;
      if (ant && antRest) {
        const patrolBoost = patrolling ? 1.55 : hovered ? 1.3 : 1.0;
        const ambientZ = (Math.sin(t * 2.6) * 0.115 + Math.sin(t * 4.3 + 0.7) * 0.048) * patrolBoost;
        const ambientX = (Math.cos(t * 2.1) * 0.068 + Math.sin(t * 3.4) * 0.025) * patrolBoost;
        ant.rotation.z = antRest.rot.z + antAngleZ * 0.58 + ambientZ;
        ant.rotation.x = antRest.rot.x + antAngleX * 0.58 + ambientX;
      }

      // Beacon glow on the antenna orb when tucked against the screen edge so user spots it easily.
      const targetGlow = tucked ? 1 : 0;
      tuckGlow += (targetGlow - tuckGlow) * Math.min(1, dt * 6.5);
      if (orbMat) {
        const pulse = 0.5 + 0.5 * Math.sin(t * 2.4);
        orbMat.color.copy(orbBaseColor).lerp(orbGlowColor, tuckGlow * (0.75 + pulse * 0.25));
        orbMat.emissive.copy(orbBaseEmissive).lerp(orbGlowEmissive, tuckGlow);
        orbMat.emissiveIntensity = 0.3 + tuckGlow * (1.25 + pulse * 0.85);
      }
      if (orbHaloSprite && orbHaloMat) {
        const pulse = 0.5 + 0.5 * Math.sin(t * 2.4);
        orbHaloSprite.visible = tuckGlow > 0.02;
        orbHaloMat.opacity = tuckGlow * (0.62 + pulse * 0.34);
        orbHaloSprite.scale.setScalar(0.24 + pulse * 0.08);
      }

      const targetScale = dropActive ? 1.07 : hovered ? 1.03 : 1.0;
      morphVel += (-110 * (morphScale - targetScale) - 11 * morphVel) * dt;
      morphScale += morphVel * dt;
      root.scale.setScalar(morphScale);

      let deltaRad = targetAttachRad - currentAttachRad;
      while (deltaRad > Math.PI) deltaRad -= Math.PI * 2;
      while (deltaRad < -Math.PI) deltaRad += Math.PI * 2;
      currentAttachRad += deltaRad * Math.min(1, dt * 11);
      root.rotation.z = currentAttachRad;

      const patrolYaw = patrolling ? Math.sin(t * 3.0) * 0.14 : 0;
      const targetYaw = (hovered ? cursorNX * 0.34 : 0) + patrolYaw;
      const targetPitch = hovered ? cursorNY * 0.2 : 0;
      root.rotation.y += (targetYaw - root.rotation.y) * Math.min(1, dt * 8);
      root.rotation.x += (targetPitch - root.rotation.x) * Math.min(1, dt * 8);
      // Keep base/puddle/claws planted flush on the docked edge; gently float only the head.
      root.position.y = 0;
      if (refs.headPivot && restPos.headPivot) {
        refs.headPivot.position.y = restPos.headPivot.pos.y + Math.sin(t * 2.1) * 0.022;
      }

      blinkTimer -= dt;
      if (blinkTimer <= 0) blinkTimer = 3.2 + Math.random() * 2.8;
      const blinkScale = blinkTimer < 0.14 ? Math.max(0.12, Math.abs(blinkTimer - 0.07) / 0.07) : 1;
      if (refs.eyesGroup && restPos.eyesGroup) {
        refs.eyesGroup.scale.y = restPos.eyesGroup.scale.y * blinkScale;
      }

      if (currentForm === "ink") {
        const breathe = Math.sin(t * 2.1);
        if (refs.inkDroop && restPos.inkDroop) {
          refs.inkDroop.scale.y = restPos.inkDroop.scale.y * (1 + breathe * 0.045);
        }
        if (refs.inkSpire && restPos.inkSpire) {
          refs.inkSpire.scale.y = restPos.inkSpire.scale.y * (1 - breathe * 0.08);
        }
      } else if (currentForm === "hood") {
        const sway = Math.sin(t * 1.8) * 0.032;
        if (refs.cloakOuter && restPos.cloakOuter) refs.cloakOuter.rotation.z = restPos.cloakOuter.rot.z + sway;
        if (refs.cloakInner && restPos.cloakInner) refs.cloakInner.rotation.z = restPos.cloakInner.rot.z + sway;
      } else if (currentForm === "hover" && refs.hoverGroup && restPos.hoverGroup) {
        refs.hoverGroup.position.y = restPos.hoverGroup.pos.y + Math.sin(t * 3.1 + 0.8) * 0.022;
        refs.hoverGroup.rotation.z = restPos.hoverGroup.rot.z + Math.sin(t * 1.9) * 0.04;
      } else if (currentForm === "bat") {
        const flap = Math.sin(t * (patrolling || dropActive ? 8.5 : 5.8)) * 0.28;
        if (refs.wingPivotL && restPos.wingPivotL) {
          refs.wingPivotL.rotation.y = restPos.wingPivotL.rot.y + flap;
          refs.wingPivotL.rotation.z = restPos.wingPivotL.rot.z + flap * 0.18;
        }
        if (refs.wingPivotR && restPos.wingPivotR) {
          refs.wingPivotR.rotation.y = restPos.wingPivotR.rot.y - flap;
          refs.wingPivotR.rotation.z = restPos.wingPivotR.rot.z - flap * 0.18;
        }
      }
    }

    renderer.render(scene, camera);
  }

  const onVisibility = () => {
    if (document.visibilityState === "visible") wake();
  };
  document.addEventListener("visibilitychange", onVisibility);

  resize();
  rafId = requestAnimationFrame(tick);

  return {
    setForm(form, animatePop = true) {
      if (form !== currentForm || !glbReady) applyFormVisibility(form, animatePop);
    },
    setAttachAngle(angleDeg) {
      const nextRad = (angleDeg * Math.PI) / 180;
      if (!glbReady) {
        currentAttachRad = nextRad;
        targetAttachRad = nextRad;
        root.rotation.z = nextRad;
        return;
      }
      if (Math.abs(nextRad - targetAttachRad) > 0.001) {
        targetAttachRad = nextRad;
        wake();
      }
    },
    setTucked(flag) {
      if (flag !== tucked) {
        tucked = flag;
        wake();
      }
    },
    setPatrolling(flag) {
      if (flag !== patrolling) {
        patrolling = flag;
        if (flag) wake();
      }
    },
    setHovered(flag) {
      if (flag !== hovered) {
        hovered = flag;
        if (flag) {
          antVelZ += (Math.random() > 0.5 ? 1 : -1) * 3.4;
          antVelX += 1.2;
        }
        wake();
      }
    },
    setDropActive(flag) {
      if (flag !== dropActive) {
        dropActive = flag;
        if (flag) {
          antVelZ += 5.2;
          wake();
        }
      }
    },
    setCursorNdc(nx, ny) {
      const dx = nx - cursorNX;
      const dy = ny - cursorNY;
      if (hovered && (Math.abs(dx) > 0.015 || Math.abs(dy) > 0.015)) {
        antVelZ += Math.max(-2.2, Math.min(2.2, -dx * 4.5));
        antVelX += Math.max(-1.6, Math.min(1.6, dy * 3.2));
      }
      cursorNX = nx;
      cursorNY = ny;
      wake();
    },
    setCursorStyle(cursor) {
      renderer.domElement.style.cursor = cursor;
    },
    impulse(strength = 6.2) {
      antVelZ += (Math.random() > 0.5 ? 1 : -1) * strength;
      antVelX += (Math.random() - 0.5) * strength * 0.5;
      morphScale = 0.88;
      morphVel = 4.6;
      wake();
    },
    hitTest(clientX, clientY) {
      if (!glbReady || disposed) return false;
      const rect = renderer.domElement.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const targets: THREE.Object3D[] = [];
      modelHolder.traverse((obj) => {
        if (obj instanceof THREE.Mesh && obj.visible) {
          let cur: THREE.Object3D | null = obj;
          while (cur && cur !== modelHolder) {
            if (!cur.visible) return;
            cur = cur.parent;
          }
          targets.push(obj);
        }
      });
      return raycaster.intersectObjects(targets, false).length > 0;
    },
    resize,
    dispose() {
      disposed = true;
      cancelAnimationFrame(rafId);
      document.removeEventListener("visibilitychange", onVisibility);
      scene.traverse((obj) => {
        if (obj instanceof THREE.Mesh || obj instanceof THREE.Sprite) {
          if (obj instanceof THREE.Mesh) obj.geometry?.dispose();
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const m of mats) {
            if (!m) continue;
            for (const val of Object.values(m)) {
              if (val && typeof val === "object" && "isTexture" in val && typeof (val as THREE.Texture).dispose === "function") {
                (val as THREE.Texture).dispose();
              }
            }
            m.dispose();
          }
        }
      });
      orbGlowTex?.dispose();
      envMap.dispose();
      renderer.dispose();
      renderer.forceContextLoss?.();
      container.replaceChildren();
    },
  };
}
