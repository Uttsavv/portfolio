// The 3D world behind the page: four scenes along one camera path, driven by scroll.
// Models are made in Blender (see /blender) and loaded as meshopt-compressed GLBs.
import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { projectProgress, sceneT, STACK } from '../scroll';

type WorldData = { models: string; v?: string; years: string[]; projects: string[] };

const BG = 0x0a0d14;
const SKY = 0x5ab9fc;
const WX = 34, PX = 68, CX = 102; // x of each scene along the path

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const ease = (v: number) => (v < 0.5 ? 4 * v * v * v : 1 - Math.pow(-2 * v + 2, 3) / 2);
const smoother = (v: number) => v * v * v * (v * (v * 6 - 15) + 10);
const softSpring = (v: number) => (v <= 0 ? 0 : v >= 1 ? 1 : 1 + 1.5 * (v - 1) ** 3 + 0.5 * (v - 1) ** 2); // eases up, the slightest settle at the end
const spring = (v: number) => (v <= 0 ? 0 : v >= 1 ? 1 : 1 - Math.exp(-6 * v) * Math.cos(9 * v)); // a little overshoot

export async function start() {
  const data: WorldData = JSON.parse(document.getElementById('world-data')!.textContent!);
  const canvas = document.getElementById('world') as HTMLCanvasElement;
  const reduceQ = matchMedia('(prefers-reduced-motion: reduce)');
  let reduce = reduceQ.matches;
  reduceQ.addEventListener('change', () => (reduce = reduceQ.matches));

  // MSAA everywhere; a pixel budget and adaptive resolution keep it smooth (the page only draws when something changes)
  const small = innerWidth <= 860;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, stencil: false, powerPreference: 'high-performance' });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false; // shadows are re-drawn only when something that casts one moves
  renderer.setClearColor(BG, 1);

  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(BG, 20, 52);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.35;
  const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 200);

  /* ---------- light ---------- */
  scene.add(new THREE.HemisphereLight(0xc9d6e8, BG, 0.55));
  const key = new THREE.DirectionalLight(0xdfeaff, 2.2);
  key.castShadow = true;
  key.shadow.radius = 3;
  key.shadow.mapSize.set(2048, 2048); // cached, so a sharp map costs little
  Object.assign(key.shadow.camera, { left: -11, right: 11, top: 11, bottom: -11, near: 1, far: 60 });
  key.shadow.bias = -0.0008; // with the light now behind and above (the moon), surfaces facing the camera sit near grazing: a firmer bias keeps them free of shadow acne
  key.shadow.normalBias = 0.035;
  const rim = new THREE.DirectionalLight(SKY, 2.2); // as in the mock: the blue pool on the floor is the mood
  // Delhi: a soft front fill, so the faces stay readable while the moon behind casts the shadows
  const fill = new THREE.DirectionalLight(0xdfeaff, 0);
  scene.add(key, key.target, rim, rim.target, fill, fill.target);

  /* ---------- materials: the Blender material names map onto tuned three.js materials ---------- */
  const std = (color: number, roughness: number, metalness = 0.06, extra: THREE.MeshStandardMaterialParameters = {}) =>
    new THREE.MeshStandardMaterial({ color, roughness, metalness, envMapIntensity: 0.45, ...extra });
  const MATS: Record<string, THREE.Material> = {
    clay: std(0xb9cde6, 0.5),
    clay2: std(0x7f98b8, 0.55),
    clayDark: std(0x5d7393, 0.55),
    marble: std(0xd9e5f3, 0.42, 0.04),
    graphite: std(0x1b2131, 0.38, 0.35),
    steel: std(0x8a95a8, 0.28, 0.85),
    glow: std(SKY, 0.4, 0, { emissive: SKY, emissiveIntensity: 1.5 }),
    blue: std(0x2a6fb8, 0.35, 0.2, { emissive: SKY, emissiveIntensity: 0.16 }),
    // see-through without transmission, which would render the whole scene a second time every frame
    glass: std(0xdfeaf7, 0.08, 0, { transparent: true, opacity: 0.32, envMapIntensity: 1.2, depthWrite: false }),
    paper: std(0xd6e4f5, 0.62, 0, { side: THREE.DoubleSide }),
    paperShade: std(0xa9bdd8, 0.6, 0, { side: THREE.DoubleSide }),
    ink: std(0x2a3346, 0.5, 0),
    rubber: std(0x2b3447, 0.7, 0),
  };
  const glowMat = MATS.glow as THREE.MeshStandardMaterial;
  function dress(root: THREE.Object3D) {
    root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      const swap = (mat: THREE.Material) => MATS[mat.name.replace(/\.\d+$/, '')] ?? mat;
      m.material = Array.isArray(m.material) ? m.material.map(swap) : swap(m.material);
      m.castShadow = true;
      m.receiveShadow = true;
      if (m.material === MATS.glass) m.castShadow = false;
    });
    return root;
  }

  /* ---------- floor: satin, so the sky-blue rim light pools softly under each scene (the scrim keeps it off the text) ---------- */
  const floorMat = new THREE.MeshStandardMaterial({ color: 0x080b12, roughness: 0.78, metalness: 0, envMapIntensity: 0.45 });
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(900, 900), floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.position.x = 50;
  floor.receiveShadow = true;
  scene.add(floor);

  /* ---------- loading ---------- */
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const load = (name: string) => loader.loadAsync(data.models + name + '.glb' + (data.v ? '?v=' + data.v : '')).then((g: GLTF) => dress(g.scene));
  const node = (root: THREE.Object3D, name: string) => {
    const o = root.getObjectByName(name);
    if (!o) throw new Error('missing node ' + name);
    return o;
  };

  /* ---------- scene 0: Delhi (pop-up pieces stand up on load) ---------- */
  const delhiRoot = await load('delhi');
  const pops: { pivot: THREE.Group; hinge: THREE.Group; axis: THREE.Vector3; spins: boolean; delay: number; base: THREE.Vector3; hit: number; th: number; om: number; ph: number; yaw0: number; drives: boolean }[] = [];
  // hinge: a group sitting on the ground at the piece's bottom back edge, the only thing a tap rotates; th/om: how far it has toppled (rad) and how fast;
  // ph: 0 standing, 1 falling, 2 lying flat, 3 springing back; hit: when it landed flat (s)
  const delhi = new THREE.Group();
  scene.add(delhi);
  [...delhiRoot.children].forEach((child) => {
    // each piece falls into open ground, in the plane that suits it, never into a neighbour:
    // the Qutub tips back-left along its own shadow (so it stays on screen), the auto sideways to the left,
    // the gateways, tombs and the cart backwards; the lotus spins instead
    const FALL: Record<string, [number, number]> = { qutub: [-0.35, -0.94], auto: [-1, 0], jamaMasjid: [0, -1], indiaGate: [0, -1], humayun: [0, -1], chaat: [0, -1] };
    const round = child.name === 'qutub'; // a round base: its edge faces every way, so it can fall in any direction
    const spins = child.name === 'lotus';
    const [dx, dz] = FALL[child.name] ?? [0, -1];
    // its hinge is a whole bottom edge of its own footprint, in its own (yawed) frame, so that edge stays flat on the
    // ground as it falls: measure it unrotated, pick the side facing closest to that direction, then turn it back
    const pos = child.position.clone(), q = child.quaternion.clone();
    child.position.set(0, 0, 0); child.quaternion.identity();
    child.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(child);
    child.position.copy(pos); child.quaternion.copy(q);
    const local = new THREE.Vector3(dx, 0, dz).applyQuaternion(q.clone().invert());
    const side = round ? local.clone().normalize() : Math.abs(local.x) > Math.abs(local.z) ? new THREE.Vector3(Math.sign(local.x), 0, 0) : new THREE.Vector3(0, 0, Math.sign(local.z));
    // the footprint is what actually touches the ground: only the vertices near the bottom count, so an umbrella,
    // a handle or a canopy that overhangs the base can't put the hinge out in mid-air
    const foot = new THREE.Box3(), v = new THREE.Vector3(), floorY = box.min.y + (box.max.y - box.min.y) * 0.08;
    child.updateMatrixWorld(true);
    child.position.set(0, 0, 0); child.quaternion.identity(); child.updateMatrixWorld(true);
    child.traverse((o) => {
      const m = o as THREE.Mesh;
      const pa = m.isMesh ? (m.geometry.getAttribute('position') as THREE.BufferAttribute) : null;
      if (!pa) return;
      for (let i = 0; i < pa.count; i++) {
        v.fromBufferAttribute(pa, i).applyMatrix4(m.matrixWorld);
        if (v.y <= floorY) foot.expandByPoint(v);
      }
    });
    child.position.copy(pos); child.quaternion.copy(q);
    if (foot.isEmpty()) foot.copy(box);
    const c = foot.getCenter(new THREE.Vector3()), hs = foot.getSize(new THREE.Vector3()).multiplyScalar(0.5);
    if (round) hs.x = hs.z = Math.max(hs.x, hs.z) * 0.92; // the base's rim, not the box corner
    const edge = spins ? new THREE.Vector3(c.x, box.min.y, c.z).applyQuaternion(q) : new THREE.Vector3(c.x + side.x * hs.x, box.min.y, c.z + side.z * hs.z).applyQuaternion(q);
    const axis = spins ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 1, 0).cross(side).applyQuaternion(q).normalize(); // up × side tips the top that way
    // pivot (load-in unfold + spread) > hinge (on that edge; topples) > inner (undoes the offset) > the piece
    const pivot = new THREE.Group(), hinge = new THREE.Group(), inner = new THREE.Group();
    pivot.position.copy(child.position);
    child.position.set(0, 0, 0);
    hinge.position.copy(edge);
    inner.position.copy(edge).negate();
    inner.add(child);
    hinge.add(inner);
    pivot.add(hinge);
    delhi.add(pivot);
    const n = child.name;
    const delay = n === 'jamaMasjid' ? 0 : n === 'qutub' ? 0.1 : n === 'indiaGate' ? 0.25 : 0.02 * Number(n.replace(/\D/g, '') || 0);
    // the auto's nose points along its own +z (Blender -y); its heading on the ground is that, turned by its yaw
    const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
    pops.push({ pivot, hinge, axis, spins, delay, base: pivot.position.clone(), hit: -1, th: 0, om: 0, ph: 0, yaw0: Math.atan2(fwd.x, fwd.z), drives: n === 'auto' });
  });
  // the one glow: a bright sky-blue moon with a soft halo
  const moonMat = glowMat.clone(); moonMat.fog = false; // the moon stays bright through the night haze
  const moon = new THREE.Mesh(new THREE.SphereGeometry(1.15, 32, 16), moonMat);
  moon.position.set(3.2, 8.4, -9.5);
  const haloTex = (() => {
    const c = document.createElement('canvas'); c.width = c.height = 256;
    const g = c.getContext('2d')!;
    const r = g.createRadialGradient(128, 128, 0, 128, 128, 128);
    r.addColorStop(0, 'rgba(90,185,252,.55)'); r.addColorStop(0.35, 'rgba(90,185,252,.18)'); r.addColorStop(1, 'rgba(90,185,252,0)');
    g.fillStyle = r; g.fillRect(0, 0, 256, 256);
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
  })();
  const halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: haloTex, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false }));
  halo.scale.setScalar(7.5);
  halo.position.copy(moon.position).add(new THREE.Vector3(0, 0, -0.5));
  delhi.add(halo);
  delhi.add(moon);

  /* ---------- camera path: one key per section ---------- */
  const KEYS = [
    { p: [7.6, 4.1, 17.0], l: [3.3, 2.8, 0], off: 0.19 },
    { p: [WX + 7.5, 5.6, 20.5], l: [WX + 0.6, 1.7, 0.3], off: 0.24 },
    { p: [PX + 2.6, 3.4, 10.8], l: [PX, 2.4, 0], off: 0.13 },
    { p: [CX + 5, 5.2, 14.5], l: [CX + 0.6, 2.2, 0], off: 0.26 },
  ];
  // how much each scene needs to pull back on a phone for a given free band (bigger = further away)
  const PH_FOG = [1.0, 1.75]; // phone hero fog, as multiples of the camera's distance to Delhi
  const FIT_W = 1.1; // desktop: how wide the Delhi row is, relative to the free space (bigger = smaller row)
  // the auto's lap, as ground offsets (x, z) from where it parks; it leaves along its nose and comes back in from behind it
  const DRIVE_S = 6.5;
  const DRIVE_PATH: [number, number][] = [[0, 0], [-0.55, 0.95], [0.5, 2.0], [3.4, 2.4], [6.0, 2.05], [6.9, 1.1], [5.9, 0.35], [3.4, 0.6], [1.5, -0.15], [0.55, -0.95], [0.0, 0.0]];
  let driveCurve: THREE.CatmullRomCurve3 | null = null, driveFor: unknown = null, spreadNow = 1.3;
  const PHONE_FIT = [1.26, 0.62, 0.62, 0.66];
  const HERO_Z = 0.85, HERO_W = 1.08, MOON_K = 0.9, MOON_Y = 9.6;
  const camCurve = new THREE.CatmullRomCurve3(KEYS.map((k) => new THREE.Vector3(...k.p)), false, 'centripetal');
  const lookCurve = new THREE.CatmullRomCurve3(KEYS.map((k) => new THREE.Vector3(...k.l)), false, 'centripetal');
  const sections = [...document.querySelectorAll<HTMLElement>('.scene')];
  const projEl = document.getElementById('projects')!;

  /* ---------- sizing ---------- */
  let W = 0, H = 0, phone = false, quality = 1;
  const BUDGET = small ? 2.2e6 : 3.2e6; // most pixels we ever draw per frame
  function applyRes() {
    const cap = Math.min(devicePixelRatio, 2, Math.sqrt(BUDGET / (W * H)));
    renderer.setPixelRatio(Math.max(1, cap * quality));
    renderer.setSize(W, H, false);
    dirty = true;
  }
  function resize() {
    // mobile browsers fire resize as their toolbars slide while scrolling; only a real change re-allocates the canvas
    if (innerWidth === W && Math.abs(innerHeight - H) < 160) return;
    W = innerWidth;
    H = innerHeight;
    phone = matchMedia(STACK).matches;
    // wide screens have room: the Delhi landmarks stand further apart
    const spread = 1.3;
    spreadNow = spread;
    for (const p of pops) p.pivot.position.set(p.base.x * spread, p.base.y, p.base.z * spread);
    // phones: a larger moon set higher, so it fills the sky between the nav and the landmarks
    moon.scale.setScalar(phone ? MOON_K : 1);
    moon.position.y = phone && H >= 760 ? MOON_Y : 8.4; // short phones keep it lower, clear of the nav
    halo.scale.setScalar(7.5 * (phone ? MOON_K : 1)); // the original glow, sized with the moon
    halo.position.y = moon.position.y;
    applyRes();
    camera.aspect = W / H;
    camera.fov = phone ? 46 : 34;
    camera.updateProjectionMatrix();
  }
  let dirty = true;
  addEventListener('resize', resize);
  resize();

  /* ---------- the later scenes load after the hero is on screen ---------- */
  type Block = { g: THREE.Group; h: number; label: THREE.Mesh };
  let blocks: Block[] = [];
  let flag: THREE.Object3D | null = null, cloth: THREE.Mesh | null = null, clothBase: Float32Array | null = null;
  let floaters: { g: THREE.Group; i: number; size: number }[] = [];
  let cursor: THREE.Object3D | null = null;
  let flap: THREE.Object3D | null = null, letter: THREE.Object3D | null = null, plane: THREE.Object3D | null = null;
  let trail: THREE.Line | null = null, trailPts: Float32Array | null = null;
  const planePath = new THREE.CatmullRomCurve3([[-0.2, 0.6, 0.4], [-1.5, 2.2, 1.5], [1.2, 3.6, 1], [3.5, 4.6, -1.5], [1, 5.6, -3.5], [-3, 4.6, -2]].map((p) => new THREE.Vector3(...p)));

  function label(text: string, dark: boolean) {
    const c = document.createElement('canvas');
    c.width = 512; c.height = 256;
    const g = c.getContext('2d')!;
    g.fillStyle = dark ? '#2a3346' : '#ffffff';
    g.font = '700 150px Geist, system-ui, sans-serif';
    g.textBaseline = 'middle';
    g.fillText(text, 34, 134);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return new THREE.MeshBasicMaterial({ map: t, transparent: true, toneMapped: false, depthWrite: false });
  }

  async function loadRest() {
    const [career, projects, contact] = await Promise.all([load('career'), load('projects'), load('contact')]);

    // experience: one stack of slabs per job, oldest on the left, taller each year
    const work = new THREE.Group();
    work.position.x = WX;
    scene.add(work);
    const blockSrc = node(career, 'block'), blockNow = node(career, 'blockNow');
    const n = data.years.length;
    data.years.forEach((yr, i) => {
      const isNow = yr === 'Now';
      const h = 1.5 + (n > 1 ? (1.7 * i) / (n - 1) : 0);
      const g = new THREE.Group();
      const span = Math.min(3.1, 9 / Math.max(1, n));
      g.position.set((i - (n - 1) / 2) * span, 0, 1.4 - i * (2.8 / Math.max(1, n - 1)));
      // one smooth block whose rounded top sits at h; the rest of it waits below the floor
      const b = (isNow ? blockNow : blockSrc).clone();
      b.position.set(0, h, 0);
      g.add(b);
      const lab = new THREE.Mesh(new THREE.PlaneGeometry(1.9, 0.95), label(yr, !isNow));
      lab.position.set(-0.05, h - 0.55, 1.155);
      g.add(lab);
      work.add(g);
      blocks.push({ g, h, label: lab });
    });
    document.fonts.ready.then(() => blocks.forEach((b, i) => {
      (b.label.material as THREE.MeshBasicMaterial).dispose();
      b.label.material = label(data.years[i], data.years[i] !== 'Now');
    }));
    const pole = node(career, 'flagPole');
    cloth = node(career, 'flagCloth') as THREE.Mesh;
    flag = new THREE.Group();
    pole.position.set(0, 0, 0);
    cloth.position.set(0, 0, 0);
    flag.add(pole, cloth);
    clothBase = (cloth.geometry.attributes.position.array as Float32Array).slice();
    // meshopt quantization may give an integer attribute; make it plain floats so we can wave it
    const pos = cloth.geometry.attributes.position as THREE.BufferAttribute;
    const plain = new Float32Array(pos.count * 3);
    for (let k = 0; k < pos.count; k++) { plain[k * 3] = pos.getX(k); plain[k * 3 + 1] = pos.getY(k); plain[k * 3 + 2] = pos.getZ(k); }
    cloth.geometry = cloth.geometry.clone();
    cloth.geometry.setAttribute('position', new THREE.BufferAttribute(plain, 3));
    clothBase = plain.slice();
    const top = blocks[blocks.length - 1];
    flag.position.set(0.7, top.h, 0);
    top.g.add(flag);

    // projects: one object per project, in data order
    const proj = new THREE.Group();
    proj.position.x = PX;
    scene.add(proj);
    const SIZES: Record<string, number> = { handheld: 1.6, kanban: 1.3, jar: 1.6, terminal: 1.25 };
    data.projects.forEach((m, i) => {
      const src = node(projects, m);
      const obj = src.clone();
      obj.position.set(0, 0, 0);
      const g = new THREE.Group();
      g.add(obj);
      g.visible = false;
      proj.add(g);
      floaters.push({ g, i, size: SIZES[m] ?? 1.2 });
      if (m === 'terminal') cursor = obj.getObjectByName('cursor') ?? null;
    });

    // contact: envelope, flap, letter and a paper plane with a dashed trail
    const cont = new THREE.Group();
    cont.position.set(CX, 0, 0.6);
    scene.add(cont);
    const env = node(contact, 'envelope');
    flap = node(contact, 'flap');
    letter = node(contact, 'letter');
    plane = node(contact, 'plane');
    env.position.set(0, 0, 0);
    flap.position.set(0, 0.205, -1.15);
    cont.add(env, flap, letter);
    plane.position.set(0, 0, 0);
    const planeHolder = new THREE.Group();
    plane.rotation.set(0, Math.PI, 0); // Blender nose is +Y (-Z here); lookAt wants +Z
    planeHolder.add(plane);
    planeHolder.scale.setScalar(0.8);
    planeHolder.visible = false;
    cont.add(planeHolder);
    plane = planeHolder;
    trailPts = new Float32Array(60 * 3);
    const tg = new THREE.BufferGeometry();
    tg.setAttribute('position', new THREE.BufferAttribute(trailPts, 3));
    trail = new THREE.Line(tg, new THREE.LineDashedMaterial({ color: SKY, dashSize: 0.12, gapSize: 0.12, transparent: true, opacity: 0.75 }));
    trail.visible = false;
    trail.frustumCulled = false;
    cont.add(trail);
    // things that move on their own don't cast shadows, so the shadow map can stay cached while they do
    for (const o of [...floaters.map((f) => f.g), cloth, plane, letter, trail]) o?.traverse((m) => (m.castShadow = false));
    // compile every material now, so the first scroll into a scene doesn't stall
    const hidden: THREE.Object3D[] = [];
    scene.traverse((o) => { if (!o.visible) { hidden.push(o); o.visible = true; } });
    try { renderer.compile(scene, camera); } catch { /* compiling early is only an optimisation */ }
    hidden.forEach((o) => (o.visible = false));
    dirty = true;
  }
  // the later scenes load once the visitor starts moving (or after a few idle seconds)
  let rest: Promise<void> | null = null;
  const loadLater = () => {
    if (rest) return;
    rest = loadRest().catch((e) => console.error('scene load failed', e));
    removeEventListener('scroll', onFirstScroll);
  };
  const onFirstScroll = () => { if (scrollY > innerHeight * 0.15) loadLater(); };
  addEventListener('scroll', onFirstScroll, { passive: true });
  setTimeout(loadLater, 3500);
  if (scrollY > innerHeight * 0.15) loadLater();
  const panels = sections.map((s) => s.querySelector<HTMLElement>('.panel'));
  let freeTop = 0.5, panelRight = 0.45; // smoothed layout of the text panel on screen
  let bandMid = 0.3, lastOx = 0, lastOy = 0; // phones: live middle of the current section's scene band

  /* ---------- loop ---------- */
  const clock = new THREE.Clock();
  let mx = 0, my = 0, tmx = 0, tmy = 0;
  if (matchMedia('(pointer: fine)').matches)
    addEventListener('pointermove', (e) => { tmx = e.clientX / innerWidth - 0.5; tmy = e.clientY / innerHeight - 0.5; }, { passive: true });

  /* ---------- grab and turn: drag the scene (mouse or finger) to look around it ---------- */
  let yawUser = 0, dragging = false, dragX = 0;
  // the text panel's empty space passes through to the scene; only the words themselves and the controls keep the pointer
  // (a heading or paragraph box runs the panel's full width, often over Qutub Minar, so test the glyphs, not the box)
  const overWords = (el: Element, x: number, y: number) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    for (const b of r.getClientRects()) if (x >= b.left - 4 && x <= b.right + 4 && y >= b.top - 2 && y <= b.bottom + 2) return true;
    return false;
  };
  const grabbable = (t: EventTarget | null, x: number, y: number) => {
    const el = t as HTMLElement | null;
    if (!el || !el.closest?.('.pin') || el.closest('a, button, input, textarea, label, form, .nav')) return false;
    const text = el.closest('h1, h2, h3, p, li, dt, dd');
    return !text || !overWords(text, x, y);
  };
  // a tap (short press, no movement) on a Delhi piece knocks it flat; it springs back up on its own
  // one pointer owns the drag; a second finger can't reset its press or end it
  let downX = 0, downY = 0, downT = 0, travel = 0, dragId = -1;
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
  const tap = (x: number, y: number) => {
    if (!delhi.visible) return;
    ndc.set((x / innerWidth) * 2 - 1, -(y / innerHeight) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const hit = ray.intersectObject(delhi, true)[0];

    if (!hit) return;
    let o: THREE.Object3D | null = hit.object;
    while (o && o.parent !== delhi) o = o.parent;
    const p = pops.find((q) => q.pivot === o);
    if (p && p.drives) { if (p.ph === 0) { p.ph = 6; p.hit = performance.now() / 1000; dirty = true; } return; } // the auto takes a spin round Delhi instead
    if (p && p.spins) { if (p.ph === 0) { p.ph = 4; p.th = 0; p.om = 7; dirty = true; } return; } // the lotus spins a full turn instead
    if (p && (p.ph === 0 || p.ph === 3)) { p.ph = 1; p.om = Math.max(p.om, 0) + 2.6; dirty = true; } // a push to start it tipping
  };
  addEventListener('pointerdown', (e) => {
    if (dragging || !grabbable(e.target, e.clientX, e.clientY) || (e.pointerType === 'mouse' && e.button !== 0)) return;
    downX = e.clientX; downY = e.clientY; downT = performance.now(); travel = 0;
    dragging = true; dragX = e.clientX; dragId = e.pointerId;
    document.documentElement.classList.add('grabbing');
  });
  // show the grab hand wherever a press would reach the scene, including the empty part of the text panel
  let overScene = false;
  addEventListener('pointermove', (e) => {
    if (dragging || e.pointerType !== 'mouse') return;
    const o = grabbable(e.target, e.clientX, e.clientY);
    if (o !== overScene) { overScene = o; document.documentElement.classList.toggle('scene-hover', o); }
  }, { passive: true });
  addEventListener('pointermove', (e) => {
    if (!dragging || e.pointerId !== dragId) return;
    const dx = e.clientX - dragX;
    travel = Math.max(travel, Math.hypot(e.clientX - downX, e.clientY - downY));
    const d = dx * (5 / Math.max(360, innerWidth)); // grab-and-turn: drag right brings the left side round; a drag across the screen turns the scene well round; clamped to about ±63°
    yawUser = Math.max(-1.1, Math.min(1.1, yawUser + d));
    dragX = e.clientX;
  }, { passive: true });
  const endDrag = () => { if (!dragging) return; dragging = false; document.documentElement.classList.remove('grabbing'); };
  addEventListener('pointerup', (e) => {
    if (e.pointerId !== dragId) return;
    if (dragging && travel < 8 && performance.now() - downT < 400) tap(e.clientX, e.clientY);
    endDrag();
  });
  addEventListener('pointercancel', (e) => { if (e.pointerId === dragId) endDrag(); });
  addEventListener('touchend', (e) => { if (e.touches.length === 0) endDrag(); }, { passive: true });
  addEventListener('blur', endDrag);
  let { t } = sceneT(sections, matchMedia(STACK).matches);
  let tSmooth = t, lpS = 0, angS = 0, projC = 0, intro = 0;
  const vP = new THREE.Vector3(), vL = new THREE.Vector3(), tmp = new THREE.Vector3(), tgt = new THREE.Vector3();
  let running = false, first = true, raf = 0;
  const lastP = new THREE.Vector3(), lastL = new THREE.Vector3();
  let lastT = -1, lastLp = -1, slow = 0, fast = 0, frames = 0;

  function frame() {
    if (!running) return;
    const raw = clock.getDelta(), dt = Math.min(raw, 0.05);
    const time = clock.elapsedTime;
    intro = reduce ? 10 : intro + Math.min(raw, 0.25); // a slow device still finishes the pop-up on time
    const damp = (k: number) => (reduce ? 1 : 1 - Math.pow(k, dt));
    mx += (tmx - mx) * damp(0.05);
    my += (tmy - my) * damp(0.05);
    const st = sceneT(sections, phone);
    t = st.t;
    tSmooth += (t - tSmooth) * damp(0.025);

    // camera: hold at each scene, glide between them
    const si = Math.min(Math.floor(tSmooth), KEYS.length - 2), sf = tSmooth - si;
    const u = (si + smoother(clamp01(sf))) / (KEYS.length - 1);
    camCurve.getPoint(clamp01(u), vP);
    lookCurve.getPoint(clamp01(u), vL);
    // keep the scene clear of the text: read where the current panel actually is
    const panel = panels[Math.max(0, Math.min(panels.length - 1, Math.round(tSmooth)))];
    if (panel) {
      const r = panel.getBoundingClientRect();
      // phones: where the text starts within its section's screen (constant while it scrolls); desktop: where it is now
      const pinTop = phone ? panel.closest('.pin')!.getBoundingClientRect().top : 0;
      freeTop += (Math.max(0, r.top - pinTop) / H - freeTop) * damp(0.02);
      // the model rides in its section's band as the page scrolls (undamped, so it moves with the page)
      if (phone) bandMid = (pinTop + 64 + r.top) / 2 / H;
      panelRight += (r.right / W - panelRight) * damp(0.02);
    }
    let pull = 1;
    if (phone) {
      // free band between the nav and the text; zoom out so the model fits inside it
      // close up: the model fills the band and its foot sinks softly behind the text
      const band = Math.max(0.12, freeTop - 64 / H);
      pull = Math.min(2.4, Math.max(1.05, PHONE_FIT[Math.round(tSmooth)] / band));
      // hero: closer in, but never so close that the row of landmarks spills off the sides
      if (Math.round(tSmooth) === 0) pull = Math.max(HERO_W / (W / H), pull * HERO_Z);
    } else {
      // the scene sits in the space right of the text: fit it to that space's height, and to its width too,
      // so tall or narrow windows pull back instead of pushing Qutub behind the words and the tomb off the edge
      const free = Math.max(0.3, 1 - panelRight - 0.07);
      pull = Math.min(2.6, Math.max(1, 0.62 / free, FIT_W / ((W / H) * free)));
    }
    tmp.subVectors(vP, vL).multiplyScalar(pull - 1); vP.add(tmp);
    if (phone) {
      vP.y += 1.0; vL.y += 0.5;
      // hero on phones: look at Delhi head-on and from higher up, so the back row shows over the front one
      const h0 = clamp01(1 - tSmooth * 2);
      vL.x += (2.15 - vL.x) * h0;
      vP.x += (vL.x + 1.2 - vP.x) * h0;
      vP.y += 2.2 * h0;
      // contact on phones: centre the envelope and the plane's loop, and lift them clear of the heading
      const h3 = clamp01(tSmooth - 2);
      vL.x += (CX - 0.1 - vL.x) * h3;
      vP.x += (CX + 2.4 - vP.x) * h3;
      vL.y -= 1.5 * h3;
    }
    const fogK = Math.max(1, pull * 0.9);
    let fNear = 20 * fogK, fFar = 52 * fogK;
    if (phone) {
      // phone hero: the floor fades to night just behind the landmarks, so the moonlit blue pools around them
      // instead of running as a flat band to a hard horizon
      const hp = clamp01(1 - tSmooth * 2), dist = vP.distanceTo(vL);
      fNear += (dist * PH_FOG[0] - fNear) * hp;
      fFar += (dist * PH_FOG[1] - fFar) * hp;
    }
    (scene.fog as THREE.Fog).near = fNear;
    (scene.fog as THREE.Fog).far = fFar;
    // a slow swing round the subject while the experience and contact scenes hold
    lpS += (st.local - lpS) * damp(0.03);
    const near = Math.round(tSmooth);
    const swing = !reduce && (near === 1 || near === 3) && Math.abs(tSmooth - near) < 0.02;
    angS = swing ? (lpS - 0.5) * 0.3 : angS * 0.96;
    // the visitor's own turn: as soon as they let go it eases straight back to the composed view
    if (!dragging) {
      yawUser *= reduce ? 0 : Math.pow(0.004, dt);
      if (Math.abs(yawUser) < 1e-4) yawUser = 0;
    }
    tmp.subVectors(vP, vL);
    const ca = Math.cos(angS + yawUser), sa = Math.sin(angS + yawUser);
    vP.set(vL.x + tmp.x * ca - tmp.z * sa, vP.y, vL.z + tmp.x * sa + tmp.z * ca);
    if (!reduce && !phone) { vP.x += mx * 0.9; vP.y -= my * 0.5; }
    camera.position.copy(vP);
    camera.lookAt(vL);
    // shift the picture right on wide screens (text owns the left), up on phones (text owns the bottom)
    const i0 = Math.min(Math.floor(tSmooth), KEYS.length - 1), f = tSmooth - i0;
    const keyOff = KEYS[i0].off * (1 - f) + KEYS[Math.min(i0 + 1, KEYS.length - 1)].off * f;
    // centre the subject in the space right of the text panel (never less than the key's own offset)
    const off = phone ? 0 : tSmooth < 0.5 ? keyOff : Math.max(keyOff, (panelRight + 1) / 2 - 0.5 + 0.01);
    const centreY = bandMid + 0.03; // middle of the scene band above the text (phones)
    const ox = -W * off, oy = phone ? H * (0.5 - centreY) : 0;
    camera.setViewOffset(W, H, ox, oy, W, H);

    // the key light follows the scenes, not the mouse, so parallax never re-draws shadows
    const lx = KEYS[0].l[0] + u * (KEYS[KEYS.length - 1].l[0] - KEYS[0].l[0]);
    key.position.set(lx + 7, 12, 8);
    key.target.position.set(lx, 1.5, 0);
    // Delhi: the light comes from the moon (high, behind), so the shadows fall forward, away from it
    const mh = 1 - smoother(clamp01((tSmooth - 0.2) / 0.4));
    if (mh > 0) {
      const mx = moon.position.x * delhi.scale.x + delhi.position.x;
      tmp.set(mx, 13, -9).sub(key.position).multiplyScalar(mh);
      key.position.add(tmp);
    }
    key.intensity = 2.2 - 0.6 * mh;
    fill.intensity = 1.1 * mh;
    fill.position.set(lx + 4, 6, 12);
    fill.target.position.set(lx, 1.5, 0);
    // phones: rim straight behind, so its glow pools under the model instead of a band from the left edge
    rim.position.set(phone ? lx + 1 : lx - 8, 6, -10);
    rim.target.position.set(lx, 1.5, 0);

    // Delhi: pieces stand up like a pop-up book
    // load-in: each piece unfolds from lying face-down towards the viewer (so no bare underside shows),
    // growing as it rises, with a soft settle; the canvas fades in over the same moment
    const nowS = performance.now() / 1000;
    for (const p of pops) {
      const u = clamp01((intro - 0.15 - p.delay * 2.2) / 1.5);
      const v = softSpring(u);
      const rx = (1 - v) * (Math.PI / 2) * 0.96;
      // knocked over by a tap: real physics in small steps.
      //  falling: an inverted pendulum on its back edge, so it starts slow and speeds up as it tips (θ'' = g/L·sin θ)
      //  flat: lands with a small bounce and lies there a beat
      //  back up: a stiff spring pulls it upright (θ'' = -kθ - cθ'); it can't tip forward through its own base,
      //  so it hits upright, bounces back a little, and settles in a few smaller bounces
      if (p.ph === 6) {
        // a lap round Delhi: off along its nose, round in front of the gate and the lotus, a U-turn by the cart,
        // back along the front, and in from behind to park exactly where it stood, facing the same way
        const rest = new THREE.Vector3(p.base.x * spreadNow, p.base.y, p.base.z * spreadNow);
        const k = clamp01((nowS - p.hit) / DRIVE_S);
        const e = k < 0.5 ? 2 * k * k : 1 - 2 * (1 - k) * (1 - k); // pulls away, cruises, eases in to park
        if (!driveCurve || driveFor !== p) {
          driveFor = p;
          driveCurve = new THREE.CatmullRomCurve3(DRIVE_PATH.map(([x, z]) => new THREE.Vector3(x, 0, z)), false, 'centripetal');
        }
        const at = driveCurve.getPointAt(e), tg = driveCurve.getTangentAt(Math.min(0.999, Math.max(0.001, e)));
        p.pivot.position.set(rest.x + at.x, rest.y + Math.abs(Math.sin(k * 90)) * 0.025 * Math.sin(k * Math.PI), rest.z + at.z);
        let dy = Math.atan2(tg.x, tg.z) - p.yaw0; dy = Math.atan2(Math.sin(dy), Math.cos(dy));
          p.pivot.rotation.y = k >= 1 ? 0 : dy * Math.min(1, k / 0.06, (1 - k) / 0.06);
        if (k >= 1) { p.ph = 0; p.pivot.position.copy(rest); p.pivot.rotation.y = 0; }
      } else if (p.ph !== 0) {
        const FLAT = (Math.PI / 2) * 0.94, G = 26, K = 70, C = 2 * 0.2 * Math.sqrt(K);
        for (let n = Math.max(1, Math.round(dt * 240)), h = dt / n; n > 0; n--) {
          if (p.ph === 4) {
            // spin: a spring pulling it round to a full turn, so it whirls up, overshoots a touch and settles back on its petals
            const T = Math.PI * 2, KS = 26, CS = 2 * 0.32 * Math.sqrt(KS);
            p.om += (-KS * (p.th - T) - CS * p.om) * h;
            p.th += p.om * h;
            if (Math.abs(p.th - T) < 1e-3 && Math.abs(p.om) < 1e-2) { p.th = 0; p.om = 0; p.ph = 0; }
          } else if (p.ph === 1) {
            p.om += G * Math.sin(Math.max(p.th, 0.02)) * h;
            p.th += p.om * h;
            if (p.th >= FLAT) { p.th = FLAT; p.om = -p.om * 0.16; p.ph = 2; p.hit = nowS; }
          } else if (p.ph === 2) {
            p.om += G * Math.sin(p.th) * h; // settles back onto the floor after the little bounce
            p.th = Math.min(FLAT, p.th + p.om * h);
            if (p.th >= FLAT) p.om = 0;
            if (nowS - p.hit > 0.35) { p.ph = 3; p.om = 0; }
          } else {
            p.om += (-K * p.th - C * p.om) * h;
            p.th += p.om * h;
            if (p.th < 0) { p.th = 0; p.om = -p.om * 0.42; } // knocks upright and rebounds
            if (Math.abs(p.th) < 1e-3 && Math.abs(p.om) < 1e-2) { p.th = 0; p.om = 0; p.ph = 0; }
          }
        }
      }
      p.hinge.quaternion.setFromAxisAngle(p.axis, p.th); // over its ground edge, in its own direction
      p.pivot.rotation.x = rx;
      p.pivot.scale.setScalar(0.55 + 0.45 * Math.min(1, v));
    }
    delhi.visible = tSmooth < 0.6;
    moon.visible = halo.visible = true; // on phones the moon fills the sky above the model

    // experience: blocks rise out of the floor one after another
    const pw = tSmooth - 0.25;
    const stagger = 0.36 / Math.max(1, blocks.length - 1);
    blocks.forEach((b, i) => {
      const p = ease(clamp01((pw - i * stagger) / 0.4));
      b.g.position.y = -(1 - p) * (b.h + 0.05);
      b.g.visible = p > 0.001 && tSmooth < 2.4;
    });
    if (flag && cloth && clothBase) {
      flag.scale.setScalar(Math.max(0.001, ease(clamp01((pw - 0.6) / 0.25))));
      const arr = cloth.geometry.attributes.position.array as Float32Array;
      for (let k = 0; k < arr.length; k += 3) {
        const x = clothBase[k];
        arr[k + 2] = clothBase[k + 2] + (reduce ? 0 : Math.sin(x * 5 + time * 3.2) * 0.06 * -x);
      }
      cloth.geometry.attributes.position.needsUpdate = true;
    }

    // projects: the active one centre stage and turning; next ones wait right and back; passed ones sink away
    const pp = projectProgress(projEl);
    const target = phone ? Number(projEl.dataset.active || 0) : Math.max(0, Math.min(floaters.length - 1, pp * floaters.length - 0.5));
    projC += (target - projC) * damp(0.004);
    const rise = ease(clamp01((tSmooth - 1.25) / 0.6));
    for (const o of floaters) {
      const dist = o.i - projC, k = clamp01(1 - Math.abs(dist));
      if (dist >= 0) tgt.set(dist * 4.4, 2.3, -dist * 3.2);
      else tgt.set(-dist * 1.2, 2.3 + dist * 3.2, dist * 2.4);
      o.g.position.set(tgt.x, tgt.y - (1 - rise) * 6 + (reduce ? 0 : Math.sin(time * 0.9 + o.i * 1.7) * 0.08), tgt.z);
      const sc = o.size * (0.62 + 0.38 * k) * (dist < 0 ? clamp01(1 + dist * 2.2) : 1);
      o.g.scale.setScalar(Math.max(0.001, sc));
      o.g.rotation.y = (reduce ? 0 : Math.sin(time * 0.5 + o.i) * 0.35 * k) + dist * -0.5 + (1 - rise) * 1.4;
      o.g.rotation.x = (1 - rise) * 0.5 + (reduce ? 0 : Math.sin(time * 0.4) * 0.05 * k);
      o.g.visible = rise > 0.001 && dist > -0.45 && dist < 2.2 && tSmooth > 1.2 && tSmooth < 2.12;
    }
    if (cursor) cursor.visible = reduce || Math.floor(time * 1.6) % 2 === 0;

    // contact: the flap opens, the letter slides up, the plane takes off and keeps flying
    if (flap && letter && plane && trail && trailPts) {
      const cp = tSmooth - 2.3 + (near === 3 ? lpS * 0.45 : 0);
      flap.rotation.x = ease(clamp01(cp / 0.35)) * -2.3;
      const lp = ease(clamp01((cp - 0.25) / 0.35));
      letter.position.set(0, -0.85 + lp * 2.05, -0.2 + lp * 0.05);
      letter.rotation.x = -lp * 0.12;
      const fp = clamp01((cp - 0.45) / 0.55);
      plane.visible = fp > 0.001;
      trail.visible = fp > 0.02;
      if (fp > 0) {
        const pt = planePath.getPointAt(fp), ahead = planePath.getPointAt(Math.min(1, fp + 0.01));
        plane.position.copy(pt);
        plane.lookAt(ahead.add(plane.parent!.position));
        plane.rotateZ(reduce ? 0 : Math.sin(time * 2) * 0.15);
        for (let k = 0; k < 60; k++) {
          const q = planePath.getPointAt(Math.max(0, fp - (k * fp) / 60));
          trailPts.set([q.x, q.y, q.z], k * 3);
        }
        trail.geometry.attributes.position.needsUpdate = true;
        trail.computeLineDistances();
      }
    }


    // draw only when something on screen changed: an idle page costs nothing
    const toppling = pops.some((p) => p.ph !== 0);
    const moving = toppling || floaters.some((o) => o.g.visible) || !!(plane && plane.visible) || !!(flag && blocks.some((b) => b.g.visible));
    const shadowsMoved = intro < 3.5 || pops.some((p) => p.ph !== 0) || Math.abs(tSmooth - lastT) > 1e-5 || Math.abs(lpS - lastLp) > 1e-5;
    const camMoved = vP.distanceToSquared(lastP) > 1e-8 || vL.distanceToSquared(lastL) > 1e-8 || Math.abs(ox - lastOx) > 0.05 || Math.abs(oy - lastOy) > 0.05;
    if (dirty || moving || shadowsMoved || camMoved) {
      if (shadowsMoved || dirty) renderer.shadowMap.needsUpdate = true;
      renderer.render(scene, camera);
      lastP.copy(vP); lastL.copy(vL); lastOx = ox; lastOy = oy; lastT = tSmooth; lastLp = lpS; dirty = false;
      // adaptive resolution: drop the pixel ratio if frames run long, raise it again when there is headroom
      frames++;
      if (raw > 1 / 45) slow++; else if (raw < 1 / 58) fast++;
      if (frames >= 45) {
        if (slow > 20 && quality > 0.75) { quality -= 0.1; applyRes(); }
        else if (fast > 42 && quality < 1) { quality = Math.min(1, quality + 0.1); applyRes(); }
        frames = slow = fast = 0;
      }
    }
    if (first) { first = false; canvas.classList.add('ready'); }
    raf = requestAnimationFrame(frame);
  }

  // render only while the tab is visible; hiding drops the queued frame, so showing again never starts a second loop
  const run = () => { if (!running && !document.hidden) { running = true; clock.getDelta(); raf = requestAnimationFrame(frame); } };
  document.addEventListener('visibilitychange', () => { if (document.hidden) { running = false; cancelAnimationFrame(raf); } else run(); });
  run();
}
