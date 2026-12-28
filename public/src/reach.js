// reach.js — 全身リーチ IK
// ドラッグした「手の上の点」をマウス位置（3D ターゲット）へ届けるためのソルバー。
// 優先順位：手首の可動域（掌屈・背屈・橈屈・尺屈）→ 肘 → 肩 → 鎖骨 → 脊柱 → 骨盤 → 股関節高さ（しゃがむ）
// 脚は足先を床に固定した 2 ボーン IK で解き、腰の沈みに応じて足幅（開脚）と膝の向きを広げる。
// 最後に頸椎・頭部を手元へ向ける（下を向く）。それでも届かない場合のみ全身をスライドさせる。

import * as THREE from 'three';
import { AXES, CHANNELS, setSigned, signedOf } from './rom.js';

const EULER = 'YXZ';
const clamp = THREE.MathUtils.clamp;
const rad = THREE.MathUtils.degToRad;
const deg = THREE.MathUtils.radToDeg;
const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

const AX = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)];
const AXIS_X = AX[0];
const AXIS_Y = AX[1];
const AXIS_Z = AX[2];

// 各自由度の可動範囲
const LIM = {
  root: { 0: [-0.52, 0.52], 1: [-0.72, 0.07], 2: [-0.28, 0.34] }, // 骨盤の補償移動 [m] (x, y, z)（-0.70 で尻餅）
  slide: { 0: [-3.2, 3.2], 2: [-1.8, 1.8] },                     // 最終手段の全身スライド [m]
  hips: { x: [-0.3, 0.42], y: [-0.28, 0.28], z: [-0.2, 0.2] },    // 骨盤の傾き [rad]
  spine: { x: [-0.28, 0.62], y: [-0.36, 0.36], z: [-0.38, 0.38] }, // 脊柱 1 関節あたり [rad]
  clav: { x: [-0.22, 0.22], y: [-0.24, 0.24], z: [-0.24, 0.24] },
  armSwing: 2.75,           // 肩の最大回転 [rad]
  elbow: [-0.61, 1.84],     // 肘の追加屈曲 [rad]（レストで約 40° 屈曲済み）
  look: 1.25,               // 体幹に対する頸椎＋頭の最大回転 [rad]（約 72°）
  lambda: 0.02,             // DLS のダンピング
  legMargin: 0.006,         // 脚の伸び切り余裕 [m]
};

// 尻餅（リラックス）姿勢の設計値。骨盤の高さ root.y が下がるにつれて、
// 足を前へ出し・左右へ開き・膝を上へ向ける（0 = 立位、1 = 尻餅）。
const SIT = {
  rootY: -0.70,                       // 骨盤を床の高さまで下ろす
  hipsX: -0.34,                       // 骨盤を後ろへ傾ける [rad]
  spine: [{ x: 0.22, y: 0, z: 0 }, { x: 0.22, y: 0, z: 0 }, { x: 0.14, y: 0, z: 0 }], // 背中を丸める
  footOut: 0.36,                      // 足首を左右へ開く量 [m]（片足、レスト位置からの追加ぶん）
  footFwd: 0.56,                      // 足首を前へ出す量 [m]
  footLift: 0.008,                    // 足首をレストより上げる量 [m]
  kneePole: [0.36, 0.92, 0.14],       // 膝を向ける方向（外・上・前）
  footPitch: -0.72,                   // つま先を上げる [rad]
  footYaw: 0.34,                      // つま先を外へ [rad]
  handAlong: 0.46,                    // 手首を置く太腿上の位置（股関節→膝の割合）
  handUp: 0.056,                      // 太腿の面から上へ [m]
  handOut: 0.03,                      // 外へ [m]
  elbowPole: [0.8, -0.2, -0.6],       // 肘を向ける方向（外・下・後ろ）。x は左右で反転
};

function neutralRestArm() {
  return { armQ: new THREE.Quaternion(), elbow: 0, handQ: new THREE.Quaternion() };
}
function cloneRestArm(s) {
  return { armQ: s.armQ.clone(), elbow: s.elbow, handQ: s.handQ.clone() };
}

// DLS の重み。レスト姿勢での w·|J|²（手先の動きやすさ）がおよそ
// 手首 1.0 ＞ 肘 0.2 ＞ 肩 0.18 ＞ 脊柱（1 関節あたり 0.02）＞ 鎖骨 0.04 ＞ 骨盤 0.02 ≧ ルート 0.02
// になるように調整している。まず手首の可動域を使い切り、足りないぶんを肘・肩・体幹…の順で補う。
const DOF_W = {
  wrist: 1.0,
  elbow: 0.04,
  arm: 0.014,
  clav: 0.0025,
  spine: 0.0008,
  hips: 0.001,
  root: 0.0006,
};

const STEP = { rot: 0.26, wrist: 0.3, arm: 0.26, spine: 0.2, hips: 0.15, clav: 0.2, root: 0.06 };
const REST_ELBOW_DEG = 40; // レスト姿勢ですでに曲がっている肘の角度（見た目用の指標）

// --- モジュール内スクラッチ ---
const _qp = new THREE.Quaternion();
const _qd = new THREE.Quaternion();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _q3 = new THREE.Quaternion();
const _a = new THREE.Vector3();
const _e = new THREE.Vector3();
const _eul = new THREE.Euler(0, 0, 0, EULER);
const _A = new THREE.Vector3();
const _h = new THREE.Vector3();
const _t = new THREE.Vector3();
const _d = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _pole = new THREE.Vector3();
const _k = new THREE.Vector3();
const _qW1 = new THREE.Quaternion();
const _qW2 = new THREE.Quaternion();
const _qArm = new THREE.Quaternion();
const _qFore = new THREE.Quaternion();
const _qHand = new THREE.Quaternion();
const _g = new THREE.Vector3();
const _qLook = new THREE.Quaternion();
const _qNeck = new THREE.Quaternion();
const _qHeadW = new THREE.Quaternion();
const _qRel = new THREE.Quaternion();
const _qTmp = new THREE.Quaternion();
const _m4 = new THREE.Matrix4();

function setEuler(bone, e) {
  _eul.set(e.x, e.y, e.z, EULER);
  bone.quaternion.setFromEuler(_eul);
}

// 親フレームに変換した「ワールド軸まわりの微小回転」をローカルクォータニオンへ前置きする
function applyQuatDelta(bone, axisWorld, delta, maxSwing) {
  bone.parent.getWorldQuaternion(_qp).invert();
  _a.copy(axisWorld).applyQuaternion(_qp);
  _qd.setFromAxisAngle(_a, delta);
  _q.copy(bone.quaternion).premultiply(_qd);
  const ang = 2 * Math.acos(Math.min(1, Math.abs(_q.w)));
  if (ang > maxSwing) {
    _q2.identity().slerp(_q, maxSwing / ang);
    _q.copy(_q2);
  }
  bone.quaternion.copy(_q);
}

function applyEulerDelta(bone, e, axisWorld, delta, lim) {
  bone.parent.getWorldQuaternion(_qp).invert();
  _a.copy(axisWorld).applyQuaternion(_qp);
  _qd.setFromAxisAngle(_a, delta);
  _q.copy(bone.quaternion).premultiply(_qd);
  _eul.setFromQuaternion(_q, EULER);
  e.x = clamp(_eul.x, lim.x[0], lim.x[1]);
  e.y = clamp(_eul.y, lim.y[0], lim.y[1]);
  e.z = clamp(_eul.z, lim.z[0], lim.z[1]);
  setEuler(bone, e);
}

function zeroE(e) { e.x = 0; e.y = 0; e.z = 0; }
function lerpE(out, a, b, t) { out.x = a.x + (b.x - a.x) * t; out.y = a.y + (b.y - a.y) * t; out.z = a.z + (b.z - a.z) * t; }

export class ReachSolver {
  constructor({ rig, core, legs, angles, side, updateWorld }) {
    this.rig = rig;
    this.core = core;
    this.legs = legs;
    this.angles = angles;
    this.side = side;
    this.updateWorld = updateWorld;
    this.hipsRest = core.hips.position.clone();

    this.root = new THREE.Vector3();
    this.slide = new THREE.Vector3();
    this.hipsE = { x: 0, y: 0, z: 0 };
    this.spineE = [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }];
    this.clavE = { x: 0, y: 0, z: 0 };
    this.armQ = new THREE.Quaternion();
    this.elbow = 0;
    this.neckQ = new THREE.Quaternion();
    this.headQ = new THREE.Quaternion();
    this.active = false;
    this.activity = 0;
    this.spread = 0;
    this.lookPitch = 0;
    this.lookYaw = 0;
    this.lastError = 0;
    // リラックス（尻餅）姿勢：relaxW = 使っていない腕を太腿の上へ置く重み、
    // handW = 操作中の手を太腿の上へ置く重み（ドラッグを始めると 0 になる）
    this.relaxW = 0;
    this.handW = 0;
    this.restArms = { left: neutralRestArm(), right: neutralRestArm() };
    this.relaxArmSet = false; // この側の手をリラックス姿勢から動かしたか
    this.metrics = { armDeg: 0, elbowDeg: 0, bendDeg: 0, squatCm: 0, stanceCm: 0, lookDeg: 0, slideCm: 0, relax: 0 };

    // スクラッチ
    this._P = new THREE.Vector3();
    this._pHand = new THREE.Vector3();
    this._pFore = new THREE.Vector3();
    this._pArm = new THREE.Vector3();
    this._pClav = new THREE.Vector3();
    this._pHips = new THREE.Vector3();
    this._pHead = new THREE.Vector3();
    this._pSpine = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    this._qFore = new THREE.Quaternion();
    this._qArm = new THREE.Quaternion();
    this._axis = new THREE.Vector3();

    this._J = new Float64Array(3 * 32);
    this._W = new Float64Array(32);
    this._dof = new Array(32);
    this._dofs = this.buildDofs();
  }

  buildDofs() {
    const d = [];
    d.push({ k: 'wrist', ch: 'flexExt', w: DOF_W.wrist });
    d.push({ k: 'wrist', ch: 'dev', w: DOF_W.wrist });
    d.push({ k: 'elbow', w: DOF_W.elbow });
    for (let ax = 0; ax < 3; ax++) d.push({ k: 'arm', ax, w: DOF_W.arm });
    for (let ax = 0; ax < 3; ax++) d.push({ k: 'clav', ax, w: DOF_W.clav });
    for (let i = 0; i < 3; i++) for (let ax = 0; ax < 3; ax++) d.push({ k: 'spine', i, ax, w: DOF_W.spine });
    for (let ax = 0; ax < 3; ax++) d.push({ k: 'hips', ax, w: DOF_W.hips });
    for (let ax = 0; ax < 3; ax++) d.push({ k: 'root', ax, w: DOF_W.root });
    return d;
  }

  /* ------------------------------------------------------------------ */
  /* 状態操作                                                            */
  /* ------------------------------------------------------------------ */

  resetInstant() {
    this.root.set(0, 0, 0);
    this.slide.set(0, 0, 0);
    zeroE(this.hipsE);
    this.spineE.forEach(zeroE);
    zeroE(this.clavE);
    this.armQ.identity();
    this.elbow = 0;
    this.neckQ.identity();
    this.headQ.identity();
    this.active = false;
    this.activity = 0;
    this.spread = 0;
    this.lookPitch = 0;
    this.lookYaw = 0;
    this.relaxW = 0;
    this.handW = 0;
    this.restArms = { left: neutralRestArm(), right: neutralRestArm() };
    this.relaxArmSet = false;
    this.metrics = { armDeg: 0, elbowDeg: 0, bendDeg: 0, squatCm: 0, stanceCm: 0, lookDeg: 0, slideCm: 0, relax: 0 };
  }

  snapshot() {
    return {
      root: this.root.clone(),
      slide: this.slide.clone(),
      hipsE: { ...this.hipsE },
      spineE: this.spineE.map((e) => ({ ...e })),
      clavE: { ...this.clavE },
      armQ: this.armQ.clone(),
      elbow: this.elbow,
      neckQ: this.neckQ.clone(),
      headQ: this.headQ.clone(),
      activity: this.activity,
      lookPitch: this.lookPitch,
      lookYaw: this.lookYaw,
      relaxW: this.relaxW,
      handW: this.handW,
      restArms: { left: cloneRestArm(this.restArms.left), right: cloneRestArm(this.restArms.right) },
    };
  }

  static neutralSnapshot() {
    return {
      root: new THREE.Vector3(),
      slide: new THREE.Vector3(),
      hipsE: { x: 0, y: 0, z: 0 },
      spineE: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }],
      clavE: { x: 0, y: 0, z: 0 },
      armQ: new THREE.Quaternion(),
      elbow: 0,
      neckQ: new THREE.Quaternion(),
      headQ: new THREE.Quaternion(),
      activity: 0,
      lookPitch: 0,
      lookYaw: 0,
      relaxW: 0,
      handW: 0,
      restArms: { left: neutralRestArm(), right: neutralRestArm() },
    };
  }

  // 体幹・骨盤・脚・リラックス重みだけを別ソルバーから引き継ぐ（腕は側ごとに独立）
  copyBodyFrom(o) {
    this.root.copy(o.root);
    this.slide.copy(o.slide);
    Object.assign(this.hipsE, o.hipsE);
    for (let i = 0; i < 3; i++) Object.assign(this.spineE[i], o.spineE[i]);
    this.neckQ.copy(o.neckQ);
    this.headQ.copy(o.headQ);
    this.activity = o.activity;
    this.lookPitch = o.lookPitch;
    this.lookYaw = o.lookYaw;
    this.relaxW = o.relaxW;
    this.handW = o.handW;
    for (const k of ['left', 'right']) {
      this.restArms[k].armQ.copy(o.restArms[k].armQ);
      this.restArms[k].elbow = o.restArms[k].elbow;
      this.restArms[k].handQ.copy(o.restArms[k].handQ);
    }
    this.active = o.active;
    this.updateMetrics();
  }

  // この側の腕を「太腿の上に置いた」状態へ戻す（リラックス姿勢で手を切り替えたとき）
  resetArmToRest() {
    const rest = this.restArms[this.side];
    zeroE(this.clavE);
    this.armQ.copy(rest.armQ);
    this.elbow = rest.elbow;
    this.handW = 1;
    this.relaxArmSet = false;
  }

  lerpSnapshot(a, b, t) {
    this.root.lerpVectors(a.root, b.root, t);
    this.slide.lerpVectors(a.slide, b.slide, t);
    lerpE(this.hipsE, a.hipsE, b.hipsE, t);
    for (let i = 0; i < 3; i++) lerpE(this.spineE[i], a.spineE[i], b.spineE[i], t);
    lerpE(this.clavE, a.clavE, b.clavE, t);
    this.armQ.slerpQuaternions(a.armQ, b.armQ, t);
    this.elbow = a.elbow + (b.elbow - a.elbow) * t;
    this.neckQ.slerpQuaternions(a.neckQ, b.neckQ, t);
    this.headQ.slerpQuaternions(a.headQ, b.headQ, t);
    this.activity = a.activity + (b.activity - a.activity) * t;
    this.lookPitch = a.lookPitch + (b.lookPitch - a.lookPitch) * t;
    this.lookYaw = a.lookYaw + (b.lookYaw - a.lookYaw) * t;
    this.relaxW = a.relaxW + (b.relaxW - a.relaxW) * t;
    this.handW = a.handW + (b.handW - a.handW) * t;
    for (const k of ['left', 'right']) {
      this.restArms[k].armQ.slerpQuaternions(a.restArms[k].armQ, b.restArms[k].armQ, t);
      this.restArms[k].elbow = a.restArms[k].elbow + (b.restArms[k].elbow - a.restArms[k].elbow) * t;
      this.restArms[k].handQ.slerpQuaternions(a.restArms[k].handQ, b.restArms[k].handQ, t);
    }
    this.active = true;
    this.updateMetrics();
  }

  updateMetrics() {
    const armAng = 2 * Math.acos(Math.min(1, Math.abs(this.armQ.w)));
    const bend = this.hipsE.x + this.spineE[0].x + this.spineE[1].x + this.spineE[2].x;
    const squat = Math.max(0, -this.root.y);
    this.spread = this.currentSpread();
    const look = deg(this.lookPitch);
    this.metrics = {
      armDeg: deg(armAng),
      elbowDeg: deg(this.elbow) + REST_ELBOW_DEG, // 解剖学的な肘の屈曲角（レストで約 40°）
      bendDeg: deg(bend),
      squatCm: squat * 100,
      stanceCm: this.spread * 17,
      lookDeg: look,
      slideCm: Math.hypot(this.slide.x, this.slide.z) * 100,
      relax: this.relaxW,
    };
    this.activity = clamp(Math.max(squat / 0.06, Math.max(0, bend) / 0.28, armAng / 0.42, Math.hypot(this.slide.x, this.slide.z) / 0.08), 0, 1);
  }

  currentSpread() {
    const drop = Math.max(0, -this.root.y);
    return clamp(drop / 0.36, 0, 1);
  }

  // 尻餅への近さ（0 = 立位、1 = 骨盤が床まで下りた尻餅）。骨盤の高さだけで決まる。
  sitFactor() {
    return smoothstep(0.34, 0.70, -this.root.y);
  }

  footTarget(k, out) {
    const L = this.legs[k];
    const sign = k === 'left' ? 1 : -1;
    const spread = this.currentSpread();
    const sit = this.sitFactor();
    out.set(
      L.ankleRest.x + this.root.x + this.slide.x + sign * ((1 - sit) * spread * 0.17 + sit * SIT.footOut),
      L.ankleRest.y + (this.root.y > 0 ? this.root.y * 0.8 : 0) + sit * SIT.footLift,
      L.ankleRest.z + this.root.z + this.slide.z + sit * SIT.footFwd
    );
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* リラックス（尻餅）姿勢                                               */
  /* ------------------------------------------------------------------ */

  // 尻餅（リラックス）姿勢のスナップショットを作る。
  // 骨盤を床まで下ろして背中を丸め、脚は前へ開いて膝を少し立てる。
  // 両手は太腿の上（膝寄り）に手のひらを下にして置く（2 ボーン IK で解析的に配置）。
  relaxSnapshot() {
    const s = ReachSolver.neutralSnapshot();
    const c = this.core;
    const keepRoot = this.root.clone();
    const keepSlide = this.slide.clone();

    s.root.set(0, SIT.rootY, 0);
    s.hipsE.x = SIT.hipsX;
    for (let i = 0; i < 3; i++) s.spineE[i].x = SIT.spine[i].x;
    s.activity = 1;
    s.relaxW = 1;
    s.handW = 1;

    // 体幹・脚の基本姿勢を一度ボーンへ反映して、肩・股関節・膝の位置を得る
    this.root.copy(s.root);
    this.slide.set(0, 0, 0);
    c.hips.position.copy(this.hipsRest).add(s.root);
    setEuler(c.hips, s.hipsE);
    for (let i = 0; i < 3; i++) setEuler(c.spine[i], s.spineE[i]);
    c.neck.quaternion.identity();
    c.head.quaternion.identity();
    for (const k of ['left', 'right']) {
      const r = this.rig[k];
      r.clav.quaternion.identity();
      r.arm.quaternion.identity();
      r.foreArm.quaternion.identity();
      r.hand.quaternion.identity();
    }
    this.updateWorld();
    this.applyLegs();
    this.updateWorld();

    const X0 = new THREE.Vector3(0, -1, 0);
    for (const k of ['left', 'right']) {
      const r = this.rig[k];
      const L = this.legs[k];
      const sign = k === 'left' ? 1 : -1;
      const K = L.leg.getWorldPosition(new THREE.Vector3());   // 膝
      const H = L.upLeg.getWorldPosition(new THREE.Vector3()); // 股関節
      const S = r.arm.getWorldPosition(new THREE.Vector3());   // 肩
      const Qp = r.clav.getWorldQuaternion(new THREE.Quaternion());
      // 手首の置き場所：太腿の上（膝寄り）＋上＋外
      const T = H.clone().lerp(K, SIT.handAlong);
      T.y += SIT.handUp;
      T.x += sign * SIT.handOut;

      // 肩→肘→手首の 2 ボーン IK
      const a = r.rest.SH.distanceTo(r.rest.FA);
      const b = r.rest.FA.distanceTo(r.rest.W);
      const dir = T.clone().sub(S);
      let d = dir.length();
      d = clamp(d, Math.abs(a - b) + 0.02, a + b - 0.004);
      dir.normalize();
      const cosA = (a * a + d * d - b * b) / (2 * a * d);
      const h = Math.sqrt(Math.max(0, a * a - a * cosA * a * cosA));
      const pole = new THREE.Vector3(sign * SIT.elbowPole[0], SIT.elbowPole[1], SIT.elbowPole[2]);
      pole.addScaledVector(dir, -pole.dot(dir)).normalize();
      const E = S.clone().addScaledVector(dir, a * cosA).addScaledVector(pole, h);
      const Wt = S.clone().addScaledVector(dir, d);
      const uW = E.clone().sub(S).normalize();
      const vW = Wt.clone().sub(E).normalize();
      const dArm = r.rest.FA.clone().sub(r.rest.SH).normalize();

      // 上腕：レストの上腕方向を uW へ。さらに上腕軸まわりにロールして、
      // 肘のヒンジ軸が前腕の曲がる面（uW × vW）に一致するようにする
      const qpInv = Qp.clone().invert();
      const armQ = qpInv.clone().multiply(new THREE.Quaternion().setFromUnitVectors(dArm, uW));
      const hingeNow = r.elbowAxis.clone().applyQuaternion(Qp).applyQuaternion(armQ);
      const hingeWant = new THREE.Vector3().crossVectors(uW, vW).normalize();
      const roll = Math.atan2(new THREE.Vector3().crossVectors(hingeNow, hingeWant).dot(uW), hingeNow.dot(hingeWant));
      armQ.premultiply(new THREE.Quaternion().setFromAxisAngle(uW.clone().applyQuaternion(qpInv).normalize(), roll));
      s.restArms[k].armQ.copy(armQ);

      // 肘の屈曲角（レストの屈曲ぶんを引いた追加角）
      const gamma0 = Math.acos(clamp(dArm.dot(r.rest.f), -1, 1));
      const gamma = Math.acos(clamp(uW.dot(vW), -1, 1));
      s.restArms[k].elbow = clamp(gamma - gamma0, LIM.elbow[0], LIM.elbow[1]);

      // 手：太腿の上に手のひらを下ろし、指先は膝の方向へ
      const fW = K.clone().sub(H).normalize();
      const pW = new THREE.Vector3(0, -1, 0).addScaledVector(fW, fW.y).normalize();
      const mW = new THREE.Matrix4().makeBasis(fW, pW, new THREE.Vector3().crossVectors(fW, pW));
      const mR = new THREE.Matrix4().makeBasis(r.rest.f, r.rest.palm, new THREE.Vector3().crossVectors(r.rest.f, r.rest.palm));
      const qW = new THREE.Quaternion().setFromRotationMatrix(mW).multiply(new THREE.Quaternion().setFromRotationMatrix(mR).invert());
      const foreWorld = Qp.clone().multiply(armQ);
      s.restArms[k].handQ.copy(foreWorld.invert().multiply(qW));
    }

    // 操作中の側の腕は、そのまま「太腿の上に置いた腕」から始める
    s.armQ.copy(s.restArms[this.side].armQ);
    s.elbow = s.restArms[this.side].elbow;

    this.root.copy(keepRoot);
    this.slide.copy(keepSlide);
    return s;
  }

  /* ------------------------------------------------------------------ */
  /* IK 本体                                                             */
  /* ------------------------------------------------------------------ */

  // mode: 'wrist' = 手首の 2 自由度だけ / 'body' = 手首を固定して残り / 'all' = すべて
  // opts.lockWrist: 手首の角度を変えずに体だけで届かせる（前腕回旋ドラッグ用）
  solve(target, gLocal, opts) {
    this.active = true;
    this.relaxArmSet = true; // この側の手を動かし始めたら、手首の角度どおりに手を向ける
    this.handW = 0;
    const r = this.rig[this.side];
    const a = this.angles[this.side];
    const P = this._P;
    const lockWrist = !!(opts && opts.lockWrist);

    const iterate = (iters, mode = 'body') => {
      for (let it = 0; it < iters; it++) {
        this.updateWorld();
        P.copy(gLocal);
        r.hand.localToWorld(P);
        _e.subVectors(target, P);
        if (_e.lengthSq() < 1e-8) return;
        this.step(_e, P, a, r, mode);
      }
    };

    if (!lockWrist) {
      // 優先 1：まず手首の可動域を最大限使う（手首だけで届くなら体は動かさない）
      iterate(14, 'wrist');
      // 優先 2：手首を固定したまま、肘・肩・鎖骨・体幹・骨盤・ルートで届ける。
      // 体が動くと手首の最適角も変わるので、手首→体の順で交互に詰める。
      for (let k = 0; k < 3; k++) {
        iterate(20, 'body');
        iterate(8, 'wrist');
      }
    }
    iterate(lockWrist ? 32 : 16, 'body');

    // 脚が届くようにルート高さを下げ、下げたぶん手先を再調整
    for (let k = 0; k < 4; k++) {
      if (!this.clampRootForLegs()) break;
      iterate(8, 'body');
    }

    // それでも届かない場合は全身スライド（最後の手段）
    for (let k = 0; k < 3; k++) {
      this.updateWorld();
      P.copy(gLocal);
      r.hand.localToWorld(P);
      _e.subVectors(target, P);
      if (_e.length() < 0.003) break;
      const sx = clamp(this.slide.x + _e.x, LIM.slide[0][0], LIM.slide[0][1]);
      const sz = clamp(this.slide.z + _e.z, LIM.slide[2][0], LIM.slide[2][1]);
      if (sx === this.slide.x && sz === this.slide.z) break;
      this.slide.x = sx;
      this.slide.z = sz;
      iterate(14, 'body');
      this.clampRootForLegs();
    }

    this.updateWorld();
    P.copy(gLocal);
    r.hand.localToWorld(P);
    this.lastError = _e.subVectors(target, P).length();
    this.solveHeadLook(P, gLocal);
    this.updateMetrics();
    return this.lastError;
  }

  step(e, P, a, r, mode = 'all') {
    const core = this.core;
    r.foreArm.getWorldQuaternion(this._qFore);
    r.arm.getWorldQuaternion(this._qArm);
    r.hand.getWorldPosition(this._pHand);
    r.foreArm.getWorldPosition(this._pFore);
    r.arm.getWorldPosition(this._pArm);
    r.clav.getWorldPosition(this._pClav);
    core.hips.getWorldPosition(this._pHips);
    for (let i = 0; i < 3; i++) core.spine[i].getWorldPosition(this._pSpine[i]);

    const J = this._J;
    const W = this._W;
    const D = this._dof;
    const ex = e.x, ey = e.y, ez = e.z;
    let n = 0;

    // 回転 DOF の列：J = axis × (P − origin)
    const pushRot = (ax, ay, az, ox, oy, oz, w, meta) => {
      const rx = P.x - ox, ry = P.y - oy, rz = P.z - oz;
      J[3 * n] = ay * rz - az * ry;
      J[3 * n + 1] = az * rx - ax * rz;
      J[3 * n + 2] = ax * ry - ay * rx;
      W[n] = w;
      D[n] = meta;
      n++;
    };

    const wristLim = (ch) => {
      const c = CHANNELS[ch];
      const s = signedOf(a, ch);
      if (s >= AXES[c.pos].limit - 1e-4) return 1;
      if (s <= -AXES[c.neg].limit + 1e-4) return -1;
      return 0;
    };

    for (const m of this._dofs) {
      switch (m.k) {
        case 'wrist': {
          this._axis.copy(m.ch === 'flexExt' ? r.rest.eFlex : r.rest.eDev).applyQuaternion(this._qFore);
          pushRot(this._axis.x, this._axis.y, this._axis.z, this._pHand.x, this._pHand.y, this._pHand.z, m.w, { k: 'wrist', ch: m.ch, lim: wristLim(m.ch) });
          break;
        }
        case 'elbow': {
          this._axis.copy(r.elbowAxis).applyQuaternion(this._qArm).normalize();
          const lim = this.elbow >= LIM.elbow[1] - 1e-4 ? 1 : (this.elbow <= LIM.elbow[0] + 1e-4 ? -1 : 0);
          pushRot(this._axis.x, this._axis.y, this._axis.z, this._pFore.x, this._pFore.y, this._pFore.z, m.w, { k: 'elbow', lim });
          break;
        }
        case 'arm': {
          const ax = AX[m.ax];
          pushRot(ax.x, ax.y, ax.z, this._pArm.x, this._pArm.y, this._pArm.z, m.w, { k: 'arm', ax: m.ax, lim: 0 });
          break;
        }
        case 'clav': {
          const ax = AX[m.ax];
          pushRot(ax.x, ax.y, ax.z, this._pClav.x, this._pClav.y, this._pClav.z, m.w, { k: 'clav', ax: m.ax, lim: 0 });
          break;
        }
        case 'spine': {
          const ax = AX[m.ax];
          const p = this._pSpine[m.i];
          pushRot(ax.x, ax.y, ax.z, p.x, p.y, p.z, m.w, { k: 'spine', i: m.i, ax: m.ax, lim: 0 });
          break;
        }
        case 'hips': {
          const ax = AX[m.ax];
          pushRot(ax.x, ax.y, ax.z, this._pHips.x, this._pHips.y, this._pHips.z, m.w, { k: 'hips', ax: m.ax, lim: 0 });
          break;
        }
        case 'root': {
          const ax = AX[m.ax];
          J[3 * n] = ax.x; J[3 * n + 1] = ax.y; J[3 * n + 2] = ax.z;
          const lim = this.root.getComponent(m.ax) >= LIM.root[m.ax][1] - 1e-4 ? 1 : (this.root.getComponent(m.ax) <= LIM.root[m.ax][0] + 1e-4 ? -1 : 0);
          W[n] = m.w;
          D[n] = { k: 'root', ax: m.ax, lim };
          n++;
          break;
        }
      }
    }

    // 優先順位（手首だけ／体だけ）のフィルタ
    if (mode !== 'all') {
      for (let i = 0; i < n; i++) {
        if (mode === 'wrist' ? D[i].k !== 'wrist' : D[i].k === 'wrist') W[i] = 0;
      }
    }

    // 限界に達していて、さらに限界方向へ押す列は無効化（アクティブセット）
    for (let i = 0; i < n; i++) {
      const lim = D[i].lim;
      if (!lim) continue;
      const g = J[3 * i] * ex + J[3 * i + 1] * ey + J[3 * i + 2] * ez;
      if ((lim > 0 && g > 0) || (lim < 0 && g < 0)) W[i] = 0;
    }

    // A = J W J^T + λ² I
    const l2 = LIM.lambda * LIM.lambda;
    let a00 = l2, a01 = 0, a02 = 0, a11 = l2, a12 = 0, a22 = l2;
    for (let i = 0; i < n; i++) {
      const w = W[i];
      if (w === 0) continue;
      const jx = J[3 * i], jy = J[3 * i + 1], jz = J[3 * i + 2];
      a00 += w * jx * jx; a01 += w * jx * jy; a02 += w * jx * jz;
      a11 += w * jy * jy; a12 += w * jy * jz; a22 += w * jz * jz;
    }
    const c00 = a11 * a22 - a12 * a12;
    const c01 = a02 * a12 - a01 * a22;
    const c02 = a01 * a12 - a02 * a11;
    const c11 = a00 * a22 - a02 * a02;
    const c12 = a01 * a02 - a00 * a12;
    const c22 = a00 * a11 - a01 * a01;
    const det = a00 * c00 + a01 * c01 + a02 * c02;
    if (Math.abs(det) < 1e-18) return;
    const inv = 1 / det;
    const yx = (c00 * ex + c01 * ey + c02 * ez) * inv;
    const yy = (c01 * ex + c11 * ey + c12 * ez) * inv;
    const yz = (c02 * ex + c12 * ey + c22 * ez) * inv;

    // δ を適用
    for (let i = 0; i < n; i++) {
      const w = W[i];
      if (w === 0) continue;
      let d = w * (J[3 * i] * yx + J[3 * i + 1] * yy + J[3 * i + 2] * yz);
      const m = D[i];
      switch (m.k) {
        case 'wrist':
          setSigned(a, m.ch, signedOf(a, m.ch) + deg(clamp(d, -STEP.wrist, STEP.wrist)));
          this.applyWrist(r, a); // 次の反復の評価に間に合うよう、その場で手の向きを更新
          break;
        case 'elbow':
          this.elbow = clamp(this.elbow + clamp(d, -STEP.rot, STEP.rot), LIM.elbow[0], LIM.elbow[1]);
          this.applyForeArm(r, this.side, this.elbow);
          break;
        case 'arm':
          applyQuatDelta(r.arm, AX[m.ax], clamp(d, -STEP.arm, STEP.arm), LIM.armSwing);
          this.armQ.copy(r.arm.quaternion);
          break;
        case 'clav':
          applyEulerDelta(r.clav, this.clavE, AX[m.ax], clamp(d, -STEP.clav, STEP.clav), LIM.clav);
          break;
        case 'spine':
          applyEulerDelta(core.spine[m.i], this.spineE[m.i], AX[m.ax], clamp(d, -STEP.spine, STEP.spine), LIM.spine);
          break;
        case 'hips':
          applyEulerDelta(core.hips, this.hipsE, AX[m.ax], clamp(d, -STEP.hips, STEP.hips), LIM.hips);
          break;
        case 'root': {
          const lim = LIM.root[m.ax];
          const v = clamp(this.root.getComponent(m.ax) + clamp(d, -STEP.root, STEP.root), lim[0], lim[1]);
          this.root.setComponent(m.ax, v);
          core.hips.position.copy(this.hipsRest).add(this.root).add(this.slide);
          break;
        }
      }
    }
  }

  // 脚の長さから骨盤の高さを制限する（下げられるところまで下げる）
  clampRootForLegs() {
    let changed = false;
    for (let it = 0; it < 4; it++) {
      this.core.hips.position.copy(this.hipsRest).add(this.root).add(this.slide);
      this.updateWorld();
      let over = 0;
      for (const k of ['left', 'right']) {
        const L = this.legs[k];
        this.footTarget(k, _A);
        L.upLeg.getWorldPosition(_h);
        over = Math.max(over, _A.distanceTo(_h) - (L.L1 + L.L2 - LIM.legMargin));
      }
      if (over <= 0.0005) break;
      const before = this.root.y;
      this.root.y = Math.max(LIM.root[1][0], this.root.y - over * 1.15);
      if (this.root.y === before) break;
      changed = true;
    }
    return changed;
  }

  // 視線：つかんだ点がレスト位置から離れたぶんだけ、その点を見る（低ければ下を向く）。
  // 頭の向きは体幹の向きに加算せず、ワールド座標で「手の方向」を向くように決める
  // （前屈しているときにさらに下を向いて顔が埋まらないように）。
  solveHeadLook(P, gLocal) {
    const r = this.rig[this.side];
    const headPos = this.core.head.getWorldPosition(this._pHead);
    _d.copy(P).sub(headPos);
    const hl = Math.hypot(_d.x, _d.z);
    const yaw = clamp(Math.atan2(_d.x, _d.z), -1.15, 1.15);
    const pitch = clamp(Math.atan2(-_d.y, Math.max(hl, 1e-4)), -0.42, 1.08);
    _g.copy(gLocal).add(r.rest.W);
    const w = smoothstep(0.12, 0.42, _g.distanceTo(P));
    this.lookPitch = pitch * w;
    this.lookYaw = yaw * w;
    _qLook.setFromAxisAngle(AXIS_Y, yaw).multiply(_q2.setFromAxisAngle(AXIS_X, pitch)); // 手の方向を向くワールド回転
    this.core.spine[2].getWorldQuaternion(_qp); // 体幹（脊柱の上端）のいまの向き
    _qHeadW.copy(_qp).slerp(_qLook, w);         // 望ましい頭の向き
    // 体幹から曲げられる限界（約 72°）を超えるぶんは切り詰める
    _qRel.copy(_qp).invert().multiply(_qHeadW);
    const ang = 2 * Math.acos(Math.min(1, Math.abs(_qRel.w)));
    if (ang > LIM.look) {
      _qTmp.identity().slerp(_qRel, LIM.look / ang);
      _qHeadW.copy(_qp).multiply(_qTmp);
    }
    _qNeck.copy(_qp).slerp(_qHeadW, 0.38);      // 頸椎 38% ／ 頭 62%
    this.neckQ.copy(_qp).invert().multiply(_qNeck);
    this.headQ.copy(_qNeck).invert().multiply(_qHeadW);
  }

  /* ------------------------------------------------------------------ */
  /* ボーンへの反映                                                      */
  /* ------------------------------------------------------------------ */

  applyLegs() {
    const core = this.core;
    const spread = this.currentSpread();
    const sit = this.sitFactor();
    this.spread = spread;
    const pitch = this.root.y > 0 ? clamp(this.root.y / 0.05, 0, 1) * 0.32 : 0;
    core.hips.getWorldQuaternion(_qp);
    for (const k of ['left', 'right']) {
      const L = this.legs[k];
      const sign = k === 'left' ? 1 : -1;
      this.footTarget(k, _A);
      L.upLeg.getWorldPosition(_h);
      _dir.copy(_A).sub(_h);
      let dist = _dir.length();
      const Lmax = L.L1 + L.L2 - 0.002;
      dist = clamp(dist, Math.abs(L.L1 - L.L2) + 0.02, Lmax);
      _dir.normalize();
      const a = (L.L1 * L.L1 - L.L2 * L.L2 + dist * dist) / (2 * dist);
      const h = Math.sqrt(Math.max(0, L.L1 * L.L1 - a * a));
      // 膝の向き：立位〜しゃがみは前＋外、尻餅では上＋外（膝を立てて開く）
      _pole.set(
        sign * ((0.16 + 0.9 * spread) * (1 - sit) + SIT.kneePole[0] * sit),
        0.18 * (1 - sit) + SIT.kneePole[1] * sit,
        1.0 * (1 - sit) + SIT.kneePole[2] * sit
      );
      _pole.addScaledVector(_dir, -_pole.dot(_dir)).normalize();
      _k.copy(_h).addScaledVector(_dir, a).addScaledVector(_pole, h);

      // 大腿
      _q.copy(_qp).invert(); // 骨盤のワールド回転の逆
      _q2.setFromUnitVectors(L.d0, _t.copy(_k).sub(_h).normalize());
      L.upLeg.quaternion.copy(_q).multiply(_q2);
      // 下腿
      _q3.copy(_qp).multiply(L.upLeg.quaternion);
      _q2.setFromUnitVectors(L.d1, _t.copy(_A).sub(_k).normalize());
      L.leg.quaternion.copy(_q3).invert().multiply(_q2);
      // 足：立位では床に対して水平（つま先は開脚に合わせて外向き）。
      // 尻餅ではつま先を上げて外へ開く。
      _q3.multiply(L.leg.quaternion);
      _q2.setFromAxisAngle(AXIS_Y, sign * (0.3 * spread + SIT.footYaw * sit));
      if (sit > 0) _q2.multiply(_qd.setFromAxisAngle(AXIS_X, SIT.footPitch * sit));
      if (pitch > 0) _q2.multiply(_qd.setFromAxisAngle(AXIS_X, pitch));
      L.foot.quaternion.copy(_q3).invert().multiply(_q2);
    }
  }

  // 手首の屈伸・橈尺を手のボーンへ反映
  applyWrist(r, a) {
    _qW1.setFromAxisAngle(r.rest.eFlex, rad(a.flex - a.ext));
    _qW2.setFromAxisAngle(r.rest.eDev, rad(a.radial - a.ulnar));
    r.hand.quaternion.copy(_qW1).multiply(_qW2);
  }

  // 肘の追加屈曲＋前腕の回旋を前腕のボーンへ反映
  applyForeArm(r, k, elbowRad) {
    const a = this.angles[k];
    _qW1.setFromAxisAngle(r.elbowAxis, elbowRad);
    const twistSign = k === 'left' ? 1 : -1;
    _qW2.setFromAxisAngle(r.rest.f, rad(a.pronation - a.supination) * twistSign);
    r.foreArm.quaternion.copy(_qW1).multiply(_qW2);
  }

  // 前腕の回旋＋手首の屈伸・橈尺（肘の追加屈曲は elbowRad）
  poseHand(k, r, elbowRad) {
    this.applyForeArm(r, k, elbowRad);
    this.applyWrist(r, this.angles[k]);
  }

  apply(sideKey) {
    const c = this.core;
    c.hips.position.copy(this.hipsRest).add(this.root).add(this.slide);
    setEuler(c.hips, this.hipsE);
    for (let i = 0; i < 3; i++) setEuler(c.spine[i], this.spineE[i]);

    for (const k of ['left', 'right']) {
      const r = this.rig[k];
      if (!this.active) {
        // リーチ IK を使っていないときは、手首の角度だけをそのまま反映する
        r.clav.quaternion.identity();
        r.arm.quaternion.identity();
        this.poseHand(k, r, 0);
        continue;
      }
      const rest = this.restArms[k];
      if (k === sideKey) {
        setEuler(r.clav, this.clavE);
        r.arm.quaternion.copy(this.armQ);
        this.poseHand(k, r, this.elbow);
        // リラックス姿勢では、手を動かし始めるまで手のひらを太腿の上に伏せる
        if (this.handW > 1e-3) r.hand.quaternion.slerp(rest.handQ, this.handW);
      } else {
        // 使っていない側の腕：体が動いたぶんだけ自然に下ろし、リラックス時は太腿の上へ置く
        const act = this.activity;
        const sgn = k === 'left' ? -1 : 1;
        _qArm.setFromAxisAngle(AXIS_Z, sgn * 1.22 * act).multiply(_q2.setFromAxisAngle(AXIS_Y, sgn * 0.12 * act));
        _qFore.setFromAxisAngle(r.elbowAxis, 0.25 * act);
        _qHand.identity();
        if (this.relaxW > 1e-3) {
          _qArm.slerp(rest.armQ, this.relaxW);
          _qFore.slerp(_q2.setFromAxisAngle(r.elbowAxis, rest.elbow), this.relaxW);
          _qHand.slerp(rest.handQ, this.relaxW);
        }
        r.clav.quaternion.identity();
        r.arm.quaternion.copy(_qArm);
        r.foreArm.quaternion.copy(_qFore);
        r.hand.quaternion.copy(_qHand);
      }
    }

    if (this.active) {
      c.neck.quaternion.copy(this.neckQ);
      c.head.quaternion.copy(this.headQ);
      this.updateWorld();
      this.applyLegs();
    } else {
      c.neck.quaternion.identity();
      c.head.quaternion.identity();
      for (const k of ['left', 'right']) {
        const L = this.legs[k];
        L.upLeg.quaternion.identity();
        L.leg.quaternion.identity();
        L.foot.quaternion.identity();
      }
    }
  }
}
