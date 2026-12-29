// reach.js — 全身リーチ IK
// ドラッグした「手の上の点」をマウス位置（3D ターゲット）へ届けるためのソルバー。
// 優先順位：手首の可動域（掌屈・背屈・橈屈・尺屈）→ 肘 → 肩 → 鎖骨 → 脊柱 → 骨盤 → 股関節高さ（しゃがむ）
// 脚は足先を床に固定した 2 ボーン IK で解き、腰の沈みに応じて足幅（開脚）と膝の向きを広げる。
// 最後に頸椎・頭部を手元へ向ける（下を向く）。それでも届かない場合のみ全身をスライドさせる。
//
// 左右の手は同時に動かせる。腕の状態（鎖骨・上腕・肘・手の向き）は側ごとに保持し、
// 体幹（骨盤・脊柱・ルート・脚・頭）は共有する。両手で同時にリーチするときは
// 同じ体で 2 つのターゲットを同時に追従させる（solveTwo）。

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
  rootY: -0.70,                       // 骨盤を床の高さまで下ろす（尻餅の基準）
  seatDrop: 0.02,                     // 骨盤原点から臀が床につくまでの下がり量 [m]
  hipsX: -0.30,                       // 骨盤を後ろへ傾ける [rad]
  spine: [{ x: 0.18, y: 0, z: 0 }, { x: 0.18, y: 0, z: 0 }, { x: 0.10, y: 0, z: 0 }], // 背中を丸める
  footOut: 0.34,                      // 足首を左右へ開く量 [m]（片足、レスト位置からの追加ぶん）
  footFwd: 0.54,                      // 足首を前へ出す量 [m]
  footLift: 0.0,                      // 足首をレストより上げる量 [m]
  ankleY: 0.028,                      // 尻餅のときの足首の高さ（床から少し浮く）[m]
  kneePole: [0.40, 0.86, 0.30],       // 膝を向ける方向（外・上・前）
  footPitch: -0.55,                   // つま先を上げる [rad]
  footYaw: 0.30,                      // つま先を外へ [rad]
  handAlong: 0.42,                    // 手首を置く太腿上の位置（股関節→膝の割合）
  handUp: 0.148,                      // 太腿の中心から上へ（太腿の面に手のひらが接する高さ）[m]
  handOut: 0.022,                     // 外へ [m]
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
const _p1 = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _p3 = new THREE.Vector3();
const _p4 = new THREE.Vector3();
// 衝突回避専用スクラッチ（DLS の途中で使う _qp/_q 等を上書きしない）
const _cWrist = new THREE.Vector3();
const _cTip = new THREE.Vector3();
const _cFore = new THREE.Vector3();
const _cSh = new THREE.Vector3();
const _cClav = new THREE.Vector3();
const _cPush = new THREE.Vector3();
const _cPt = new THREE.Vector3();
const _cCp = new THREE.Vector3();
const _cDir = new THREE.Vector3();
const _cAxis = new THREE.Vector3();
const _cArmQ = new THREE.Quaternion();
const _cForeQ = new THREE.Quaternion();
const _cHandQ = new THREE.Quaternion();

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
    // 鎖骨ボーンのレスト位置（Mixamo では親に対するオフセットを持つ）
    this.clavRest = { left: rig.left.clav.position.clone(), right: rig.right.clav.position.clone() };
    // 貫通回避のために鎖骨へ加えた平行移動（レスト位置からの相対値、スナップショットで補間する）

    this.root = new THREE.Vector3();
    this.slide = new THREE.Vector3();
    this.hipsE = { x: 0, y: 0, z: 0 };
    this.spineE = [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }];
    // 腕の状態は側ごとに持つ（同時ドラッグのため）
    this.arms = {
      left: { clavE: { x: 0, y: 0, z: 0 }, armQ: new THREE.Quaternion(), elbow: 0, handW: 0, relaxArmSet: false },
      right: { clavE: { x: 0, y: 0, z: 0 }, armQ: new THREE.Quaternion(), elbow: 0, handW: 0, relaxArmSet: false },
    };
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
    this.restArms = { left: neutralRestArm(), right: neutralRestArm() };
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
    // 体の貫通を防ぐ衝突体（カプセル）
    this._colliders = null;
    this._armIdx = { left: 5, right: 10 };

    this._J = new Float64Array(3 * 64);
    this._W = new Float64Array(64);
    this._dof = new Array(64);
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

  // 現在の側の腕状態（内部用）
  armState(sideKey = this.side) {
    return this.arms[sideKey] || this.arms[this.side];
  }

  /* ------------------------------------------------------------------ */
  /* 状態操作                                                            */
  /* ------------------------------------------------------------------ */

  resetInstant() {
    this.root.set(0, 0, 0);
    this.slide.set(0, 0, 0);
    zeroE(this.hipsE);
    this.spineE.forEach(zeroE);
    for (const k of ['left', 'right']) {
      zeroE(this.arms[k].clavE);
      this.arms[k].armQ.identity();
      this.arms[k].elbow = 0;
      this.arms[k].handW = 0;
      this.arms[k].relaxArmSet = false;
    }
    this.neckQ.identity();
    this.headQ.identity();
    this.active = false;
    this.activity = 0;
    this.spread = 0;
    this.lookPitch = 0;
    this.lookYaw = 0;
    this.relaxW = 0;
    this.restArms = { left: neutralRestArm(), right: neutralRestArm() };
    this.metrics = { armDeg: 0, elbowDeg: 0, bendDeg: 0, squatCm: 0, stanceCm: 0, lookDeg: 0, slideCm: 0, relax: 0 };
    for (const k of ['left', 'right']) {
      this.rig[k].clav.position.copy(this.clavRest[k]);
    }
  }

  snapshot() {
    const arms = {};
    for (const k of ['left', 'right']) {
      arms[k] = {
        clavE: { ...this.arms[k].clavE },
        armQ: this.arms[k].armQ.clone(),
        elbow: this.arms[k].elbow,
        handW: this.arms[k].handW,
        relaxArmSet: this.arms[k].relaxArmSet,
      };
    }
    return {
      root: this.root.clone(),
      slide: this.slide.clone(),
      hipsE: { ...this.hipsE },
      spineE: this.spineE.map((e) => ({ ...e })),
      arms,
      neckQ: this.neckQ.clone(),
      headQ: this.headQ.clone(),
      activity: this.activity,
      lookPitch: this.lookPitch,
      lookYaw: this.lookYaw,
      relaxW: this.relaxW,
      restArms: { left: cloneRestArm(this.restArms.left), right: cloneRestArm(this.restArms.right) },
    };
  }

  static neutralSnapshot() {
    return {
      root: new THREE.Vector3(),
      slide: new THREE.Vector3(),
      hipsE: { x: 0, y: 0, z: 0 },
      spineE: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }],
      arms: {
        left: { clavE: { x: 0, y: 0, z: 0 }, armQ: new THREE.Quaternion(), elbow: 0, handW: 0, relaxArmSet: false },
        right: { clavE: { x: 0, y: 0, z: 0 }, armQ: new THREE.Quaternion(), elbow: 0, handW: 0, relaxArmSet: false },
      },
      neckQ: new THREE.Quaternion(),
      headQ: new THREE.Quaternion(),
      activity: 0,
      lookPitch: 0,
      lookYaw: 0,
      relaxW: 0,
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
    for (const k of ['left', 'right']) {
      this.restArms[k].armQ.copy(o.restArms[k].armQ);
      this.restArms[k].elbow = o.restArms[k].elbow;
      this.restArms[k].handQ.copy(o.restArms[k].handQ);
    }
    this.active = o.active;
    this.updateMetrics();
  }

  // この側の腕を「太腿の上に置いた」状態へ戻す（リラックス姿勢で手を切り替えたとき）
  resetArmToRest(sideKey = this.side) {
    const rest = this.restArms[sideKey];
    const arm = this.arms[sideKey];
    zeroE(arm.clavE);
    arm.armQ.copy(rest.armQ);
    arm.elbow = rest.elbow;
    arm.handW = 1;
    arm.relaxArmSet = false;
  }

  lerpSnapshot(a, b, t) {
    this.root.lerpVectors(a.root, b.root, t);
    this.slide.lerpVectors(a.slide, b.slide, t);
    lerpE(this.hipsE, a.hipsE, b.hipsE, t);
    for (let i = 0; i < 3; i++) lerpE(this.spineE[i], a.spineE[i], b.spineE[i], t);
    for (const k of ['left', 'right']) {
      lerpE(this.arms[k].clavE, a.arms[k].clavE, b.arms[k].clavE, t);
      this.arms[k].armQ.slerpQuaternions(a.arms[k].armQ, b.arms[k].armQ, t);
      this.arms[k].elbow = a.arms[k].elbow + (b.arms[k].elbow - a.arms[k].elbow) * t;
      this.arms[k].handW = a.arms[k].handW + (b.arms[k].handW - a.arms[k].handW) * t;
      this.arms[k].relaxArmSet = b.arms[k].relaxArmSet;
    }
    this.neckQ.slerpQuaternions(a.neckQ, b.neckQ, t);
    this.headQ.slerpQuaternions(a.headQ, b.headQ, t);
    this.activity = a.activity + (b.activity - a.activity) * t;
    this.lookPitch = a.lookPitch + (b.lookPitch - a.lookPitch) * t;
    this.lookYaw = a.lookYaw + (b.lookYaw - a.lookYaw) * t;
    this.relaxW = a.relaxW + (b.relaxW - a.relaxW) * t;
    for (const k of ['left', 'right']) {
      this.restArms[k].armQ.slerpQuaternions(a.restArms[k].armQ, b.restArms[k].armQ, t);
      this.restArms[k].elbow = a.restArms[k].elbow + (b.restArms[k].elbow - a.restArms[k].elbow) * t;
      this.restArms[k].handQ.slerpQuaternions(a.restArms[k].handQ, b.restArms[k].handQ, t);
    }
    this.active = true;
    this.updateMetrics();
  }

  updateMetrics() {
    const arm = this.armState();
    const armAng = 2 * Math.acos(Math.min(1, Math.abs(arm.armQ.w)));
    const bend = this.hipsE.x + this.spineE[0].x + this.spineE[1].x + this.spineE[2].x;
    const squat = Math.max(0, -this.root.y);
    this.spread = this.currentSpread();
    const look = deg(this.lookPitch);
    this.metrics = {
      armDeg: deg(armAng),
      elbowDeg: deg(arm.elbow) + REST_ELBOW_DEG, // 解剖学的な肘の屈曲角（レストで約 40°）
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

  // 尻餅のとき、臀が床に接している高さまで骨盤を下げる。
  // 骨盤原点から下へ「臀の厚み」だけ下げて接地させる。
  sitSeatRootY() {
    return -(this.hipsRest.y - SIT.seatDrop);
  }

  footTarget(k, out) {
    const L = this.legs[k];
    const sign = k === 'left' ? 1 : -1;
    const spread = this.currentSpread();
    const sit = this.sitFactor();
    // 尻餅では足首を床につけたまま前へ伸ばす（ Resta の足首高さを 0 にする）
    const ankleY = sit > 0.5
      ? SIT.ankleY * sit
      : L.ankleRest.y + (this.root.y > 0 ? this.root.y * 0.8 : 0);
    out.set(
      L.ankleRest.x + this.root.x + this.slide.x + sign * ((1 - sit) * spread * 0.17 + sit * SIT.footOut),
      ankleY,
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

    // 骨盤の高さ：臀が床に接する高さに置く
    // （骨盤原点よりわずかに下で接地し、-sqlite傾けぶんは後で詰める）
    s.root.set(0, this.sitSeatRootY(), 0);
    s.hipsE.x = SIT.hipsX;
    for (let i = 0; i < 3; i++) s.spineE[i].x = SIT.spine[i].x;
    s.activity = 1;
    s.relaxW = 1;
    for (const k of ['left', 'right']) s.arms[k].handW = 1;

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
      r.clav.position.copy(this.clavRest[k]);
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
      // 手のローカル回転は前腕（上腕＋肘の屈曲）に対する相対なので、
      // 上腕だけでなく肘の屈曲も含めた前腕のワールド回転の逆行列を掛ける
      const elbowQ = new THREE.Quaternion().setFromAxisAngle(r.elbowAxis, s.restArms[k].elbow);
      const foreWorld = Qp.clone().multiply(armQ).multiply(elbowQ);
      s.restArms[k].handQ.copy(foreWorld.invert().multiply(qW));
    }

    this.root.copy(keepRoot);
    this.slide.copy(keepSlide);
    return s;
  }

  /* ------------------------------------------------------------------ */
  /* 体の衝突（腕・手が体を貫かないようにする）                            */
  /* ------------------------------------------------------------------ */

  // 胴体・頭・脚・腕のカプセル（線分 a-b、半径 r）を現在位置から作り直す
  buildColliders() {
    const c = this.core;
    const list = [];
    const seg = (boneA, boneB, radius) => {
      list.push({
        a: boneA.getWorldPosition(new THREE.Vector3()),
        b: boneB.getWorldPosition(new THREE.Vector3()),
        r: radius,
      });
    };
    // 骨盤 → 脊柱 → 頸椎 → 頭（実際の体表に合わせた半径）
    seg(c.hips, c.spine[0], 0.128);
    seg(c.spine[0], c.spine[1], 0.132);
    seg(c.spine[1], c.spine[2], 0.115);
    seg(c.spine[2], c.neck, 0.090);
    seg(c.neck, c.head, 0.092);
    for (const k of ['left', 'right']) {
      const r = this.rig[k];
      seg(r.clav, r.arm, 0.065);
      seg(r.arm, r.foreArm, 0.052);
      seg(r.foreArm, r.hand, 0.042);
      seg(this.legs[k].upLeg, this.legs[k].leg, 0.082);
      seg(this.legs[k].leg, this.legs[k].foot, 0.052);
    }
    this._colliders = list;
    this._armIdx = { left: 5, right: 10 };
    return list;
  }

  // 点 p から線分 ab への最近点と距離を返す
  static closestOnSegment(p, a, b, out) {
    _dir.subVectors(b, a);
    const len2 = _dir.lengthSq();
    if (len2 < 1e-9) { out.copy(a); return out.distanceTo(p); }
    let t = _t.subVectors(p, a).dot(_dir) / len2;
    t = clamp(t, 0, 1);
    out.copy(a).addScaledVector(_dir, t);
    return out.distanceTo(p);
  }

  // 点が体の内部にある（または表面から grabRadius 以内）なら外へ押し出す
  // 返り値: 押し出し量 [m]
  pushOutOfBody(p, grabRadius = 0.012, excludeIdx = -1) {
    this.buildColliders();
    let pushed = 0;
    for (let j = 0; j < this._colliders.length; j++) {
      if (excludeIdx >= 0 && j >= excludeIdx && j < excludeIdx + 3) continue;
      const col = this._colliders[j];
      const cp = _k;
      const dist = ReachSolver.closestOnSegment(p, col.a, col.b, cp);
      const minD = col.r + grabRadius;
      if (dist < minD) {
        const push = minD - dist;
        pushed = Math.max(pushed, push);
        let dir = _d.subVectors(p, cp);
        if (dir.lengthSq() < 1e-8) dir.set(0, 0, 1);
        dir.normalize();
        p.addScaledVector(dir, push);
      }
    }
    return pushed;
  }

  // 掴んだ点 p を「手全体（手首・手のひら・指先）が体の外側に収まる」位置へ押し出す。
  // 手首だけを逃がすと指先が胴体や太腿へ突き抜けるため、手の局部オフセットも同時に検査する。
  pushHandTargetOutOfBody(p, sideKey, gLocal) {
    const r = this.rig[sideKey];
    this.buildColliders();
    const cols = this._colliders;
    const skip = this._armIdx[sideKey];
    r.hand.getWorldQuaternion(_cHandQ);
    const wOff = _cPt.copy(gLocal).negate().applyQuaternion(_cHandQ);
    const tipOff = r.rest.tip.clone().sub(gLocal).applyQuaternion(_cHandQ);
    const midOff = tipOff.clone().multiplyScalar(0.5).addScaledVector(wOff, 0.5);
    const checks = [
      { off: new THREE.Vector3(), rad: 0.032 }, // 掴んだ点
      { off: wOff.clone(), rad: 0.038 },        // 手首
      { off: midOff, rad: 0.028 },              // 手のひら
      { off: tipOff, rad: 0.018 },              // 指先
    ];
    let moved = 0;
    for (let it = 0; it < 8; it++) {
      let worst = 0;
      _cPush.set(0, 0, 0);
      for (const q of checks) {
        _cPt.copy(p).add(q.off);
        for (let j = 0; j < cols.length; j++) {
          if (j >= skip && j < skip + 3) continue;
          const col = cols[j];
          const dist = ReachSolver.closestOnSegment(_cPt, col.a, col.b, _cCp);
          const minD = col.r + q.rad;
          if (dist < minD) {
            _cDir.subVectors(_cPt, _cCp);
            if (_cDir.lengthSq() < 1e-10) _cDir.set(0, 0, 1);
            _cDir.normalize();
            const d = minD - dist;
            _cPush.addScaledVector(_cDir, d);
            worst = Math.max(worst, d);
          }
        }
      }
      if (worst < 1e-4) break;
      const len = _cPush.length();
      if (len < 1e-6) break;
      _cPush.multiplyScalar(Math.min(worst, 0.06) / len);
      p.add(_cPush);
      moved += _cPush.length();
    }
    return moved;
  }

  // 腕の各サンプル点と体の全カプセルとの最小すき間 [m]（負ならめり込み）
  // S=肩, W=手首, E=肘, handPts=[{P,rad}]（掴んだ点・手首・手のひら・指先）
  armClearance(S, W, E, handPts, cols, skip) {
    const pts = [
      ...handPts,
      { P: _cPt.copy(E), rad: 0.030 },
      { P: _cDir.copy(E).lerp(W, 0.5), rad: 0.032 },
      { P: _cPush.copy(S).lerp(E, 0.5), rad: 0.044 },
      { P: _cAxis.copy(S).lerp(E, 0.85), rad: 0.040 },
    ];
    // 上記スクラッチは pts に保持したまま使い回せないため、計算用に別の点を取る
    let worst = 1e9;
    for (const q of pts) {
      const p = q.P.clone();
      for (let j = 0; j < cols.length; j++) {
        if (j >= skip && j < skip + 3) continue;
        const col = cols[j];
        const clr = ReachSolver.closestOnSegment(p, col.a, col.b, _cCp) - col.r - q.rad;
        if (clr < worst) worst = clr;
      }
    }
    return worst;
  }

  // 肩 S と手首 W を固定したとき、肘が取りうる円（2 ボーン IK）の基底を返す
  elbowCircle(sideKey, S, W, E0) {
    const r = this.rig[sideKey];
    const L1 = r.rest.SH.distanceTo(r.rest.FA);
    const L2 = r.rest.FA.distanceTo(r.rest.W);
    const dvec = _cDir.subVectors(W, S);
    const d = dvec.length();
    if (d < 1e-5 || d > L1 + L2 || d < Math.abs(L1 - L2)) return null;
    const dir = dvec.clone().normalize();
    const a = (L1 * L1 - L2 * L2 + d * d) / (2 * d);
    const h = Math.sqrt(Math.max(0, L1 * L1 - a * a));
    const C = S.clone().addScaledVector(dir, a);
    const u = E0.clone().sub(C);
    u.addScaledVector(dir, -u.dot(dir));
    if (u.lengthSq() < 1e-9) u.set(0, 1, 0).addScaledVector(dir, -dir.y);
    u.normalize();
    const v = new THREE.Vector3().crossVectors(dir, u).normalize();
    return { C, u, v, h, dir, d, L1, L2 };
  }

  // 肘円上のうち、いまの肘から最小限の回転で体を左上角抜ける位置を探す
  // （すき間最大を選ぶと腕が 180° 裏返って不自然になるため、まず「届く範囲で最も近い解」を優先する）
  bestElbowOnCircle(sideKey, S, W, E0, handPts, cols, skip, samples = 24) {
    const cir = this.elbowCircle(sideKey, S, W, E0);
    if (!cir || cir.h < 0.004) return null;
    let best = null;
    let nearest = null;
    const maxTurn = (75 * Math.PI) / 180;
    for (let k = 0; k < samples; k++) {
      const raw = (k / samples) * Math.PI * 2;
      const th = raw > Math.PI ? raw - Math.PI * 2 : raw; // -π..π
      if (Math.abs(th) > maxTurn) continue;
      const E = cir.C.clone()
        .addScaledVector(cir.u, Math.cos(th) * cir.h)
        .addScaledVector(cir.v, Math.sin(th) * cir.h);
      const clr = this.armClearance(S, W, E, handPts, cols, skip);
      const cand = { E, clearance: clr, theta: th };
      if (clr >= 0.0005 && (!nearest || Math.abs(th) < Math.abs(nearest.theta))) nearest = cand;
      if (!best || clr > best.clearance) best = cand;
    }
    return nearest || best;
  }

  // 肘位置 E を実現するよう上腕・前腕・手の姿勢を解析的に置き直す（肩位置は動かさない）
  setElbowOnCircle(sideKey, E, displayOnly = false) {
    const r = this.rig[sideKey];
    const armS = this.armState(sideKey);
    const S = r.arm.getWorldPosition(new THREE.Vector3());
    const W = r.hand.getWorldPosition(new THREE.Vector3());
    const Qp = r.clav.getWorldQuaternion(new THREE.Quaternion());
    const qpInv = Qp.clone().invert();
    const uW = E.clone().sub(S).normalize();
    const vW = W.clone().sub(E).normalize();
    const dArm = r.rest.FA.clone().sub(r.rest.SH).normalize();
    const armQ = qpInv.clone().multiply(new THREE.Quaternion().setFromUnitVectors(dArm, uW));
    const hingeNow = r.elbowAxis.clone().applyQuaternion(Qp).applyQuaternion(armQ);
    const hingeWant = new THREE.Vector3().crossVectors(uW, vW).normalize();
    const roll = Math.atan2(
      new THREE.Vector3().crossVectors(hingeNow, hingeWant).dot(uW),
      hingeNow.dot(hingeWant)
    );
    armQ.premultiply(new THREE.Quaternion().setFromAxisAngle(
      uW.clone().applyQuaternion(qpInv).normalize(), roll
    ));
    const gamma0 = Math.acos(clamp(dArm.dot(r.rest.f), -1, 1));
    const gamma = Math.acos(clamp(uW.dot(vW), -1, 1));
    const elbowRad = clamp(gamma - gamma0, LIM.elbow[0], LIM.elbow[1]);
    const handWorld0 = r.hand.getWorldQuaternion(new THREE.Quaternion());
    r.arm.quaternion.copy(armQ);
    this.poseHand(sideKey, r, elbowRad);
    if (displayOnly) {
      // 肘を動かしても手のワールド姿勢は変えない（前腕の屈曲・回旋ぶんまで含めて逆算）
      const foreWorld = Qp.clone().multiply(armQ).multiply(r.foreArm.quaternion);
      r.hand.quaternion.copy(foreWorld.invert().multiply(handWorld0));
    } else {
      armS.armQ.copy(armQ);
      armS.elbow = elbowRad;
    }
    this.updateWorld();
  }

  // DLS では脱出できない「腕が脚を貫く」姿勢を、肘円上で解析的に逃がす
  resolveElbowClearance(sideKey, displayOnly = false) {
    this.updateWorld();
    const cols = this.buildColliders();
    const skip = this._armIdx[sideKey];
    const r = this.rig[sideKey];
    const S = r.arm.getWorldPosition(new THREE.Vector3());
    const W = r.hand.getWorldPosition(new THREE.Vector3());
    const E0 = r.foreArm.getWorldPosition(new THREE.Vector3());
    const qH = r.hand.getWorldQuaternion(new THREE.Quaternion());
    const tipOff = r.rest.tip.clone().sub(r.rest.W).applyQuaternion(qH);
    const handPts = [
      { P: W.clone(), rad: 0.036 },
      { P: W.clone().lerp(W.clone().add(tipOff), 0.5), rad: 0.026 },
      { P: W.clone().add(tipOff), rad: 0.018 },
    ];
    const current = this.armClearance(S, W, E0, handPts, cols, skip);
    if (current >= 0.001) return false;
    const best = this.bestElbowOnCircle(sideKey, S, W, E0, handPts, cols, skip, 36);
    if (!best || best.clearance <= current + 0.001 || Math.abs(best.theta) < (12 * Math.PI) / 180) return false;
    this.setElbowOnCircle(sideKey, best.E, displayOnly);
    return true;
  }

  // いまの姿勢での腕・手の体との最小すき間 [m]（負ならめり込み）
  armClearanceWorld(sideKey) {
    this.updateWorld();
    const cols = this.buildColliders();
    const skip = this._armIdx[sideKey];
    const r = this.rig[sideKey];
    const S = r.arm.getWorldPosition(new THREE.Vector3());
    const W = r.hand.getWorldPosition(new THREE.Vector3());
    const E = r.foreArm.getWorldPosition(new THREE.Vector3());
    const qH = r.hand.getWorldQuaternion(new THREE.Quaternion());
    const tipOff = r.rest.tip.clone().sub(r.rest.W).applyQuaternion(qH);
    const handPts = [
      { P: W.clone(), rad: 0.036 },
      { P: W.clone().lerp(W.clone().add(tipOff), 0.5), rad: 0.026 },
      { P: W.clone().add(tipOff), rad: 0.018 },
    ];
    return this.armClearance(S, W, E, handPts, cols, skip);
  }

  // 腕・手が体へめり込まないよう、肩の位置は一切動かさずに
  // 肩／鎖骨／肘／手首の「回転」だけで外へ逃がす（肩が引き剥がれて伸びるのを防ぐ）。
  avoidArmPenetration(sideKey, iterations = 8, displayOnly = false) {
    const r = this.rig[sideKey];
    const armS = this.armState(sideKey);
    const skip = this._armIdx[sideKey];
    for (let it = 0; it < iterations; it++) {
      this.updateWorld();
      this.buildColliders();
      const cols = this._colliders;
      r.hand.getWorldQuaternion(_cHandQ);
      r.arm.getWorldQuaternion(_cArmQ);
      r.foreArm.getWorldQuaternion(_cForeQ);
      r.hand.getWorldPosition(_cWrist);
      r.foreArm.getWorldPosition(_cFore);
      r.arm.getWorldPosition(_cSh);
      r.clav.getWorldPosition(_cClav);
      const tip = _cPt.copy(r.rest.tip).sub(r.rest.W).applyQuaternion(_cHandQ).add(_cWrist).clone();
      const mid = _cWrist.clone().lerp(tip, 0.5);
      const foreMid = _cFore.clone().lerp(_cWrist, 0.5);
      const upperMid = _cSh.clone().lerp(_cFore, 0.5);
      const upperEnd = _cSh.clone().lerp(_cFore, 0.85);
      const pts = [
        { P: _cWrist, rad: 0.036, hand: true },
        { P: mid, rad: 0.026, hand: true },
        { P: tip, rad: 0.018, hand: true },
        { P: _cFore, rad: 0.030 },
        { P: foreMid, rad: 0.032 },
        { P: upperMid, rad: 0.044 },
        { P: upperEnd, rad: 0.040 },
      ];
      // めり込んだ全点を同時に小さく修正する（点数で割って各関節の補正が足し算で暴れないようにする）
      const tasks = [];
      for (const pt of pts) {
        _cPush.set(0, 0, 0);
        for (let j = 0; j < cols.length; j++) {
          if (j >= skip && j < skip + 3) continue;
          const col = cols[j];
          const dist = ReachSolver.closestOnSegment(pt.P, col.a, col.b, _cCp);
          const minD = col.r + pt.rad;
          if (dist < minD) {
            _cDir.subVectors(pt.P, _cCp);
            if (_cDir.lengthSq() < 1e-10) _cDir.set(0, 0, 1);
            _cDir.normalize();
            _cPush.addScaledVector(_cDir, minD - dist);
          }
        }
        const mag = _cPush.length();
        if (mag > 1e-4) tasks.push({ P: pt.P.clone(), push: _cPush.clone(), hand: !!pt.hand });
      }
      if (!tasks.length) break;
      const scale = 1 / Math.sqrt(tasks.length);
      for (const t of tasks) {
        const mag = t.push.length();
        t.push.multiplyScalar((Math.min(mag, 0.025) / mag) * scale);
        this._collisionStep(t.P, t.push, sideKey, r, armS, t.hand, displayOnly,
          _cForeQ, _cArmQ, _cSh, _cFore, _cClav, _cWrist);
      }
    }
  }

  // 1 つのめり込みベクトルを、回転自由度だけの DLS で解いて適用する
  _collisionStep(P, push, sideKey, r, armS, useHand, displayOnly, foreQ, armQ, sh, el, clavP, wr) {
    const cols = [];
    const add = (ax, org, w, meta) => {
      const rx = P.x - org.x, ry = P.y - org.y, rz = P.z - org.z;
      // ax はこのあと上書きされる共用ベクトルなので、成分を数値でコピーする
      const axX = ax.x, axY = ax.y, axZ = ax.z;
      cols.push({
        jx: axY * rz - axZ * ry,
        jy: axZ * rx - axX * rz,
        jz: axX * ry - axY * rx,
        w, meta,
      });
    };
    if (useHand) {
      this._axis.copy(r.rest.eFlex).applyQuaternion(foreQ);
      add(this._axis, wr, 0.7, { k: 'wrist', ch: 'flexExt' });
      this._axis.copy(r.rest.eDev).applyQuaternion(foreQ);
      add(this._axis, wr, 0.7, { k: 'wrist', ch: 'dev' });
    }
    this._axis.copy(r.elbowAxis).applyQuaternion(armQ).normalize();
    add(this._axis, el, 0.45, { k: 'elbow' });
    for (let ax = 0; ax < 3; ax++) add(AX[ax], sh, 0.65, { k: 'arm', ax });
    for (let ax = 0; ax < 3; ax++) add(AX[ax], clavP, 0.35, { k: 'clav', ax });

    const l2 = 0.002;
    let a00 = l2, a01 = 0, a02 = 0, a11 = l2, a12 = 0, a22 = l2;
    let b0 = 0, b1 = 0, b2 = 0;
    for (const c of cols) {
      const w = c.w;
      a00 += w * c.jx * c.jx; a01 += w * c.jx * c.jy; a02 += w * c.jx * c.jz;
      a11 += w * c.jy * c.jy; a12 += w * c.jy * c.jz; a22 += w * c.jz * c.jz;
      b0 += w * c.jx * push.x; b1 += w * c.jy * push.y; b2 += w * c.jz * push.z;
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
    const yx = (c00 * b0 + c01 * b1 + c02 * b2) * inv;
    const yy = (c01 * b0 + c11 * b1 + c12 * b2) * inv;
    const yz = (c02 * b0 + c12 * b1 + c22 * b2) * inv;
    const ang = this.angles[sideKey];
    for (const c of cols) {
      const d = c.w * (c.jx * yx + c.jy * yy + c.jz * yz);
      const m = c.meta;
      if (m.k === 'wrist') {
        if (displayOnly) {
          // 表示専用：リラックス姿勢など IK 角とは別の手の向きを壊さず、微小回転だけ足す
          this._axis.copy(m.ch === 'flexExt' ? r.rest.eFlex : r.rest.eDev).applyQuaternion(foreQ);
          applyQuatDelta(r.hand, this._axis, clamp(d, -0.012, 0.012), LIM.armSwing);
        } else {
          setSigned(ang, m.ch, signedOf(ang, m.ch) + deg(clamp(d, -0.012, 0.012)));
          this.applyWrist(r, ang);
        }
      } else if (m.k === 'elbow') {
        const d2 = clamp(d, -0.015, 0.015);
        if (displayOnly) {
          this._axis.copy(r.elbowAxis).applyQuaternion(armQ).normalize();
          applyQuatDelta(r.foreArm, this._axis, d2, LIM.armSwing);
        } else {
          armS.elbow = clamp(armS.elbow + d2, LIM.elbow[0], LIM.elbow[1]);
          this.applyForeArm(r, sideKey, armS.elbow);
        }
      } else if (m.k === 'arm') {
        applyQuatDelta(r.arm, AX[m.ax], clamp(d, -0.018, 0.018), LIM.armSwing);
        if (!displayOnly) armS.armQ.copy(r.arm.quaternion);
      } else if (m.k === 'clav') {
        const e2 = displayOnly ? { ...armS.clavE } : armS.clavE;
        applyEulerDelta(r.clav, e2, AX[m.ax], clamp(d, -0.010, 0.010), LIM.clav);
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* IK 本体                                                             */
  /* ------------------------------------------------------------------ */

  // mode: 'wrist' = 手首の 2 自由度だけ / 'body' = 手首を固定して残り / 'all' = すべて
  // opts.lockWrist: 手首の角度を変えずに体だけで届かせる（前腕回旋ドラッグ用）
  // opts.sideKey: 対象側（省略時は this.side）
  solve(target, gLocal, opts = {}) {
    const sideKey = opts.sideKey || this.side;
    this.buildColliders();
    return this.solveOne(target, gLocal, sideKey, opts);
  }

  solveOne(target, gLocal, sideKey, opts = {}) {
    this.active = true;
    const arm = this.armState(sideKey);
    arm.relaxArmSet = true; // この側の手を動かし始めたら、手首の角度どおりに手を向ける
    arm.handW = 0;
    const r = this.rig[sideKey];
    const a = this.angles[sideKey];
    const P = this._P;
    const lockWrist = !!(opts && opts.lockWrist);

    const iterate = (iters, mode = 'body') => {
      for (let it = 0; it < iters; it++) {
        this.updateWorld();
        P.copy(gLocal);
        r.hand.localToWorld(P);
        _e.subVectors(target, P);
        if (_e.lengthSq() < 1e-8) return;
        this.step(_e, P, a, r, mode, sideKey);
        // ターゲットへ引っ張りながら、同時に体へのめり込みを回転だけで解く
        // （回旋ドラッグ中は IK 状態を書き換えない）
        this.avoidArmPenetration(sideKey, 1, lockWrist);
        // DLS が局所解で詰まったときは肘円上で解析的に逃がし、次の反復で手を再調整する
        if (!lockWrist && it % 4 === 3 && mode !== 'wrist') this.resolveElbowClearance(sideKey);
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

    // 最後に残っためり込みだけを回転で仕上げる（肩の位置は動かさない）
    this.avoidArmPenetration(sideKey, 12, lockWrist);
    if (!lockWrist) this.resolveElbowClearance(sideKey);

    this.updateWorld();
    P.copy(gLocal);
    r.hand.localToWorld(P);
    this.lastError = _e.subVectors(target, P).length();
    this.solveHeadLook(P, gLocal, sideKey);
    this.updateMetrics();
    return this.lastError;
  }


  // 両手を同時に追従させる。items: [{ side, target:Vector3, gLocal:Vector3 }]
  // 同じ体（骨盤・脊柱・ルート）で 2 つのターゲットを同時に満たす。
  solveTwo(items) {
    if (!items.length) return 0;
    if (items.length === 1) return this.solve(items[0].target, items[0].gLocal, { sideKey: items[0].side });
    this.active = true;
    this.buildColliders();
    for (const it of items) {
      const arm = this.armState(it.side);
      arm.relaxArmSet = true;
      arm.handW = 0;
    }

    const s1 = {
      it: items[0], r: this.rig[items[0].side], a: this.angles[items[0].side], sideKey: items[0].side,
      P: new THREE.Vector3(), e: new THREE.Vector3(),
    };
    const s2 = {
      it: items[1], r: this.rig[items[1].side], a: this.angles[items[1].side], sideKey: items[1].side,
      P: new THREE.Vector3(), e: new THREE.Vector3(),
    };

    const measure = (s) => {
      this.updateWorld();
      s.P.copy(s.it.gLocal);
      s.r.hand.localToWorld(s.P);
      s.e.subVectors(s.it.target, s.P);
    };
    const iterate = (iters, mode = 'body') => {
      for (let it = 0; it < iters; it++) {
        measure(s1);
        measure(s2);
        if (s1.e.lengthSq() < 1e-8 && s2.e.lengthSq() < 1e-8) return;
        this.step(s1.e, s1.P, s1.a, s1.r, mode, s1.sideKey, {
          e: s2.e, P: s2.P, a: s2.a, r: s2.r, sideKey: s2.sideKey,
        });
        this.avoidArmPenetration(s1.sideKey, 1);
        this.avoidArmPenetration(s2.sideKey, 1);
        if (it % 4 === 3 && mode !== 'wrist') {
          this.resolveElbowClearance(s1.sideKey);
          this.resolveElbowClearance(s2.sideKey);
        }
      }
    };

    // 優先 1：まず両手の手首の可動域を使う
    iterate(14, 'wrist');
    // 優先 2：手首を固定したまま、肘・肩・体幹・骨盤・ルートで両手を同時に追う
    for (let k = 0; k < 3; k++) {
      iterate(20, 'body');
      iterate(8, 'wrist');
    }
    iterate(16, 'body');

    // 脚が届くようにルート高さを下げ、下げたぶん手先を再調整
    for (let k = 0; k < 4; k++) {
      if (!this.clampRootForLegs()) break;
      iterate(24, 'body');
    }
    iterate(40, 'body');

    // それでも届かない場合は全身スライド（最後の手段）
    for (let k = 0; k < 3; k++) {
      measure(s1);
      measure(s2);
      const worst = s1.e.length() >= s2.e.length() ? s1.e : s2.e;
      if (worst.length() < 0.008) break;
      const sx = clamp(this.slide.x + worst.x, LIM.slide[0][0], LIM.slide[0][1]);
      const sz = clamp(this.slide.z + worst.z, LIM.slide[2][0], LIM.slide[2][1]);
      if (sx === this.slide.x && sz === this.slide.z) break;
      this.slide.x = sx;
      this.slide.z = sz;
      iterate(24, 'body');
      this.clampRootForLegs();
      iterate(16, 'body');
    }

    // 手首を優先した解が局所解に詰まったときは、手首を中立へ戻して体だけで届かせる
    measure(s1);
    measure(s2);
    if (s1.e.length() + s2.e.length() > 0.012) {
      for (const s of [s1, s2]) {
        s.a.flex = 0; s.a.ext = 0; s.a.radial = 0; s.a.ulnar = 0;
        this.applyWrist(s.r, s.a);
      }
      for (let k = 0; k < 3; k++) {
        iterate(60, 'body');
        if (!this.clampRootForLegs()) break;
      }
      iterate(40, 'body');
    }

    // 最後に残っためり込みだけを回転で仕上げる
    this.avoidArmPenetration(s1.sideKey, 12);
    this.avoidArmPenetration(s2.sideKey, 12);
    this.resolveElbowClearance(s1.sideKey);
    this.resolveElbowClearance(s2.sideKey);

    measure(s1);
    measure(s2);
    const total = s1.e.length() + s2.e.length();
    this.solveHeadLook(s1.P, s1.it.gLocal, s1.sideKey);
    this.solveHeadLook(s2.P, s2.it.gLocal, s2.sideKey);
    this.lastError = total;
    this.updateMetrics();
    return total;
  }


  step(e, P, a, r, mode = 'all', sideKey = this.side, other = null) {
    const core = this.core;
    const arm = this.armState(sideKey);
    const J = this._J;
    const W = this._W;
    const D = this._dof;

    const origins = (rk) => ({
      hand: rk.hand.getWorldPosition(new THREE.Vector3()),
      foreArm: rk.foreArm.getWorldPosition(new THREE.Vector3()),
      arm: rk.arm.getWorldPosition(new THREE.Vector3()),
      clav: rk.clav.getWorldPosition(new THREE.Vector3()),
      hips: core.hips.getWorldPosition(new THREE.Vector3()),
      spine: [0, 1, 2].map((i) => core.spine[i].getWorldPosition(new THREE.Vector3())),
      foreQ: rk.foreArm.getWorldQuaternion(new THREE.Quaternion()),
      armQ: rk.arm.getWorldQuaternion(new THREE.Quaternion()),
    });

    const wristLim = (ang, ch) => {
      const c = CHANNELS[ch];
      const sv = signedOf(ang, ch);
      if (sv >= AXES[c.pos].limit - 1e-4) return 1;
      if (sv <= -AXES[c.neg].limit + 1e-4) return -1;
      return 0;
    };

    // 指定した手の列を J/W/D に追加し、次の空きインデックスを返す
    const addCols = (ev, Pv, ang, rk, side, o, n, tag) => {
      const armS = this.armState(side);
      const pushRot = (ax, ay, az, ox, oy, oz, w, meta) => {
        const rx = Pv.x - ox, ry = Pv.y - oy, rz = Pv.z - oz;
        J[3 * n] = ay * rz - az * ry;
        J[3 * n + 1] = az * rx - ax * rz;
        J[3 * n + 2] = ax * ry - ay * rx;
        W[n] = w;
        D[n] = meta;
        n++;
      };
      const pushLin = (ax, ay, az, w, meta) => {
        J[3 * n] = ax; J[3 * n + 1] = ay; J[3 * n + 2] = az;
        W[n] = w;
        D[n] = meta;
        n++;
      };
      for (const m of this._dofs) {
        switch (m.k) {
          case 'wrist': {
            this._axis.copy(m.ch === 'flexExt' ? rk.rest.eFlex : rk.rest.eDev).applyQuaternion(o.foreQ);
            pushRot(this._axis.x, this._axis.y, this._axis.z, o.hand.x, o.hand.y, o.hand.z, m.w,
              { k: 'wrist', tag, ch: m.ch, lim: wristLim(ang, m.ch) });
            break;
          }
          case 'elbow': {
            this._axis.copy(rk.elbowAxis).applyQuaternion(o.armQ).normalize();
            const lim = armS.elbow >= LIM.elbow[1] - 1e-4 ? 1 : (armS.elbow <= LIM.elbow[0] + 1e-4 ? -1 : 0);
            pushRot(this._axis.x, this._axis.y, this._axis.z, o.foreArm.x, o.foreArm.y, o.foreArm.z, m.w,
              { k: 'elbow', tag, lim });
            break;
          }
          case 'arm': {
            const ax = AX[m.ax];
            pushRot(ax.x, ax.y, ax.z, o.arm.x, o.arm.y, o.arm.z, m.w, { k: 'arm', tag, ax: m.ax, lim: 0 });
            break;
          }
          case 'clav': {
            const ax = AX[m.ax];
            pushRot(ax.x, ax.y, ax.z, o.clav.x, o.clav.y, o.clav.z, m.w, { k: 'clav', tag, ax: m.ax, lim: 0 });
            break;
          }
          case 'spine': {
            const ax = AX[m.ax];
            const p = o.spine[m.i];
            pushRot(ax.x, ax.y, ax.z, p.x, p.y, p.z, m.w, { k: 'spine', tag, i: m.i, ax: m.ax, lim: 0 });
            break;
          }
          case 'hips': {
            const ax = AX[m.ax];
            pushRot(ax.x, ax.y, ax.z, o.hips.x, o.hips.y, o.hips.z, m.w, { k: 'hips', tag, ax: m.ax, lim: 0 });
            break;
          }
          case 'root': {
            const ax = AX[m.ax];
            const lim = this.root.getComponent(m.ax) >= LIM.root[m.ax][1] - 1e-4 ? 1
              : (this.root.getComponent(m.ax) <= LIM.root[m.ax][0] - 1e-4 ? -1 : 0);
            pushLin(ax.x, ax.y, ax.z, m.w, { k: 'root', tag, ax: m.ax, lim });
            break;
          }
        }
      }
      return n;
    };

    const o1 = origins(r);
    let n = addCols(e, P, a, r, sideKey, o1, 0, 'a');
    const eV = other ? other.e : null;
    const PV = other ? other.P : null;
    const aV = other ? other.a : null;
    const rV = other ? other.r : null;
    const sideV = other ? other.sideKey : null;
    const o2 = other ? origins(rV) : null;
    if (other) n = addCols(eV, PV, aV, rV, sideV, o2, n, 'b');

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
      const ev = D[i].tag === 'b' ? eV : e;
      const g = J[3 * i] * ev.x + J[3 * i + 1] * ev.y + J[3 * i + 2] * ev.z;
      if ((lim > 0 && g > 0) || (lim < 0 && g < 0)) W[i] = 0;
    }

    // A = Σ w J Jᵀ + λ² I,  b = Σ w Jᵀ e  →  y = A⁻¹ b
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
    const solve3 = (ev) => ({
      x: (c00 * ev.x + c01 * ev.y + c02 * ev.z) * inv,
      y: (c01 * ev.x + c11 * ev.y + c12 * ev.z) * inv,
      z: (c02 * ev.x + c12 * ev.y + c22 * ev.z) * inv,
    });
    const y1 = solve3(e);
    const y2 = eV ? solve3(eV) : y1;

    // 各自由度へ、その手自身の誤差から求めた δ を適用する。
    // 共有する体幹・ルートは両手の寄与を合算して 1 回だけ動かす。
    const acc = new Map();
    for (let i = 0; i < n; i++) {
      const w = W[i];
      if (w === 0) continue;
      const m = D[i];
      const shared = m.k === 'spine' || m.k === 'hips' || m.k === 'root';
      const key = m.k + ':' + (shared ? '' : (m.tag || '')) + ':' + (m.ch || '') + ':' + (m.ax ?? '') + ':' + (m.i ?? '');
      const yv = m.tag === 'b' ? y2 : y1;
      const d = w * (J[3 * i] * yv.x + J[3 * i + 1] * yv.y + J[3 * i + 2] * yv.z);
      acc.set(key, (acc.get(key) || 0) + d);
    }

    // δ を適用
    for (const [key, d0] of acc) {
      const parts = key.split(':');
      const k = parts[0], tag = parts[1], ch = parts[2], ax = parts[3] === '' ? 0 : Number(parts[3]);
      const idx = parts[4] === '' ? 0 : Number(parts[4]);
      const isB = tag === 'b';
      const rk = isB ? rV : r;
      const side = isB ? sideV : sideKey;
      const ang = isB ? aV : a;
      const armS = this.armState(side);
      let d = d0;
      switch (k) {
        case 'wrist':
          setSigned(ang, ch, signedOf(ang, ch) + deg(clamp(d, -STEP.wrist, STEP.wrist)));
          this.applyWrist(rk, ang); // 次の反復の評価に間に合うよう、その場で手の向きを更新
          break;
        case 'elbow':
          armS.elbow = clamp(armS.elbow + clamp(d, -STEP.rot, STEP.rot), LIM.elbow[0], LIM.elbow[1]);
          this.applyForeArm(rk, side, armS.elbow);
          break;
        case 'arm':
          applyQuatDelta(rk.arm, AX[ax], clamp(d, -STEP.arm, STEP.arm), LIM.armSwing);
          armS.armQ.copy(rk.arm.quaternion);
          break;
        case 'clav':
          applyEulerDelta(rk.clav, armS.clavE, AX[ax], clamp(d, -STEP.clav, STEP.clav), LIM.clav);
          break;
        case 'spine':
          applyEulerDelta(core.spine[idx], this.spineE[idx], AX[ax], clamp(d, -STEP.spine, STEP.spine), LIM.spine);
          break;
        case 'hips':
          applyEulerDelta(core.hips, this.hipsE, AX[ax], clamp(d, -STEP.hips, STEP.hips), LIM.hips);
          break;
        case 'root': {
          const lim = LIM.root[ax];
          const v = clamp(this.root.getComponent(ax) + clamp(d, -STEP.root, STEP.root), lim[0], lim[1]);
          this.root.setComponent(ax, v);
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
  solveHeadLook(P, gLocal, sideKey = this.side) {
    const r = this.rig[sideKey];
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

  // 前腕の回旋＋手首の屈伸・橈尺（肘の追加屈曲げは elbowRad）
  poseHand(k, r, elbowRad) {
    this.applyForeArm(r, k, elbowRad);
    this.applyWrist(r, this.angles[k]);
  }

  // sideKey は「操作中の手」。両腕は arms に保持された状態をそのまま反映する。
  // つかっていない側の腕は、体的動きに応じて自然に下ろす（リラックス時は太腿の上）。
  apply(sideKey) {
    const c = this.core;
    c.hips.position.copy(this.hipsRest).add(this.root).add(this.slide);
    setEuler(c.hips, this.hipsE);
    for (let i = 0; i < 3; i++) setEuler(c.spine[i], this.spineE[i]);
    // 肩の付け根は常にレスト位置に固定する（引っ張って肩が引き剥がれないように）
    for (const k of ['left', 'right']) this.rig[k].clav.position.copy(this.clavRest[k]);

    for (const k of ['left', 'right']) {
      const r = this.rig[k];
      const arm = this.arms[k];
      if (!this.active) {
        // リーチ IK を使っていないときは、手首の角度だけをそのまま反映する
        r.clav.quaternion.identity();
        r.arm.quaternion.identity();
        this.poseHand(k, r, 0);
        continue;
      }
      const rest = this.restArms[k];
      if (arm.relaxArmSet) {
        // 動かしたことのある手は、保持している姿勢をそのまま反映
        // （リラックス姿勢で両方まだ動かしていない場合はどちらも太腿の上の共通姿勢へ）
        setEuler(r.clav, arm.clavE);
        r.arm.quaternion.copy(arm.armQ);
        this.poseHand(k, r, arm.elbow);
        // リラックス姿勢では、手を動かし始めるまで手のひらを太腿の上に伏せる
        if (arm.handW > 1e-3) r.hand.quaternion.slerp(rest.handQ, arm.handW);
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
      this.updateWorld();
      // 腕・手が体に埋まらないよう、回転だけ（肩の位置は動かさず）外へ逃がす。
      // IK の保持状態には書き戻さず、表示のときだけ補正する。
      // ただしリラックス姿勢で太腿の上に置いたままの腕は、太腿に触れているのが正常なので
      // 補正しない（補正すると手が太腿から浮き上がってしまう）。
      for (const k of ['left', 'right']) {
        const arm = this.arms[k];
        if (!arm.relaxArmSet && this.relaxW > 0.5) continue;
        this.avoidArmPenetration(k, 10, true);
        this.resolveElbowClearance(k, true);
        this.avoidArmPenetration(k, 4, true);
      }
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
