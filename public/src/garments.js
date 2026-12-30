// garments.js — 実ブランド商品画像から生成する 3D 試着アイテム
// BodySkin のレスト形状・スキンウェイトを直接複製・クリッピングして garments を作るため、
// 既存の全身 IK・しゃがみ・リラックス・両手ドラッグに完全追従する。

import * as THREE from 'three';

const normBone = (name) => String(name).replace(/[^A-Za-z0-9_]/g, '').replace(/^mixamorig_?/i, '');

const TORSO = new Set(['Hips', 'Spine', 'Spine1', 'Spine2']);
const LEGS = new Set(['LeftUpLeg', 'RightUpLeg', 'LeftLeg', 'RightLeg']);
const ARMS = new Set(['LeftShoulder', 'RightShoulder', 'LeftArm', 'RightArm', 'LeftForeArm', 'RightForeArm']);
const UPPER_ARMS = new Set(['LeftShoulder', 'RightShoulder', 'LeftArm', 'RightArm']);

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// BodySkin からレスト頂点・法線・UV・スキン情報を読み出す
function readBody(bodyMesh) {
  const g = bodyMesh.geometry;
  const pos = g.attributes.position.array;
  const nrm = g.attributes.normal.array;
  const uv = g.attributes.uv.array;
  const ji = g.attributes.skinIndex.array;
  const jw = g.attributes.skinWeight.array;
  const idx = g.index ? g.index.array : null;
  const bones = bodyMesh.skeleton.bones.map((b) => normBone(b.name));
  const dom = new Array(pos.length / 3);
  for (let i = 0; i < dom.length; i++) {
    let best = 0, bw = -1;
    for (let c = 0; c < 4; c++) {
      const w = jw[i * 4 + c];
      if (w > bw) { bw = w; best = ji[i * 4 + c]; }
    }
    dom[i] = bones[best] || '';
  }
  return { pos, nrm, uv, ji, jw, idx, bones, dom, count: dom.length };
}

function vertAt(body, i) {
  const i3 = i * 3, i4 = i * 4, i2 = i * 2;
  return {
    p: [body.pos[i3], body.pos[i3 + 1], body.pos[i3 + 2]],
    n: [body.nrm[i3], body.nrm[i3 + 1], body.nrm[i3 + 2]],
    uv: [body.uv[i2], body.uv[i2 + 1]],
    ji: [body.ji[i4], body.ji[i4 + 1], body.ji[i4 + 2], body.ji[i4 + 3]],
    jw: [body.jw[i4], body.jw[i4 + 1], body.jw[i4 + 2], body.jw[i4 + 3]],
    bone: body.dom[i],
  };
}

function lerpVert(a, b, t) {
  const mix3 = (x, y) => [x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t];
  const ji = [a.ji[0], a.ji[1], a.ji[2], a.ji[3]];
  const jw = [
    a.jw[0] + (b.jw[0] - a.jw[0]) * t, a.jw[1] + (b.jw[1] - a.jw[1]) * t,
    a.jw[2] + (b.jw[2] - a.jw[2]) * t, a.jw[3] + (b.jw[3] - a.jw[3]) * t,
  ];
  // 最大 4 ボーンへ丸める
  const pairs = ji.map((j, k) => ({ j, w: jw[k] }))
    .filter((x) => x.w > 1e-4)
    .sort((x, y) => y.w - x.w)
    .slice(0, 4);
  const sum = pairs.reduce((s, x) => s + x.w, 0) || 1;
  return {
    p: mix3(a.p, b.p), n: mix3(a.n, b.n),
    uv: [a.uv[0] + (b.uv[0] - a.uv[0]) * t, a.uv[1] + (b.uv[1] - a.uv[1]) * t],
    ji: [0, 1, 2, 3].map((k) => (pairs[k] ? pairs[k].j : 0)),
    jw: [0, 1, 2, 3].map((k) => (pairs[k] ? pairs[k].w / sum : 0)),
    bone: t < 0.5 ? a.bone : b.bone,
  };
}

function clipPoly(poly, evalF) {
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const fa = evalF(a), fb = evalF(b);
    if (fa >= 0) out.push(a);
    if ((fa >= 0) !== (fb >= 0)) {
      const t = clamp(fa / (fa - fb), 0, 1);
      out.push(lerpVert(a, b, t));
    }
  }
  return out;
}

// 衣類の種類ごとの「内側」判定（各制約の最小値 >= 0 で内側）
function maskFor(item) {
  const g = item.garment;
  const p = item.params || {};
  if (g === 'bra') {
    const hem = p.cami ? 1.01 : (p.hem ?? 1.065);
    const top = p.top ?? 1.245;
    return {
      allowed: (b) => TORSO.has(b),
      eval: (v) => Math.min(
        v.p[1] - hem, top - v.p[1], 0.185 - Math.abs(v.p[0]),
        // ネックライン（中央の首元を少し開ける）
        p.cami || v.p[1] < 1.205 ? 1 : Math.abs(v.p[0]) - 0.045
      ),
    };
  }
  if (g === 'brief') {
    const hem = p.hem ?? 0.735, top = p.top ?? 0.875;
    const rise = p.thong ? 0.10 : (p.hem < 0.725 ? 0.025 : 0.062);
    return {
      allowed: (b) => TORSO.has(b) || LEGS.has(b),
      eval: (v) => Math.min(
        // 股の中央を低く、脇へ向かって高くカーブさせた脚ぐり
        v.p[1] - (hem + rise * clamp(Math.abs(v.p[0]) / 0.15, 0, 1)),
        top - v.p[1], 0.185 - Math.abs(v.p[0]),
        p.thong ? (v.p[1] - 0.80) * 4 + (0.088 - Math.abs(v.p[0])) : 1
      ),
    };
  }
  if (g === 'cami') {
    const hem = p.hem ?? 0.91, top = p.top ?? 1.26;
    return {
      allowed: (b) => TORSO.has(b),
      eval: (v) => Math.min(
        v.p[1] - hem, top - v.p[1], 0.165 - Math.abs(v.p[0]),
        v.p[1] > 1.20 ? Math.hypot(v.p[0], (v.p[1] - 1.335) * 0.85) - 0.072 : 1
      ),
    };
  }
  if (g === 'tee') {
    const hem = p.hem ?? 0.90, top = p.top ?? 1.28;
    const sleeve = p.sleeve ?? 0.34;
    const armReach = 0.155 + sleeve * 0.39;
    return {
      allowed: (b) => TORSO.has(b) || ARMS.has(b),
      eval: (v) => {
        const isArm = ARMS.has(v.bone);
        const reach = isArm ? armReach - Math.abs(v.p[0]) : 0.175 - Math.abs(v.p[0]);
        const neck = v.p[1] > 1.20 && !isArm ? Math.hypot(v.p[0], (v.p[1] - 1.345) * 0.85) - 0.078 : 1;
        return Math.min(v.p[1] - hem, top - v.p[1], reach, neck);
      },
    };
  }
  if (g === 'pants') {
    const hem = p.hem ?? 0.09, top = p.top ?? 0.89;
    return {
      allowed: (b) => TORSO.has(b) || LEGS.has(b),
      eval: (v) => Math.min(v.p[1] - hem, top - v.p[1], 0.20 - Math.abs(v.p[0])),
    };
  }
  // dress: ボディス（スカートは専用の円錐メッシュを別途生成）
  const top = p.top ?? 1.25;
  return {
    allowed: (b) => TORSO.has(b),
    eval: (v) => Math.min(
      v.p[1] - 0.86, top - v.p[1], 0.165 - Math.abs(v.p[0]),
      v.p[1] > 1.20 ? Math.hypot(v.p[0], (v.p[1] - 1.335) * 0.85) - 0.072 : 1
    ),
  };
}

const MIN_OFFSET = { bra: 0.008, brief: 0.008, cami: 0.014, tee: 0.018, pants: 0.011, dress: 0.015 };

function offsetFor(v, item, stackOffset) {
  const g = item.garment, p = item.params || {};
  let off = Math.max(p.loose ?? 0, MIN_OFFSET[g] ?? 0.01) + stackOffset;
  if (g === 'bra' && p.cup && v.p[2] > 0.015 && v.p[1] > 1.08) {
    const dx = Math.min(Math.abs(v.p[0]) - 0.072, 0);
    const dy = v.p[1] - 1.165;
    const bulge = Math.exp(-((dx * dx + dy * dy) / 0.0052));
    off += p.cup * 0.65 * bulge * clamp((v.p[2] + 0.01) / 0.12, 0, 1);
  }
  if (g === 'cami' && p.cup && v.p[2] > 0.02 && v.p[1] > 1.10) {
    const dx = Math.abs(v.p[0]) - 0.072, dy = v.p[1] - 1.165;
    off += p.cup * 0.65 * Math.exp(-((dx * dx + dy * dy) / 0.0055)) * clamp((v.p[2] + 0.01) / 0.12, 0, 1);
  }
  let extraH = 0;
  if (p.flare) {
    const hem = p.hem ?? 0.09;
    const t = clamp((0.90 - v.p[1]) / Math.max(0.2, 0.90 - hem), 0, 1);
    extraH = p.flare * t;
  }
  return { off, extraH };
}

// 肩ひも（チューブ）を Spine2 にスキニングして追加
function addStraps(parts, body, thin, radius) {
  const spine2 = body.bones.indexOf('Spine2');
  if (spine2 < 0) return;
  for (const sign of [-1, 1]) {
    const pts = [
      new THREE.Vector3(sign * 0.078, 1.215, 0.105),
      new THREE.Vector3(sign * 0.092, 1.285, 0.055),
      new THREE.Vector3(sign * 0.095, 1.305, -0.010),
      new THREE.Vector3(sign * 0.088, 1.255, -0.072),
      new THREE.Vector3(sign * 0.074, thin ? 1.145 : 1.215, -0.092),
    ];
    const tube = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 18, radius, 6, false);
    const n = tube.attributes.position.count;
    const si = new Uint16Array(n * 4), sw = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) { si[i * 4] = spine2; sw[i * 4] = 1; }
    tube.setAttribute('skinIndex', new THREE.BufferAttribute(si, 4));
    tube.setAttribute('skinWeight', new THREE.BufferAttribute(sw, 4));
    parts.push(tube);
  }
}

// ワンピースのスカート：ウエストから裾へ滑らかに広がる一枚の布（股の窪みを再現しない）
function skirtGeometry(body, item, stackOffset) {
  const p = item.params || {};
  const yTop = 0.885, yHem = p.hem ?? 0.50;
  const flare = p.flare ?? 0.06;
  const off = Math.max(p.loose ?? 0, 0.015) + stackOffset;
  const rings = 12, segs = 48;
  const hipsI = body.bones.indexOf('Hips'), legL = body.bones.indexOf('LeftUpLeg'), legR = body.bones.indexOf('RightUpLeg');
  const pos = [], nrm = [], uv = [], si = [], sw = [], idx = [];
  for (let r = 0; r <= rings; r++) {
    const t = r / rings;
    const y = yTop + (yHem - yTop) * t;
    const rx = 0.135 + off + 0.025 * t + flare * t;
    const rz = 0.105 + off + 0.022 * t + flare * t;
    for (let s = 0; s <= segs; s++) {
      const a = (s / segs) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      const x = ca * rx, z = 0.012 + sa * rz;
      pos.push(x, y, z);
      const ny = 0.38 - 0.26 * t;
      const nl = Math.hypot(ca / rx, ny, sa / rz) || 1;
      nrm.push((ca / rx) / nl, ny / nl, (sa / rz) / nl);
      uv.push(s / segs, t);
      const leg = x >= 0 ? legL : legR;
      si.push(hipsI, leg >= 0 ? leg : hipsI, 0, 0);
      sw.push(0.85, leg >= 0 ? 0.15 : 0, 0, 0);
    }
  }
  const stride = segs + 1;
  for (let r = 0; r < rings; r++) for (let s = 0; s < segs; s++) {
    const a = r * stride + s, b = a + 1, c = a + stride, d = c + 1;
    idx.push(a, c, b, b, c, d);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4));
  g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

export class Wardrobe {
  constructor({ bodyMesh, catalog }) {
    this.bodyMesh = bodyMesh;
    this.catalog = catalog;
    this.body = readBody(bodyMesh);
    this.items = new Map(catalog.items.map((x) => [x.id, x]));
    this.worn = [];       // 着用中の item id
    this.cache = new Map(); // key -> { group, renderOrder }
    this.group = new THREE.Group();
    this.group.name = 'TryOnWardrobe';
    bodyMesh.add(this.group);
  }

  // 布の質感（画像から抽出した色に掛ける微細な織り目）
  makeMaterial(item) {
    const c = new THREE.Color(item.color || '#8fa9a4');
    const cv = document.createElement('canvas');
    cv.width = cv.height = 64;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 64, 64);
    const g = item.garment;
    if (g === 'bra' || g === 'brief') {
      ctx.fillStyle = 'rgba(0,0,0,0.035)';
      for (let y = 0; y < 64; y += 3) for (let x = 0; x < 64; x += 3) {
        if ((x + y) % 6 === 0) ctx.fillRect(x, y, 1, 1);
      }
    } else if (g === 'pants' && /jean|denim/i.test(item.title)) {
      ctx.fillStyle = 'rgba(0,0,0,0.05)';
      for (let y = 0; y < 64; y += 2) ctx.fillRect(0, y, 64, 1);
    } else {
      ctx.fillStyle = 'rgba(0,0,0,0.03)';
      for (let x = 0; x < 64; x += 2) ctx.fillRect(x, 0, 1, 64);
    }
    const tex = new THREE.CanvasTexture(cv);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(6, 6);
    tex.colorSpace = THREE.SRGBColorSpace;
    return new THREE.MeshStandardMaterial({
      color: c, map: tex, roughness: g === 'dress' && /silk/i.test(item.title) ? 0.55 : 0.88,
      metalness: 0.0, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
    });
  }

  buildGeometry(item, stackOffset = 0) {
    const body = this.body;
    const mask = maskFor(item);
    const positions = [], normals = [], uvs = [], sis = [], sws = [], indices = [];
    const baseCount = body.count;
    const idx = body.idx;
    const triN = idx ? idx.length / 3 : baseCount / 3;
    let vCount = 0;

    const boneIdx = (name) => body.bones.indexOf(name);
    const hipsI = boneIdx('Hips'), spine1I = boneIdx('Spine1');
    const upLegL = boneIdx('LeftUpLeg'), upLegR = boneIdx('RightUpLeg');

    const pushVert = (v) => {
      const { off, extraH } = offsetFor(v, item, stackOffset);
      let nx = v.n[0], ny = v.n[1], nz = v.n[2];
      const nl = Math.hypot(nx, ny, nz) || 1;
      nx /= nl; ny /= nl; nz /= nl;
      let px = v.p[0] + nx * off, py = v.p[1] + ny * off, pz = v.p[2] + nz * off;
      if (extraH) {
        const hl = Math.hypot(nx, nz);
        if (hl > 1e-4) { px += (nx / hl) * extraH; pz += (nz / hl) * extraH; }
      }
      // ワンピースのスカートは股の窪みをまたいで一枚の布になるよう中央を前後へふくらませる
      if (item.garment === 'dress' && v.p[1] < 0.86) {
        const t = clamp((0.86 - v.p[1]) / 0.18, 0, 1);
        const mid = clamp(1 - Math.abs(v.p[0]) / 0.11, 0, 1);
        pz += (v.p[2] >= 0 ? 1 : -1) * 0.045 * t * mid;
      }
      positions.push(px, py, pz);
      normals.push(nx, ny, nz);
      uvs.push(v.uv[0], v.uv[1]);
      let ji = v.ji, jw = v.jw;
      // スカートは脚ボーンに分かれると 2 つに割れるため、骨盤＋脚で一枚の布として追従させる
      if (item.garment === 'dress' && v.p[1] < 0.88 && hipsI >= 0) {
        const leg = v.p[0] >= 0 ? upLegL : upLegR;
        ji = [hipsI, leg >= 0 ? leg : hipsI, 0, 0];
        jw = [0.68, leg >= 0 ? 0.32 : 0, 0, 0];
      } else if ((item.garment === 'tee' || item.garment === 'cami') && v.p[1] < 0.98 && spine1I >= 0 && hipsI >= 0) {
        // 前屈しても上衣の裾が体に引っ張られすぎないよう、脊柱寄りに寄せる
        ji = [spine1I, hipsI, 0, 0];
        jw = [0.72, 0.28, 0, 0];
      }
      for (let k = 0; k < 4; k++) { sis.push(ji[k]); sws.push(jw[k]); }
      return vCount++;
    };

    const evalF = (v) => Math.min(mask.eval(v), mask.allowed(v.bone) ? 1 : -1);

    for (let t = 0; t < triN; t++) {
      const i0 = idx ? idx[t * 3] : t * 3;
      const i1 = idx ? idx[t * 3 + 1] : t * 3 + 1;
      const i2 = idx ? idx[t * 3 + 2] : t * 3 + 2;
      const v0 = vertAt(body, i0), v1 = vertAt(body, i1), v2 = vertAt(body, i2);
      let poly = clipPoly([v0, v1, v2], evalF);
      if (poly.length < 3) continue;
      const first = pushVert(poly[0]);
      for (let k = 1; k < poly.length - 1; k++) {
        indices.push(first, pushVert(poly[k]), pushVert(poly[k + 1]));
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(sis, 4));
    geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sws, 4));
    geo.setIndex(indices);
    geo.computeBoundingSphere();
    return geo;
  }

  build(item, stackOffset) {
    const key = `${item.id}:${stackOffset.toFixed(3)}`;
    if (this.cache.has(key)) return this.cache.get(key);
    const group = new THREE.Group();
    group.name = `Garment:${item.id}`;
    const mat = this.makeMaterial(item);
    const geo = this.buildGeometry(item, stackOffset);
    const shell = new THREE.SkinnedMesh(geo, mat);
    shell.name = `GarmentShell:${item.id}`;
    shell.frustumCulled = false;
    shell.castShadow = false;
    shell.receiveShadow = true;
    shell.bind(this.bodyMesh.skeleton, this.bodyMesh.bindMatrix);
    group.add(shell);

    if (item.garment === 'dress') {
      const skirt = new THREE.SkinnedMesh(skirtGeometry(this.body, item, stackOffset), mat);
      skirt.name = `GarmentSkirt:${item.id}`;
      skirt.frustumCulled = false;
      skirt.bind(this.bodyMesh.skeleton, this.bodyMesh.bindMatrix);
      group.add(skirt);
    }

    if (item.garment === 'bra' || item.garment === 'cami' || item.garment === 'dress') {
      const strapGeoParts = [];
      addStraps(strapGeoParts, this.body, item.garment === 'bra', item.garment === 'bra' ? 0.0032 : 0.0045);
      for (const sg of strapGeoParts) {
        const strap = new THREE.SkinnedMesh(sg, mat);
        strap.frustumCulled = false;
        strap.bind(this.bodyMesh.skeleton, this.bodyMesh.bindMatrix);
        group.add(strap);
      }
    }
    this.group.add(group);
    this.cache.set(key, group);
    return group;
  }

  // 着用アイテムを更新（同じカテゴリは置き換え、重なる層は少しだけ外へオフセット）
  setWorn(ids) {
    const valid = ids.filter((id) => this.items.has(id));
    this.worn = valid;
    for (const child of [...this.group.children]) this.group.remove(child);
    const order = { bra: 0, brief: 0, pants: 1, cami: 1, tee: 2, dress: 2 };
    const layerOffset = { bra: 0, brief: 0, pants: 0.010, cami: 0.010, tee: 0.020, dress: 0.020 };
    const sorted = valid.map((id) => this.items.get(id)).sort((a, b) => (order[a.garment] ?? 1) - (order[b.garment] ?? 1));
    const used = new Map();
    sorted.forEach((it) => {
      const k = used.get(it.garment) || 0;
      used.set(it.garment, k + 1);
      const g = this.build(it, (layerOffset[it.garment] ?? 0.01) + k * 0.004);
      g.renderOrder = (order[it.garment] ?? 1) * 10 + k;
      this.group.add(g);
    });
    return this.worn.slice();
  }

  toggle(id) {
    if (!this.items.has(id)) return this.worn.slice();
    const it = this.items.get(id);
    let next = this.worn.filter((x) => x !== id);
    if (next.length === this.worn.length) {
      // 同じ種別は入れ替え。下着と上衣・ボトムスは重ね着OK。
      next = this.worn.filter((x) => this.items.get(x).garment !== it.garment);
      next.push(id);
    }
    return this.setWorn(next);
  }
}
