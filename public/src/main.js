// main.js — 手首 関節可動域チェッカー
// three.js で GLB を読み込み、手首（Hand ボーン）をマウスドラッグで回転させる。

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
  SIDES, BASES, BASIS_ORDER, AXES, AXIS_ORDER, GROUPS, CHANNELS,
  zeroAngles, signedOf, setSigned, summarize, makeEntry, toCSV, formatTime,
} from './rom.js';
import { ReachSolver } from './reach.js';
import { Wardrobe } from './garments.js';

/* ==========================================================================
   定数・ユーティリティ
   ========================================================================== */

const MODEL_URL = './assets/medical_human_complete_mixamo.glb';
const MODEL_BYTES = 73783716;
const STORAGE_KEY = 'wrist-rom-checker.log.v1';
const AXIS_Z = new THREE.Vector3(0, 0, 1);
const TONE_HEX = {
  neutral: 0xa9c1be,
  normal: 0x57e6c6,
  mild: 0xffc65c,
  moderate: 0xff9d5c,
  severe: 0xff6b6b,
  limit: 0xff5d6c,
};

const $ = (sel, root = document) => root.querySelector(sel);
const clamp = THREE.MathUtils.clamp;
const rad = THREE.MathUtils.degToRad;
const deg = THREE.MathUtils.radToDeg;
const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const TWIST_DEG_PER_PX = 0.5; // 前腕回旋ドラッグの感度（度 / ピクセル）
const FLOOR_Y = 0.022;        // 手が接地できる高さの下限 [m]（床を突き抜けない）

/* ==========================================================================
   状態
   ========================================================================== */

const state = {
  side: 'right',
  basis: 'joa',
  view: 'full',
  dragMode: 'wrist', // 'wrist' | 'twist'
  pose: 'stand',     // 'stand'（立ち）| 'relax'（尻餅をついて足を広げたリラックス）
  angles: { right: zeroAngles(), left: zeroAngles() },
  hover: false,
  hoverSide: null,
  drags: {},         // side → { id, x, y, twist, moved, gLocal, plane, target, residual }
  log: [],
  wardrobe: null,     // Wardrobe インスタンス
  worn: ['muji-16', 'organicbasics-39'], // 初期スタイル（画像生成カタログの 2 点）
  category: 'all',
  brand: 'all',
};

let rig = null;
let solver = null;   //  ReachSolver（体幹は共有、腕は側ごとに保持）
let solvers = null;  // 互換のための参照（left / right とも同じソルバー）
let model = null;
let ready = false;
let lastSummary = null;
let angleTween = null;
let poseTween = null; // 全身 IK のスナップショットを補間して戻す（ニュートラル復帰用）
let camTween = null;
let viewW = 1;
let viewH = 1;
let lastFlash = 0;
let groundShadow = null; // 接地影（体の移動に合わせて動かす）

// 現在のドラッグ（複数可贵）。複数本指で両手を同時に動かせる。
function activeDrags() {
  return Object.keys(state.drags).map((k) => state.drags[k]).filter(Boolean);
}
function primaryDrag() {
  const list = activeDrags();
  if (!list.length) return null;
  return list.find((d) => d.side === state.side) || list[0];
}

/* ==========================================================================
   DOM
   ========================================================================== */

const ui = {
  stage: $('#stage'),
  canvas: $('#gl'),
  callout: $('#callout'),
  gaugePanel: $('#gaugePanel'),
  axisGroups: $('#axisGroups'),
  panelMeta: $('#panelMeta'),
  basisSelect: $('#basisSelect'),
  gaugeToggle: $('#gaugeToggle'),
  gaugeClose: $('#gaugeClose'),
  wardrobeToggle: $('#wardrobeToggle'),
  wardrobeClose: $('#wardrobeClose'),
  wardrobePanel: $('#wardrobePanel'),
  wardrobeMeta: $('#wardrobeMeta'),
  wornCount: $('#wornCount'),
  catChips: $('#catChips'),
  brandSelect: $('#brandSelect'),
  outfitStrip: $('#outfitStrip'),
  catalogGrid: $('#catalogGrid'),
  relaxBtn: $('#relaxBtn'),
  resetBtn: $('#resetBtn'),
  recordBtn: $('#recordBtn'),
  exportBtn: $('#exportBtn'),
  clearBtn: $('#clearBtn'),
  logPanel: $('#logPanel'),
  logList: $('#logList'),
  logCount: $('#logCount'),
  logCountDock: $('#logCountDock'),
  logToggle: $('#logToggle'),
  logClose: $('#logClose'),
  helpBtn: $('#helpBtn'),
  helpPop: $('#helpPop'),
  toast: $('#toast'),
  loader: $('#loader'),
  loaderFill: $('#loaderFill'),
  loaderPct: $('#loaderPct'),
  loaderBytes: $('#loaderBytes'),
  loaderTitle: $('#loaderTitle'),
  loaderNote: $('#loaderNote'),
  cards: {},
  arcs: {},
};

/* ==========================================================================
   three.js 基本セットアップ
   ========================================================================== */

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas: ui.canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
} catch (err) {
  showFatal('WebGL を初期化できませんでした', 'お使いのブラウザまたは GPU ドライバが WebGL に対応していない可能性があります。');
  throw err;
}
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setClearColor(0x000000, 0);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.97;
renderer.outputColorSpace = THREE.SRGBColorSpace;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(32, 1, 0.05, 40);
camera.position.set(-0.78, 1.2, 3.02);

const controls = new OrbitControls(camera, ui.canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.085;
controls.minDistance = 0.24;
controls.maxDistance = 5.4;
controls.minPolarAngle = 0.05;
controls.maxPolarAngle = Math.PI * 0.9;
controls.rotateSpeed = 0.72;
controls.zoomSpeed = 0.85;
controls.panSpeed = 0.65;
controls.screenSpacePanning = true;
controls.target.set(0, 0.86, 0);
controls.enabled = false;
controls.addEventListener('start', () => { camTween = null; });

// ライティング
scene.add(new THREE.HemisphereLight(0xd6ecff, 0x16262c, 0.72));
const keyLight = new THREE.DirectionalLight(0xfff2e2, 2.15);
keyLight.position.set(1.8, 2.8, 2.4);
scene.add(keyLight);
const fillLight = new THREE.DirectionalLight(0x8ec8ff, 0.55);
fillLight.position.set(-2.2, 1.1, 1.2);
scene.add(fillLight);
const rimLight = new THREE.DirectionalLight(0xa8fff0, 1.05);
rimLight.position.set(0.2, 2.2, -2.6);
scene.add(rimLight);

// 環境マップ（PBR の映り込み用）
try {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
  scene.environment = envRT.texture;
  scene.environmentIntensity = 0.4;
  pmrem.dispose();
} catch (err) {
  console.warn('environment map skipped', err);
}

// 床（やわらかな光の輪）と接地影
scene.add(buildFloor());

/* ==========================================================================
   テクスチャ生成（キャンバス）
   ========================================================================== */

function makeFloorTexture() {
  const s = 1024;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  grad.addColorStop(0, 'rgba(72, 180, 162, 0.42)');
  grad.addColorStop(0.34, 'rgba(44, 122, 120, 0.2)');
  grad.addColorStop(0.68, 'rgba(24, 70, 80, 0.07)');
  grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, s, s);
  g.strokeStyle = 'rgba(140, 235, 215, 0.14)';
  g.lineWidth = 2;
  for (const r of [0.2, 0.33, 0.46]) {
    g.beginPath();
    g.arc(s / 2, s / 2, s * r, 0, Math.PI * 2);
    g.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function makeShadowTexture() {
  const w = 256, h = 160;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
  grad.addColorStop(0, 'rgba(0, 0, 0, 0.62)');
  grad.addColorStop(0.45, 'rgba(0, 0, 0, 0.3)');
  grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  g.save();
  g.translate(w / 2, h / 2);
  g.scale(1, h / w);
  g.translate(-w / 2, -w / 2);
  g.fillStyle = grad;
  g.fillRect(0, 0, w, w);
  g.restore();
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function buildFloor() {
  const group = new THREE.Group();
  const floor = new THREE.Mesh(
    new THREE.CircleGeometry(2.7, 96),
    new THREE.MeshBasicMaterial({ map: makeFloorTexture(), transparent: true, depthWrite: false, toneMapped: false })
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = 0.002;
  group.add(floor);

  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(1.02, 0.66),
    new THREE.MeshBasicMaterial({ map: makeShadowTexture(), transparent: true, depthWrite: false, toneMapped: false })
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.set(0, 0.004, 0.03);
  group.add(shadow);
  groundShadow = shadow;
  return group;
}

/* ==========================================================================
   モデル読み込みとリグ
   ========================================================================== */

const loader = new GLTFLoader();

// 元 GLB には、シーンから参照されていない孤児ノード（Eyes / Eyelashes / Teeth / Tongue / OralPalate）が
// 存在しないメッシュ番号を指したまま残っている。GLTFLoader はこれを検証して例外を投げるため、
// 読み込み時に「範囲外の mesh / skin 参照」だけを取り除いてから parse する（元ファイルは変更しない）。
function sanitizeGlb(buffer) {
  const dv = new DataView(buffer);
  if (dv.getUint32(0, true) !== 0x46546c67) return buffer; // 'glTF'
  if (dv.getUint32(4, true) !== 2) return buffer;
  const jsonLen = dv.getUint32(12, true);
  if (dv.getUint32(16, true) !== 0x4e4f534a) return buffer; // 'JSON'
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLen)));
  const meshCount = (json.meshes || []).length;
  const removed = [];
  for (const n of json.nodes || []) {
    if (n.mesh !== undefined && (n.mesh < 0 || n.mesh >= meshCount)) {
      removed.push(`${n.name ?? '?'}→mesh ${n.mesh}`);
      delete n.mesh;
      delete n.skin;
    }
  }
  if (!removed.length) return buffer;
  console.info(`[glb] 孤児ノードの不正なメッシュ参照を除去: ${removed.join(', ')}`);

  const rest = new Uint8Array(buffer, 20 + jsonLen); // BIN チャンク以降（チャンクヘッダ含む）
  const enc = new TextEncoder().encode(JSON.stringify(json));
  const pad = (4 - (enc.length % 4)) % 4;
  const jsonChunkLen = enc.length + pad;
  const out = new Uint8Array(20 + jsonChunkLen + rest.length);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, 0x46546c67, true);
  odv.setUint32(4, 2, true);
  odv.setUint32(8, out.length, true);
  odv.setUint32(12, jsonChunkLen, true);
  odv.setUint32(16, 0x4e4f534a, true);
  out.set(enc, 20);
  out.fill(0x20, 20 + enc.length, 20 + jsonChunkLen); // JSON チャンクは 0x20 でパディング
  out.set(rest, 20 + jsonChunkLen);
  return out.buffer;
}

async function loadModel() {
  try {
    const res = await fetch(MODEL_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    const total = Number(res.headers.get('content-length')) || MODEL_BYTES;

    // 進捗を表示しながら読み込む
    const chunks = [];
    let loaded = 0;
    if (res.body && res.body.getReader) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.length;
        onModelProgress({ loaded, total });
      }
    } else {
      const ab = await res.arrayBuffer();
      chunks.push(new Uint8Array(ab));
      loaded = ab.byteLength;
      onModelProgress({ loaded, total });
    }
    const raw = await new Blob(chunks).arrayBuffer();
    const fixed = sanitizeGlb(raw);
    loader.parse(fixed, '', onModelLoaded, onModelError);
  } catch (err) {
    onModelError(err);
  }
}

loadModel();

function onModelProgress(e) {
  const total = e.total && e.total > 0 ? e.total : MODEL_BYTES;
  const ratio = clamp(e.loaded / total, 0, 1);
  ui.loaderFill.style.width = `${(ratio * 100).toFixed(1)}%`;
  ui.loaderPct.textContent = `${Math.round(ratio * 100)}%`;
  ui.loaderBytes.textContent = `${(e.loaded / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB`;
}

function onModelError(err) {
  console.error('GLB load failed', err);
  ui.loader.classList.add('error');
  ui.loaderTitle.textContent = 'モデルの読み込みに失敗しました';
  ui.loaderNote.textContent = 'public/assets/medical_human_complete_mixamo.glb を確認して、再読み込みしてください。';
  ui.loaderFill.style.width = '0%';
  if (!$('.loader-retry', ui.loader)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'loader-retry';
    btn.textContent = '再読み込み';
    btn.addEventListener('click', () => location.reload());
    $('.loader-card', ui.loader).appendChild(btn);
  }
}

function showFatal(title, note) {
  const l = document.getElementById('loader');
  if (!l) return;
  l.classList.add('error');
  const t = document.getElementById('loaderTitle');
  const n = document.getElementById('loaderNote');
  if (t) t.textContent = title;
  if (n) n.textContent = note;
}

// 髪（UserPhotoHair）は Head / Neck / Spine2 に分散してスキニングされているため、
// 深く前屈すると下側だけが背中に取り残されて破綻する。頭（Head）に 100% 追従させる。
function bindHairToHead(root) {
  root.traverse((o) => {
    if (!o.isSkinnedMesh || !/hair/i.test(o.name)) return;
    const bones = o.skeleton ? o.skeleton.bones : null;
    if (!bones || !bones.length) return;
    const idx = bones.findIndex((b) => /Head$/i.test(b.name.replace(/[^A-Za-z0-9_]/g, '')));
    if (idx < 0) return;
    const si = o.geometry.attributes.skinIndex;
    const sw = o.geometry.attributes.skinWeight;
    if (!si || !sw) return;
    for (let i = 0; i < si.count; i++) {
      si.setX(i, idx); si.setY(i, 0); si.setZ(i, 0); si.setW(i, 0);
      sw.setX(i, 1); sw.setY(i, 0); sw.setZ(i, 0); sw.setW(i, 0);
    }
    si.needsUpdate = true;
    sw.needsUpdate = true;
  });
}

/* ---------- 試着クローゼット（実ブランド画像由来の 3D 在庫） ---------- */

const CAT_CATEGORIES = [
  { id: 'all', label: 'すべて' },
  { id: 'inner', label: '下着' },
  { id: 'cami', label: 'キャミ・タンク' },
  { id: 'tee', label: 'Tシャツ' },
  { id: 'pants', label: 'パンツ' },
  { id: 'dress', label: 'ワンピース' },
];
const CAT_MATCH = {
  inner: ['bra', 'brief'], cami: ['cami'], tee: ['tee'], pants: ['pants'], dress: ['dress'],
};

async function initWardrobe(root) {
  let bodyMesh = null;
  root.traverse((o) => { if (o.isSkinnedMesh && /BodySkin/i.test(o.name)) bodyMesh = o; });
  if (!bodyMesh) { console.warn('BodySkin not found; wardrobe disabled'); return; }
  let catalog;
  try {
    const r = await fetch('./src/catalog.json');
    catalog = await r.json();
  } catch (err) {
    console.error('catalog load failed', err);
    return;
  }
  const w = new Wardrobe({ bodyMesh, catalog });
  state.wardrobe = w;
  w.setWorn(state.worn);
  window.__wristRom && (window.__wristRom.wardrobe = w);

  // カテゴリチップ
  ui.catChips.innerHTML = '';
  for (const c of CAT_CATEGORIES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cat-chip' + (c.id === state.category ? ' active' : '');
    b.textContent = c.label;
    b.dataset.cat = c.id;
    b.addEventListener('click', () => {
      state.category = c.id;
      for (const el of ui.catChips.children) el.classList.toggle('active', el.dataset.cat === c.id);
      renderCatalog();
    });
    ui.catChips.appendChild(b);
  }
  // ブランド選択
  const brands = Object.values(catalog.brands || {});
  ui.brandSelect.innerHTML = '<option value="all">すべてのブランド</option>';
  for (const b of brands) {
    const opt = document.createElement('option');
    opt.value = b.name.toLowerCase();
    opt.textContent = `${b.ja} (${b.name})`;
    ui.brandSelect.appendChild(opt);
  }
  ui.brandSelect.addEventListener('change', () => {
    state.brand = ui.brandSelect.value;
    renderCatalog();
  });
  ui.wardrobeMeta.textContent = `${brands.length}ブランド・${catalog.items.length}アイテム`;
  renderWardrobe();
}

function setWardrobeOpen(open) {
  ui.wardrobePanel.classList.toggle('open', open);
  document.body.classList.toggle('wardrobe-open', open);
  ui.wardrobeToggle.setAttribute('aria-expanded', String(open));
}

function renderWardrobe() {
  if (!state.wardrobe) return;
  renderOutfit();
  renderCatalog();
}

function renderOutfit() {
  const w = state.wardrobe;
  ui.wornCount.textContent = String(w.worn.length);
  ui.outfitStrip.innerHTML = '';
  const label = document.createElement('span');
  label.className = 'outfit-label';
  label.textContent = '着用中';
  ui.outfitStrip.appendChild(label);
  if (!w.worn.length) {
    const e = document.createElement('span');
    e.className = 'outfit-empty';
    e.textContent = 'なし（カードを押して試着）';
    ui.outfitStrip.appendChild(e);
    return;
  }
  for (const id of w.worn) {
    const it = w.items.get(id);
    if (!it) continue;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'outfit-chip';
    chip.title = `${it.title} を脱がせる`;
    const sw = document.createElement('i');
    sw.style.background = it.color;
    const sp = document.createElement('span');
    sp.textContent = it.brandJa;
    chip.append(sw, sp);
    chip.addEventListener('click', () => toggleGarment(id));
    ui.outfitStrip.appendChild(chip);
  }
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'outfit-clear';
  clear.textContent = 'すべて脱がせる';
  clear.addEventListener('click', () => {
    state.worn = state.wardrobe.setWorn([]);
    renderWardrobe();
    toast('すべて脱がせました');
  });
  ui.outfitStrip.appendChild(clear);
}

function renderCatalog() {
  const w = state.wardrobe;
  if (!w) return;
  const cats = CAT_MATCH[state.category];
  const list = w.catalog.items.filter((it) =>
    (!cats || cats.includes(it.garment)) &&
    (state.brand === 'all' || it.brand.toLowerCase() === state.brand)
  );
  ui.catalogGrid.innerHTML = '';
  for (const it of list) {
    const worn = w.worn.includes(it.id);
    const card = document.createElement('div');
    card.className = 'cat-card' + (worn ? ' worn' : '');
    card.dataset.id = it.id;
    card.title = `${it.brandJa} / ${it.title}（${it.currency} ${it.price}）`;
    const thumb = document.createElement('div');
    thumb.className = 'cat-thumb';
    const img = document.createElement('img');
    img.src = it.image;
    img.alt = it.title;
    img.loading = 'lazy';
    thumb.appendChild(img);
    if (worn) {
      const st = document.createElement('span');
      st.className = 'cat-state';
      st.textContent = '着用中';
      thumb.appendChild(st);
    }
    const sw = document.createElement('span');
    sw.className = 'cat-swatch';
    sw.style.background = it.color;
    thumb.appendChild(sw);
    const info = document.createElement('div');
    info.className = 'cat-info';
    const br = document.createElement('div');
    br.className = 'cat-brand';
    br.textContent = it.brandJa;
    const ti = document.createElement('div');
    ti.className = 'cat-title';
    ti.textContent = it.title;
    const pr = document.createElement('div');
    pr.className = 'cat-price';
    pr.textContent = `${it.currency} $${it.price.toFixed(2)}`;
    info.append(br, ti, pr);
    card.append(thumb, info);
    card.addEventListener('click', () => toggleGarment(it.id));
    ui.catalogGrid.appendChild(card);
  }
}

function toggleGarment(id) {
  const w = state.wardrobe;
  if (!w) return;
  const wasWorn = w.worn.includes(id);
  state.worn = w.toggle(id);
  applyPose(state.side);
  renderWardrobe();
  const it = w.items.get(id);
  toast(wasWorn ? `${it.brandJa}「${it.title}」を脱がせました` : `${it.brandJa}「${it.title}」を試着しました`);
}

function onModelLoaded(gltf) {
  model = gltf.scene;
  bindHairToHead(model);
  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  model.traverse((o) => {
    if (!o.isMesh) return;
    o.frustumCulled = false;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m) continue;
      m.envMapIntensity = 0.55;
      if (m.map) m.map.anisotropy = Math.min(8, maxAniso);
    }
  });
  scene.add(model);
  model.updateMatrixWorld(true);

  try {
    rig = buildRig(model);
  } catch (err) {
    console.error(err);
    onModelError(err);
    return;
  }

  const updateWorld = () => model.updateMatrixWorld(true);
  // ソルバーは 1 つだけ。体幹は共有し、腕の状態は側ごとに保持する（両手を同時に動かせる）。
  solver = new ReachSolver({ rig, core: rig.core, legs: rig.legs, angles: state.angles, side: 'right', updateWorld });
  solvers = {
    right: solver,
    left: solver,
  };

  applyPose(state.side);

  // 実ブランド商品画像から生成した試着在庫をボーンにバインドする
  initWardrobe(model);

  ready = true;
  controls.enabled = true;

  // 初期カメラ（アニメーションなしで配置）
  const v = computeView(state.view, state.side);
  camera.position.copy(v.pos);
  controls.target.copy(v.target);
  camera.fov = v.fov;
  camera.updateProjectionMatrix();
  controls.update();

  refreshUI();
  renderLog();

  document.body.classList.add('ready');
  ui.loader.classList.add('done');
  setTimeout(() => { if (ui.loader && ui.loader.parentNode) ui.loader.parentNode.removeChild(ui.loader); }, 900);

  // デバッグ・検証用ハンドル
  window.__wristRom = {
    state, rig, solvers, solver, camera, controls, scene, renderer, model,
    applyPose, refreshUI, computeView, hitTestHand, handGrabPoint, grabWorld, worldToScreen, setPose,
    setSide, setView, setGaugeOpen, toggleGauge, activeDrags, solveAllDrags,
    wardrobe: state.wardrobe,
  };
}

// 休姿から手首の回転軸・手掌法線・母指側方向、腕・脚・体幹の骨を求める
function buildRig(root) {
  const bones = {};
  root.traverse((o) => {
    if (!o.isBone) return;
    // GLTFLoader は名前に含まれる ':' を除去する（mixamorig:LeftHand → mixamorigLeftHand）
    const key = o.name.replace(/[^A-Za-z0-9_]/g, '').replace(/^mixamorig_?/i, '');
    bones[key] = o;
  });
  const posOf = (name) => {
    if (!bones[name]) throw new Error(`bone not found: ${name}`);
    return new THREE.Vector3().setFromMatrixPosition(bones[name].matrixWorld);
  };
  const FWD = new THREE.Vector3(0, 0, 1); // キャラクターの正面（+Z）
  const out = {};
  for (const s of ['Left', 'Right']) {
    const key = s.toLowerCase();
    const foreArm = bones[`${s}ForeArm`];
    const hand = bones[`${s}Hand`];
    const arm = bones[`${s}Arm`];
    const clav = bones[`${s}Shoulder`];
    if (!foreArm || !hand || !arm || !clav) throw new Error(`required bones missing: ${s}Arm / ${s}ForeArm / ${s}Hand`);

    const W = posOf(`${s}Hand`);          // 手首関節の位置
    const FA = posOf(`${s}ForeArm`);      // 肘
    const SH = posOf(`${s}Arm`);          // 肩
    const f = W.clone().sub(FA).normalize(); // 前腕→手の方向

    // 手掌法線（レストでは手のひらが下向き）
    const palm = new THREE.Vector3(0, -1, 0);
    palm.addScaledVector(f, -palm.dot(f)).normalize();

    // 母指側の方向（Thumb1 と Pinky1 の位置差から）
    const th = posOf(`${s}HandThumb1`).sub(W);
    th.addScaledVector(f, -th.dot(f)).normalize();
    const pk = posOf(`${s}HandPinky1`).sub(W);
    pk.addScaledVector(f, -pk.dot(f)).normalize();
    const t = th.clone().sub(pk).normalize();

    // 回転軸：掌屈（+）は f × palm、橈屈（+）は f × t
    const eFlex = new THREE.Vector3().crossVectors(f, palm).normalize();
    const eDev = new THREE.Vector3().crossVectors(f, t).normalize();

    // 肘の屈曲軸：上腕の向き × 正面（+ で前腕が前へ曲がる＝屈曲）
    const u = FA.clone().sub(SH).normalize();
    const elbowAxis = new THREE.Vector3().crossVectors(u, FWD).normalize();

    const tip = posOf(`${s}HandMiddle3`).addScaledVector(f, 0.016); // 中指先端
    const probe = W.clone().addScaledVector(t, 0.085).addScaledVector(f, 0.05); // 回旋の観測点

    out[key] = { side: s, foreArm, hand, arm, clav, elbowAxis, rest: { W, FA, SH, f, palm, t, eFlex, eDev, tip, probe } };
  }

  // 体幹（骨盤・脊柱・頸椎・頭）
  out.core = {
    hips: bones.Hips,
    spine: [bones.Spine, bones.Spine1, bones.Spine2],
    neck: bones.Neck,
    head: bones.Head,
  };
  if (!out.core.hips || out.core.spine.some((b) => !b) || !out.core.neck || !out.core.head) {
    throw new Error('core bones missing');
  }

  // 脚（2 ボーン IK 用の長さとレスト方向、足首のレスト位置）
  out.legs = {};
  for (const s of ['Left', 'Right']) {
    const k = s.toLowerCase();
    const upLeg = bones[`${s}UpLeg`];
    const leg = bones[`${s}Leg`];
    const foot = bones[`${s}Foot`];
    if (!upLeg || !leg || !foot) throw new Error(`leg bones missing: ${s}`);
    const hipP = posOf(`${s}UpLeg`);
    const kneeP = posOf(`${s}Leg`);
    const ankleP = posOf(`${s}Foot`);
    out.legs[k] = {
      upLeg, leg, foot,
      L1: kneeP.distanceTo(hipP),
      L2: ankleP.distanceTo(kneeP),
      d0: kneeP.clone().sub(hipP).normalize(),
      d1: ankleP.clone().sub(kneeP).normalize(),
      ankleRest: ankleP.clone(),
    };
  }
  return out;
}

// angles（掌屈/背屈/橈屈/尺屈/回内/回外）と全身のリーチ IK 状態をボーンへ反映
function applyPose(sideKey) {
  solver.apply(sideKey);
}

/* ==========================================================================
   カメラ視点
   ========================================================================== */

function computeView(name, sideKey) {
  const r = rig[sideKey];
  const mir = sideKey === 'left' ? -1 : 1;
  const aspect = Math.max(0.3, camera.aspect || 1);

  // いまの姿勢での手の位置・向き（体を動かした後でも手が写るように）
  model.updateMatrixWorld(true);
  const Wl = r.hand.getWorldPosition(new THREE.Vector3());
  const qH = r.hand.getWorldQuaternion(new THREE.Quaternion());
  const qF = r.foreArm.getWorldQuaternion(new THREE.Quaternion());
  const f = r.rest.f.clone().applyQuaternion(qH);
  const eFlex = r.rest.eFlex.clone().applyQuaternion(qF);
  const palm = r.rest.palm.clone().applyQuaternion(qH);

  if (name === 'full') {
    const fov = 33;
    // 姿勢に合わせて全身が収まるように、主要な骨の位置から枠を求める
    // （立位・T ポーズ・しゃがみ・尻餅のリラックス姿勢のどれでも真ん中に写る）
    const pts = [];
    const add = (b, dx = 0, dy = 0, dz = 0) => pts.push(b.getWorldPosition(new THREE.Vector3()).add(new THREE.Vector3(dx, dy, dz)));
    add(rig.core.head, 0, 0.12, 0);
    add(rig.core.hips, 0, -0.12, 0);
    for (const k of ['left', 'right']) {
      const sgn = k === 'left' ? 1 : -1;
      add(rig.legs[k].foot, sgn * 0.16, 0, 0.07);
      add(rig.legs[k].leg, 0, 0, 0);
      add(rig[k].hand, 0, 0, 0);
    }
    const box = new THREE.Box3().setFromPoints(pts);
    const center = box.getCenter(new THREE.Vector3());
    const hp = rig.core.hips.getWorldPosition(new THREE.Vector3());
    const sitting = hp.y < 0.55; // 尻餅・深いしゃがみでは少し上から見下ろす
    const dir = sitting
      ? new THREE.Vector3(-0.3, 0.34, 0.89).normalize()
      : new THREE.Vector3(-0.25, 0.115, 0.96).normalize();
    const target = new THREE.Vector3(center.x, center.y, center.z);
    const k = Math.tan(rad(fov / 2));
    // 骨の点を包む球の半径（奥行きも含む）と左右の広がりから距離を決める
    let r = 0.3;
    let halfW = 0.2;
    for (const p of pts) {
      r = Math.max(r, p.distanceTo(center));
      halfW = Math.max(halfW, Math.abs(p.x - center.x));
    }
    const distV = (r * (sitting ? 1.24 : 1.38)) / k;
    const distH = (halfW + 0.18) / (k * aspect);
    const dist = Math.max(distV, distH, sitting ? 1.6 : 2.4);
    return { pos: target.clone().addScaledVector(dir, dist), target, fov };
  }

  const center = Wl.clone().addScaledVector(f, 0.055);
  let dir;
  let dist;
  let fov = 31;

  if (name === 'dorsal') {
    // 手の甲側（手のひらの反対側から。体が写り込まないよう手先方向へ少しずらす）
    dir = new THREE.Vector3().addScaledVector(palm, -0.92).addScaledVector(f, 0.12).addScaledVector(eFlex, -0.16 * mir).normalize();
    dist = 0.48;
  } else if (name === 'palm') {
    dir = new THREE.Vector3().addScaledVector(palm, 0.92).addScaledVector(f, 0.3).addScaledVector(eFlex, 0.12 * mir).normalize();
    dist = 0.55;
    fov = 31;
  } else {
    // 'hand' : 手首アップ。正面やや斜め上・手の外側寄りから見ると、
    // 掌屈＝画面下、橈屈＝画面右にはっきり分かれて投影される（回転軸が直交に近くなる）。
    const sx = sideKey === 'right' ? -1 : 1;
    dir = new THREE.Vector3(0.16 * sx, 0.2, 0.97).normalize();
    dist = 0.6;
  }
  // 縦長画面では引いて手全体が収まるようにする
  dist *= Math.max(1, 0.9 / aspect);
  const pos = center.clone().addScaledVector(dir, dist);
  pos.y = Math.max(pos.y, 0.08); // 手が床付近にあってもカメラが床下に潜らないように
  return { pos, target: center, fov };
}

function tweenCamera(viewName, dur = 720) {
  const v = computeView(viewName, state.side);
  camTween = {
    p0: camera.position.clone(),
    t0: controls.target.clone(),
    f0: camera.fov,
    p1: v.pos,
    t1: v.target,
    f1: v.fov,
    start: performance.now(),
    dur,
  };
}

/* ==========================================================================
   UI 構築（ゲージ・記録）
   ========================================================================== */

function buildGauges() {
  ui.axisGroups.innerHTML = '';
  const refs0 = BASES[state.basis].refs;
  for (const g of GROUPS) {
    const sec = document.createElement('section');
    sec.className = 'axis-group';
    sec.dataset.group = g.id;

    const head = document.createElement('header');
    head.className = 'group-head';
    const arcRef0 = g.axes.reduce((s, k) => s + refs0[k], 0);
    head.innerHTML = `<h3>${g.label}${g.note ? `<span class="tag">${g.note}</span>` : ''}</h3>`
      + `<span class="group-arc" data-tone="neutral">${g.arcLabel}<b>0°</b><i>/${arcRef0}°</i></span>`;
    sec.appendChild(head);

    const grid = document.createElement('div');
    grid.className = 'axis-grid';
    for (const key of g.axes) {
      const ax = AXES[key];
      const card = document.createElement('article');
      card.className = 'axis-card';
      card.dataset.axis = key;
      card.dataset.tone = 'neutral';
      card.innerHTML = `
        <div class="axis-top">
          <span class="axis-name">${ax.label}</span>
          <span class="axis-value"><b>0</b><i>°</i></span>
        </div>
        <button type="button" class="gauge" style="--ref:50%;--val:0%" title="${ax.label}：クリックで参考値まで移動">
          <span class="gauge-track"><span class="gauge-zone"></span><span class="gauge-zone-b"></span></span>
          <span class="gauge-fill"></span><span class="gauge-tick"></span><span class="gauge-thumb"></span>
        </button>
        <div class="axis-bottom">
          <span class="axis-chip">中立</span>
          <span class="axis-hint">参考 ${refs0[key]}°</span>
        </div>`;
      grid.appendChild(card);
      const gauge = $('.gauge', card);
      ui.cards[key] = {
        root: card,
        value: $('.axis-value b', card),
        gauge,
        chip: $('.axis-chip', card),
        hint: $('.axis-hint', card),
        lastVal: null,
        lastChip: null,
        lastHint: null,
      };
      gauge.addEventListener('click', () => jumpToRef(key));
    }
    sec.appendChild(grid);
    ui.axisGroups.appendChild(sec);
    ui.arcs[g.id] = {
      chip: $('.group-arc', sec),
      b: $('.group-arc b', sec),
      i: $('.group-arc i', sec),
      lastVal: null,
      lastRef: null,
    };
  }
}

function buildBasisSelect() {
  ui.basisSelect.innerHTML = '';
  for (const id of BASIS_ORDER) {
    const o = document.createElement('option');
    o.value = id;
    o.textContent = BASES[id].label;
    ui.basisSelect.appendChild(o);
  }
  ui.basisSelect.value = state.basis;
}

const pctOf = (v, lim) => `${clamp((v / lim) * 100, 0, 100).toFixed(2)}%`;

function updateAxisCard(key, r) {
  const c = ui.cards[key];
  if (!c) return;
  const rv = Math.round(r.value);
  if (c.lastVal !== rv) { c.value.textContent = String(rv); c.lastVal = rv; }
  c.root.dataset.tone = r.tone;
  c.gauge.style.setProperty('--val', pctOf(r.value, r.limit));
  c.gauge.style.setProperty('--ref', pctOf(r.ref, r.limit));

  const chip = r.atLimit ? '可動上限' : r.label;
  if (c.lastChip !== chip) { c.chip.textContent = chip; c.lastChip = chip; }

  let hint;
  if (r.value < 0.5) hint = `参考 ${r.ref}°`;
  else if (r.ratio < 1) hint = `あと ${Math.ceil(r.ref - r.value)}°`;
  else if (r.value - r.ref < 0.5) hint = '参考値クリア';
  else hint = `参考値 +${Math.round(r.value - r.ref)}°`;
  if (c.lastHint !== hint) { c.hint.textContent = hint; c.lastHint = hint; }

  c.gauge.setAttribute('aria-label', `${AXES[key].label} ${rv}度。クリックで参考値 ${r.ref}度まで移動`);
}

function updateArcChip(id, arc) {
  const el = ui.arcs[id];
  if (!el) return;
  const v = Math.round(arc.value);
  if (el.lastVal !== v) { el.b.textContent = `${v}°`; el.lastVal = v; }
  if (el.lastRef !== arc.ref) { el.i.textContent = `/${arc.ref}°`; el.lastRef = arc.ref; }
  el.chip.dataset.tone = arc.tone;
}

// 計測対象は「いま動かしている手」。両手を同時に動かしているときは操作中の側を表示する。
function measuredSide() {
  const list = activeDrags();
  if (list.length) return list.find((d) => d.side === state.side)?.side || list[0].side;
  return state.side;
}

function refreshUI() {
  const refs = BASES[state.basis].refs;
  const side = measuredSide();
  const sum = summarize(state.angles[side], refs);
  lastSummary = sum;
  for (const k of AXIS_ORDER) updateAxisCard(k, sum.axes[k]);
  for (const g of GROUPS) updateArcChip(g.id, sum.arcs[g.id]);
  if (ui.panelMeta) ui.panelMeta.textContent = SIDES[side].label;
}

/* ==========================================================================
   記録（localStorage）
   ========================================================================== */

const EMPTY_LOG_SVG = `<svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="4" width="20" height="24" rx="4"/><path d="M11 12h10M11 17h10M11 22h6"/></svg>`;

function loadLog() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter((e) => e && typeof e === 'object' && e.id && e.at && e.angles && (e.side === 'right' || e.side === 'left')).slice(0, 200);
  } catch {
    return [];
  }
}

function saveLog() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state.log)); } catch { /* 容量超過などは無視 */ }
}

function entryHTML(e) {
  const angles = AXIS_ORDER.map((k) => {
    const v = e.angles?.[k] ?? 0;
    return `<span class="${v < 0.5 ? 'zero' : ''}">${AXES[k].label}<b>${Math.round(v)}°</b></span>`;
  }).join('');
  const a = e.arcs || {};
  const arcs = `屈伸 ${Math.round(a.flexext?.value ?? 0)}/${a.flexext?.ref ?? '-'}° ・ 橈尺 ${Math.round(a.deviation?.value ?? 0)}/${a.deviation?.ref ?? '-'}° ・ 回旋 ${Math.round(a.rotation?.value ?? 0)}/${a.rotation?.ref ?? '-'}°`;
  const tone = ['normal', 'mild', 'moderate', 'severe'].includes(e.overall) ? e.overall : 'neutral';
  return `<article class="log-item" data-id="${e.id}" data-tone="${tone}">
    <header>
      <span class="log-time">${formatTime(e.at)}</span>
      <span class="log-side">${SIDES[e.side]?.short ?? '?'}</span>
      <span class="log-overall">${e.overallLabel ?? '—'}</span>
      <button type="button" class="log-del" aria-label="この記録を削除">×</button>
    </header>
    <div class="log-angles">${angles}</div>
    <div class="log-arcs">${arcs}</div>
  </article>`;
}

function renderLog() {
  const n = state.log.length;
  ui.logCount.textContent = String(n);
  ui.logCountDock.textContent = String(n);
  ui.exportBtn.disabled = n === 0;
  ui.clearBtn.disabled = n === 0;
  if (!n) {
    ui.logList.innerHTML = `<div class="log-empty">${EMPTY_LOG_SVG}<p>まだ記録がありません。<br><b>「現在値を記録」</b>で、いまの角度を保存できます。</p></div>`;
    return;
  }
  ui.logList.innerHTML = state.log.map(entryHTML).join('');
}

function recordCurrent() {
  if (!rig) return;
  const refs = BASES[state.basis].refs;
  const angles = state.angles[state.side];
  const sum = summarize(angles, refs);
  if (!sum.tested.length) {
    toast('手首をドラッグしてから記録してください');
    return;
  }
  const entry = makeEntry(angles, refs, { side: state.side, basis: state.basis });
  state.log.unshift(entry);
  if (state.log.length > 200) state.log.length = 200;
  saveLog();
  renderLog();
  toast(`${SIDES[state.side].label}の可動域を記録しました（${entry.overallLabel}）`);
}

/* ==========================================================================
   トースト・コールアウト
   ========================================================================== */

let toastTimer = 0;
function toast(msg) {
  ui.toast.textContent = msg;
  ui.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ui.toast.classList.remove('show'), 2300);
}

const CALLOUT_GRAB_ICON = `<svg viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 2.4v13.2M2.4 9h13.2"/><path d="M6.9 4.5 9 2.4l2.1 2.1M6.9 13.5 9 15.6l2.1-2.1M4.5 6.9 2.4 9l2.1 2.1M13.5 6.9 15.6 9l-2.1 2.1"/></svg>`;

let calloutMode = null;

// ホバー時にだけ、短いヒントを添える（角度の数値は出さない）
function calloutHoverHTML() {
  const twist = state.dragMode === 'twist';
  return `<div class="callout-inner"><span class="co-mode">${twist ? '前腕回旋' : '手首'}</span>`
    + `<span class="co-hint">${CALLOUT_GRAB_ICON}${twist ? 'ドラッグして前腕をひねる' : 'ドラッグした位置へ手を届ける'}</span></div>`;
}

// ドラッグ中の表示は「動かしている手」だけを示す。数値・円形ハイライトは使わない。
function calloutDragHTML() {
  const side = state.side;
  return `<div class="callout-inner"><span class="co-mode">${SIDES[side].short}</span>`
    + `<span class="co-hint">${CALLOUT_GRAB_ICON}ドラッグ中</span></div>`;
}

function setCallout(mode, force = false) {
  if (!force && mode === calloutMode) return;
  calloutMode = mode;
  if (!mode) {
    ui.callout.classList.remove('show');
    return;
  }
  ui.callout.innerHTML = mode === 'hover' ? calloutHoverHTML() : calloutDragHTML();
  ui.callout.classList.add('show');
}

const _scr = { x: 0, y: 0, z: 0 };
const _anchor = new THREE.Vector3();

function updateCalloutPosition() {
  if (!calloutMode || !rig) {
    ui.callout.classList.remove('show');
    return;
  }
  // ドラッグ中なら動かしている手、ホバー中ならホバーしている手を追う
  const d = primaryDrag();
  const side = d ? d.side : (state.hoverSide || state.side);
  const r = rig[side];
  r.hand.getWorldPosition(_anchor);
  _anchor.y += 0.05;
  toScreen(_anchor, _scr);
  const inside = _scr.z < 1 && _scr.x > 10 && _scr.x < viewW - 10 && _scr.y > 36 && _scr.y < viewH - 10;
  if (!inside) {
    ui.callout.classList.remove('show');
    return;
  }
  // 画面の端でも吹き出しがはみ出さないように左右・上を寄せる
  const half = (ui.callout.offsetWidth || 180) / 2 + 8;
  const cx = clamp(_scr.x, half, Math.max(half, viewW - half));
  const cy = Math.max(_scr.y - 8, (ui.callout.offsetHeight || 56) + 42);
  ui.callout.style.left = `${cx.toFixed(1)}px`;
  ui.callout.style.top = `${cy.toFixed(1)}px`;
  ui.callout.classList.add('show');
}

/* ==========================================================================
   当たり判定・ドラッグ操作
   ========================================================================== */

const _pv = new THREE.Vector3();
function toScreen(v, out) {
  _pv.copy(v).project(camera);
  out.x = (_pv.x * 0.5 + 0.5) * viewW;
  out.y = (-_pv.y * 0.5 + 0.5) * viewH;
  out.z = _pv.z;
  return out;
}

function tipWorld(sideKey, out) {
  const r = rig[sideKey];
  out.copy(r.rest.tip).sub(r.rest.W);
  return r.hand.localToWorld(out);
}

const raycaster = new THREE.Raycaster();
const _ndc = new THREE.Vector2();

const _vA = new THREE.Vector3();
const _vB = new THREE.Vector3();
const _vC = new THREE.Vector3();
const _vD = new THREE.Vector3();
const _vE = new THREE.Vector3();

function setRay(clientX, clientY) {
  const rect = ui.canvas.getBoundingClientRect();
  _ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  _ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(_ndc, camera);
  return raycaster.ray;
}

// いまの姿勢での手首位置
function wristWorld(sideKey, out) {
  return rig[sideKey].hand.getWorldPosition(out);
}

// 手のひら〜指先を包む 3 球へのレイ距離で判定（メッシュとのレイキャストより高速で安定）
// 返り値: 最も近い手（'right' / 'left'）または null
function hitTestHand(clientX, clientY) {
  if (!rig) return null;
  const ray = setRay(clientX, clientY);
  let best = null;
  let bestD = Infinity;
  for (const side of ['right', 'left']) {
    const r = rig[side];
    const W = wristWorld(side, _vC);
    const tip = tipWorld(side, _vA);
    const f = _vB.copy(tip).sub(W).normalize();
    const d1 = Math.sqrt(ray.distanceSqToPoint(_vD.copy(W)));
    if (d1 > 0.042) {
      const d2 = Math.sqrt(ray.distanceSqToPoint(_vD.copy(W).addScaledVector(f, 0.072)));
      if (d2 > 0.062) {
        const d3 = Math.sqrt(ray.distanceSqToPoint(_vD.copy(W).addScaledVector(f, 0.132)));
        if (d3 > 0.05) continue;
        bestD = Math.min(bestD, d3 - 0.05);
        best = side;
        continue;
      }
      bestD = Math.min(bestD, d2 - 0.062);
      best = side;
      continue;
    }
    bestD = Math.min(bestD, d1 - 0.042);
    best = side;
  }
  return best;
}

// マウス位置に最も近い「手の軸（手首→指先）上の点」を掴む。
// 返り値の local は手首からのレスト座標オフセット（hand.localToWorld で現在位置になる）。
function handGrabPoint(clientX, clientY, sideKey = state.side) {
  const r = rig[sideKey];
  const ray = setRay(clientX, clientY);
  const W = wristWorld(sideKey, _vC);
  const tip = tipWorld(sideKey, _vA);
  const f = _vB.copy(tip).sub(W).normalize();
  // 直線（手の軸）とレイの最近接点を求める
  const w0 = _vD.copy(W).sub(ray.origin);
  const b = f.dot(ray.direction);
  const den = 1 - b * b;
  let s;
  if (den > 1e-4) {
    const d0 = f.dot(w0);
    const e = ray.direction.dot(w0);
    s = (b * e - d0) / den;
  } else {
    s = -f.dot(w0);
  }
  s = clamp(s, -0.03, 0.165);
  const world = new THREE.Vector3().copy(W).addScaledVector(f, s);
  const local = r.rest.f.clone().multiplyScalar(s);
  return { local, world, s };
}

// レスト座標の手の点 → 現在のワールド位置
function grabWorld(sideKey, gLocal, out = new THREE.Vector3()) {
  out.copy(gLocal);
  return rig[sideKey].hand.localToWorld(out);
}

function worldToScreen(v, out = { x: 0, y: 0, z: 0 }) {
  return toScreen(v, out);
}

function flashLimit() {
  const t = performance.now();
  if (t - lastFlash < 420) return;
  lastFlash = t;
  const p = ui.gaugePanel;
  p.classList.remove('limit-hit');
  void p.offsetWidth;
  p.classList.add('limit-hit');
}

const _target = new THREE.Vector3();

// マウス位置 → ドラッグ平面（掴んだ瞬間の手の点を通り、カメラに正対する面）上の 3D ターゲット
function dragTargetFromPointer(d, clientX, clientY, out) {
  const ray = setRay(clientX, clientY);
  if (!ray.intersectPlane(d.plane, out)) return false;
  if (out.y < FLOOR_Y) {
    // 床より下を指したときは、レイと床（y = FLOOR_Y）の交点を目標にする。
    // ドラッグ平面の交点をそのまま床の高さへ持ち上げると、画面上でマウスからずれてしまう。
    const dy = ray.direction.y;
    const t = Math.abs(dy) > 1e-5 ? (FLOOR_Y - ray.origin.y) / dy : -1;
    if (t > 0) out.copy(ray.origin).addScaledVector(ray.direction, t);
    else out.y = FLOOR_Y;
  }
  return true;
}

// 体の内側に入ってしまうターゲットは外へ逃がす（手首だけでなく手のひら・指先も含めて貫通しない）
function keepTargetOutsideBody(p, sideKey, gLocal) {
  solver.pushHandTargetOutOfBody(p, sideKey, gLocal);
}

// ドラッグ中の 1 本の指を処理する（角度の更新のみ）
function handleDragMove(e, d) {
  if (!d) return;
  const dx = e.clientX - d.x;
  const dy = e.clientY - d.y;
  if (dx === 0 && dy === 0) return;
  d.x = e.clientX;
  d.y = e.clientY;
  d.moved += Math.abs(dx) + Math.abs(dy);
  if (e.shiftKey) d.twist = true;

  const a = state.angles[d.side];
  let hitLimit = false;

  if (d.twist) {
    // 前腕回旋は「ひねる」操作なので、画面の左右ドラッグをそのまま回転角へ対応させる
    // （右へ＝回内／左へ＝回外、0.5°/px）。カメラの向きに依存しない。
    // 左右どちらへドラッグしても回旋。縦ドラッグのみの場合は下＝回内／上＝回外。
    const primary = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
    const dTw = clamp(primary * TWIST_DEG_PER_PX, -12, 12);
    grabWorld(d.side, d.gLocal, _target); // 回旋前の掴んだ点
    const keep = _target.clone();
    const res = setSigned(a, 'twist', signedOf(a, 'twist') + dTw);
    hitLimit = res.clamped;
    // 新しい回旋をいったん反映してから、掴んだ点が動かないよう体だけで合わせ直す
    applyPose(d.side);
    d.target.copy(keep);
    d.residual = solver.solve(keep, d.gLocal, { sideKey: d.side, lockWrist: true });
  } else {
    // 手の掴んだ点を、マウス位置（3D ターゲット）へ届ける。
    // 手首の可動域で足りないぶんは、肘・肩・体幹・しゃがみ・開脚・全身移動で補う。
    if (!dragTargetFromPointer(d, e.clientX, e.clientY, _target)) return;
    d.rawTarget = _target.clone();
    d.depthShift = 0;
    d.target.copy(_target);
    keepTargetOutsideBody(d.target, d.side, d.gLocal);
    const sF = signedOf(a, 'flexExt');
    const sD = signedOf(a, 'dev');
    hitLimit = sF >= AXES.flex.limit - 0.05 || sF <= -AXES.ext.limit + 0.05
      || sD >= AXES.radial.limit - 0.05 || sD <= -AXES.ulnar.limit + 0.05;
  }

  if (hitLimit) flashLimit();
}

// すべてのドラッグをまとめて解く（両手が同時に動いているときは同じ体で 2 つの目標を追従）
function solveAllDrags() {
  const list = activeDrags();
  if (!list.length) return;
  const items = [];
  for (const d of list) {
    if (d.twist) continue; // 回旋は角度のみ（体への追従は lockWrist  個別に）
    items.push({ side: d.side, target: d.target, gLocal: d.gLocal });
  }
  // 画面上のマウス位置は変えずに、カメラ手前側へ奥行きだけ追いやって
  // 腕が脚を貫かない位置を探す（しゃがむと太腿が手の奥へ回り込むため）
  const depthPass = (resolve) => {
    for (let pass = 0; pass < 6; pass++) {
      resolve();
      applyPose(state.side);
      const worst = list
        .filter((d) => !d.twist)
        .map((d) => ({ d, clr: solver.armClearanceWorld(d.side) }))
        .sort((a, b) => a.clr - b.clr)[0];
      if (!worst || worst.clr >= 0.0005) break;
      const d = worst.d;
      const start = (d.depthShift || 0) + 0.02;
      if (start > 0.24) break;
      const rayDir = setRay(d.x, d.y).direction.clone();
      // カメラレイ上の点へだけ寄せる（画面上の位置を変えない）
      const cand = (d.rawTarget || d.target).clone().addScaledVector(rayDir, -start);
      d.target.copy(cand);
      d.depthShift = start;
      const it = items.find((x) => x.side === d.side);
      if (it) it.target = cand;
    }
  };
  if (items.length === 1) {
    const it = items[0];
    const d = state.drags[it.side];
    depthPass(() => { d.residual = solver.solve(it.target, it.gLocal, { sideKey: it.side }); });
  } else if (items.length > 1) {
    depthPass(() => {
      const err = solver.solveTwo(items);
      for (const it of items) state.drags[it.side].residual = err;
    });
  }
  applyPose(state.side);
  refreshUI();
}

function setHover(v, side = null) {
  const changed = state.hover !== v || state.hoverSide !== side;
  state.hover = v;
  state.hoverSide = side;
  if (!changed) return;
  ui.canvas.classList.toggle('can-grab', v && !activeDrags().length);
  if (!activeDrags().length) setCallout(v ? 'hover' : null);
}

function updateHover(clientX, clientY) {
  if (activeDrags().length) return;
  const side = hitTestHand(clientX, clientY);
  setHover(!!side, side);
}

function endDrag(e) {
  const list = activeDrags();
  if (!list.length) return;
  let d = null;
  if (e && e.pointerId !== undefined) d = list.find((x) => x.id === e.pointerId) || null;
  else d = list[list.length - 1];
  if (!d) return;

  delete state.drags[d.side];
  try { ui.canvas.releasePointerCapture(d.id); } catch { /* noop */ }
  if (!activeDrags().length) {
    controls.enabled = true;
    ui.canvas.classList.remove('grabbing');
    setCallout(null);
    if (e && typeof e.clientX === 'number' && e.target === ui.canvas) {
      state.hover = false;
      updateHover(e.clientX, e.clientY);
    } else {
      state.hover = false;
      ui.canvas.classList.remove('can-grab');
    }
  }
}

// --- グローバルポインタハンドラ（capture 段階で OrbitControls より先に処理） ---
// ポインタ（マウス・タッチ・ペン）ごとに独立してドラッグを持つので、両手を同時に動かせる。

window.addEventListener('pointerdown', (e) => {
  if (!ready) return;
  if (e.target !== ui.canvas) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  const side = hitTestHand(e.clientX, e.clientY);
  if (!side || state.drags[side]) {
    if (!side) { camTween = null; angleTween = null; }
    return; // 背景ドラッグ → OrbitControls に任せる
  }
  e.stopPropagation();
  e.preventDefault();
  camTween = null;
  angleTween = null;
  poseTween = null;
  controls.enabled = false;
  state.side = side; // 計測値パネルに出す側

  // 掴んだ点（手の軸上でポインタに最も近い点）と、ドラッグ平面を決める。
  // 平面は掴んだ瞬間の手の点を通り、カメラの視線に正対する面。
  const grab = handGrabPoint(e.clientX, e.clientY, side);
  const normal = camera.getWorldDirection(new THREE.Vector3());
  const target = grab.world.clone();
  state.drags[side] = {
    id: e.pointerId, side, x: e.clientX, y: e.clientY,
    twist: e.shiftKey || state.dragMode === 'twist', moved: 0,
    gLocal: grab.local, plane: new THREE.Plane().setFromNormalAndCoplanarPoint(normal, target),
    target, rawTarget: target.clone(), depthShift: 0, residual: 0,
  };
  try { ui.canvas.setPointerCapture(e.pointerId); } catch { /* noop */ }
  state.hover = false;
  ui.canvas.classList.remove('can-grab');
  ui.canvas.classList.add('grabbing');
  setCallout('drag', true);
  refreshUI();
}, true);

window.addEventListener('pointermove', (e) => {
  if (!ready) return;
  const d = activeDrags().find((x) => x.id === e.pointerId);
  if (d) {
    e.stopPropagation();
    handleDragMove(e, d);
    solveAllDrags();
    return;
  }
  if (e.target === ui.canvas) updateHover(e.clientX, e.clientY);
  else if (state.hover) setHover(false);
}, true);

window.addEventListener('pointerup', endDrag, true);
window.addEventListener('pointercancel', endDrag, true);
window.addEventListener('blur', () => endDrag());
ui.canvas.addEventListener('pointerleave', () => { if (!activeDrags().length) setHover(false); });

/* ==========================================================================
   操作（基準値・記録・キーボード）
   ========================================================================== */

// 計測値パネルは普段は畳んでおき、「計測値」を押したときだけ開く
function setGaugeOpen(open) {
  ui.gaugePanel.classList.toggle('collapsed', !open);
  ui.gaugeToggle.setAttribute('aria-expanded', String(open));
  applyViewOffset();
  refreshUI();
}
function toggleGauge() { setGaugeOpen(ui.gaugePanel.classList.contains('collapsed')); }

// 計測する手（数値パネルの表示とキーボード操作の対象）
function setSide(key) {
  if (!SIDES[key] || state.side === key) return;
  state.side = key;
  state.hover = false;
  ui.canvas.classList.remove('can-grab');
  setCallout(null);
  refreshUI();
}

function setView(name) {
  state.view = name;
  tweenCamera(name, 760);
}

function setBasis(id) {
  if (!BASES[id] || state.basis === id) return;
  state.basis = id;
  ui.basisSelect.value = id;
  refreshUI();
}

function tweenAngles(target, dur = 560) {
  const cur = state.angles[measuredSide()];
  angleTween = { from: { ...cur }, to: { ...cur, ...target }, start: performance.now(), dur };
}

function jumpToRef(key) {
  if (!ready) return;
  const refs = BASES[state.basis].refs;
  const c = CHANNELS[AXES[key].channel];
  tweenAngles({ [c.pos]: 0, [c.neg]: 0, [key]: refs[key] }, 560);
}

// ニュートラル（立ち姿勢）へ戻す。両手の角度・姿勢・位置をすべて元に戻す。
function resetSide() {
  if (!ready) return;
  const dur = 520;
  state.angles.right = zeroAngles();
  state.angles.left = zeroAngles();
  angleTween = null;
  // 体全体で補っていた姿勢（前屈・しゃがみ・開脚・リラックス・移動など）もニュートラルへ戻す
  for (const k of ['left', 'right']) {
    solver.arms[k].relaxArmSet = false;
    solver.arms[k].handW = 0;
  }
  if (solver.active) {
    poseTween = { solver, from: solver.snapshot(), to: ReachSolver.neutralSnapshot(), start: performance.now(), dur, end: 'reset' };
  }
  state.pose = 'stand';
  ui.relaxBtn.setAttribute('aria-pressed', 'false');
  refreshUI();
}

// 立ち（ニュートラル）／リラックス（尻餅をついて足を広げた姿勢）の切り替え
function setPose(name) {
  if (!ready) return;
  if (name === 'relax') {
    for (const k of ['left', 'right']) {
      solver.arms[k].relaxArmSet = false;
      solver.arms[k].handW = 1;
    }
    angleTween = null;
    // リラックス姿勢は両手を太腿に置くので、計測中の手首角度は 0 に戻す
    state.angles.right = zeroAngles();
    state.angles.left = zeroAngles();
    const to = solver.relaxSnapshot();
    poseTween = { solver, from: solver.snapshot(), to, start: performance.now(), dur: 950, end: 'keep' };
    state.pose = 'relax';
    ui.relaxBtn.setAttribute('aria-pressed', 'true');
    if (state.view !== 'full') setView('full');
    refreshUI();
    toast('リラックス：尻餅をついて足を広げた姿勢。手はドラッグで動かせます');
  } else {
    resetSide(); // 立ち姿勢（ニュートラル）へ戻す
  }
}

ui.resetBtn.addEventListener('click', resetSide);
ui.relaxBtn.addEventListener('click', () => setPose(state.pose === 'relax' ? 'stand' : 'relax'));
ui.gaugeToggle.addEventListener('click', (e) => { e.stopPropagation(); toggleGauge(); });
ui.gaugeClose.addEventListener('click', () => setGaugeOpen(false));
ui.basisSelect.addEventListener('change', () => setBasis(ui.basisSelect.value));
ui.recordBtn.addEventListener('click', recordCurrent);

ui.logList.addEventListener('click', (e) => {
  const btn = e.target.closest('.log-del');
  if (!btn) return;
  const item = btn.closest('.log-item');
  const id = item?.dataset.id;
  if (!id) return;
  state.log = state.log.filter((x) => x.id !== id);
  saveLog();
  renderLog();
  toast('記録を削除しました');
});

ui.exportBtn.addEventListener('click', () => {
  if (!state.log.length) { toast('書き出す記録がありません'); return; }
  const csv = '﻿' + toCSV([...state.log].reverse());
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const a = document.createElement('a');
  a.href = url;
  a.download = `wrist-rom_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
  toast(`CSVを書き出しました（${state.log.length}件）`);
});

ui.clearBtn.addEventListener('click', () => {
  if (!state.log.length) { toast('削除する記録がありません'); return; }
  state.log = [];
  saveLog();
  renderLog();
  toast('記録をすべて削除しました');
});

ui.logToggle.addEventListener('click', () => ui.logPanel.classList.toggle('open'));
ui.logClose.addEventListener('click', () => ui.logPanel.classList.remove('open'));

ui.wardrobeToggle.addEventListener('click', (e) => {
  e.stopPropagation();
  setWardrobeOpen(!ui.wardrobePanel.classList.contains('open'));
});
ui.wardrobeClose.addEventListener('click', () => setWardrobeOpen(false));

function closeHelp() {
  ui.helpPop.hidden = true;
  ui.helpBtn.setAttribute('aria-expanded', 'false');
}
ui.helpBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const open = ui.helpPop.hidden;
  ui.helpPop.hidden = !open;
  ui.helpBtn.setAttribute('aria-expanded', String(open));
});
document.addEventListener('pointerdown', (e) => {
  if (ui.helpPop.hidden) return;
  if (ui.helpPop.contains(e.target) || e.target === ui.helpBtn || ui.helpBtn.contains(e.target)) return;
  closeHelp();
});

window.addEventListener('keydown', (e) => {
  if (!ready) return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA')) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const a = state.angles[measuredSide()];
  const step = 2;
  let handled = true;
  switch (e.key) {
    case 'ArrowUp': setSigned(a, 'flexExt', signedOf(a, 'flexExt') - step); break;      // 背屈
    case 'ArrowDown': setSigned(a, 'flexExt', signedOf(a, 'flexExt') + step); break;    // 掌屈
    case 'ArrowRight':
      if (e.shiftKey) setSigned(a, 'twist', signedOf(a, 'twist') + step);
      else setSigned(a, 'dev', signedOf(a, 'dev') + step);
      break;
    case 'ArrowLeft':
      if (e.shiftKey) setSigned(a, 'twist', signedOf(a, 'twist') - step);
      else setSigned(a, 'dev', signedOf(a, 'dev') - step);
      break;
    case 'r': case 'R': resetSide(); break;
    case 'p': case 'P': setPose(state.pose === 'relax' ? 'stand' : 'relax'); break;
    case 'g': case 'G': toggleGauge(); break;
    case 'w': case 'W': setWardrobeOpen(!ui.wardrobePanel.classList.contains('open')); break;
    case 'Escape':
      closeHelp();
      ui.logPanel.classList.remove('open');
      setWardrobeOpen(false);
      setGaugeOpen(false);
      handled = false;
      break;
    default: handled = false;
  }
  if (handled) {
    e.preventDefault();
    angleTween = null;
    poseTween = null;
    applyPose(measuredSide());
    refreshUI();
  }
});


/* ==========================================================================
   リサイズ・レンダーループ
   ========================================================================== */

// パネルに隠れない領域の中央に被写体が来るよう、投影を画面内でずらす
function applyViewOffset() {
  const w = viewW;
  const h = viewH;
  let dx = 0;   // 被写体を右へ動かす量 [px]
  let dy = 0;   // 被写体を上へ動かす量 [px]
  const expanded = !ui.gaugePanel.classList.contains('collapsed');
  const g = ui.gaugePanel.getBoundingClientRect();
  if (w <= 920) {
    if (expanded) {
      const topEdge = 62;
      const visibleH = Math.max(140, g.top - topEdge);
      const centerY = topEdge + visibleH / 2;
      dy = h / 2 - centerY;
    }
  } else if (w <= 1260) {
    if (expanded) dx = g.right / 2;
  } else if (expanded) {
    const l = ui.logPanel.getBoundingClientRect().left;
    dx = (g.right + l) / 2 - w / 2;
  }
  if (Math.abs(dx) < 2 && Math.abs(dy) < 2) camera.clearViewOffset();
  else camera.setViewOffset(w, h, -dx, dy, w, h);
  camera.updateProjectionMatrix();
}

function resize() {
  viewW = ui.stage.clientWidth || window.innerWidth;
  viewH = ui.stage.clientHeight || window.innerHeight;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(viewW, viewH, false);
  camera.aspect = viewW / viewH;
  applyViewOffset();
}
window.addEventListener('resize', resize);

function tick(now) {
  requestAnimationFrame(tick);

  if (camTween) {
    const k = Math.min(1, (now - camTween.start) / camTween.dur);
    const e = easeInOutCubic(k);
    camera.position.lerpVectors(camTween.p0, camTween.p1, e);
    controls.target.lerpVectors(camTween.t0, camTween.t1, e);
    camera.fov = camTween.f0 + (camTween.f1 - camTween.f0) * e;
    camera.updateProjectionMatrix();
    if (k >= 1) camTween = null;
  }

  if (poseTween) {
    const k = Math.min(1, (now - poseTween.start) / poseTween.dur);
    const e = easeInOutCubic(k);
    poseTween.solver.lerpSnapshot(poseTween.from, poseTween.to, e);
    if (k >= 1) {
      const end = poseTween.end;
      if (end === 'reset') poseTween.solver.resetInstant(); // active=false に戻し、以降は手首の角度だけを反映
      poseTween = null;
      applyPose(state.side);
      // 姿勢が変わったので全身ビューの枠を取り直す
      if (state.view === 'full') tweenCamera('full', 640);
    }
    applyPose(state.side);
    refreshUI();
  }

  if (angleTween) {
    const k = Math.min(1, (now - angleTween.start) / angleTween.dur);
    const e = easeInOutCubic(k);
    const cur = state.angles[state.side];
    for (const key of AXIS_ORDER) cur[key] = angleTween.from[key] + (angleTween.to[key] - angleTween.from[key]) * e;
    if (k >= 1) angleTween = null;
    applyPose(state.side);
    refreshUI();
  }

  controls.update();
  if (rig) {
    if (groundShadow) {
      rig.core.hips.getWorldPosition(_shadowPos);
      groundShadow.position.x = _shadowPos.x;
      groundShadow.position.z = _shadowPos.z + 0.03;
    }
  }
  updateCalloutPosition();
  renderer.render(scene, camera);
}

const _shadowPos = new THREE.Vector3();

/* ==========================================================================
   初期化
   ========================================================================== */

function init() {
  buildBasisSelect();
  buildGauges();
  state.log = loadLog();
  renderLog();
  refreshUI();
  setGaugeOpen(false);
  resize(); // ゲージを構築した後のレイアウトで投影オフセットを計算する
  requestAnimationFrame(tick);
}

init();
