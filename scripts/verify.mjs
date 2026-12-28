// ブラウザ検証スクリプト（playwright-core + ローカルの Chrome）
// 使い方:  node scripts/verify.mjs [baseUrl] [--quick]
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const BASE = process.argv.find((a) => a.startsWith('http')) || 'http://127.0.0.1:8787/';
const OUT = resolve('shots');
if (!existsSync(OUT)) mkdirSync(OUT, { recursive: true });

const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];
const executablePath = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!executablePath) { console.error('Chrome / Edge not found'); process.exit(1); }

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-dev-shm-usage'],
});
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'ja-JP', acceptDownloads: true });
const page = await context.newPage();

const logs = [];
const errors = [];
page.on('console', (m) => {
  const line = `[${m.type()}] ${m.text()}`;
  logs.push(line);
  if (m.type() === 'error') errors.push(line);
});
page.on('pageerror', (e) => { errors.push(`[pageerror] ${e.message}`); logs.push(`[pageerror] ${e.message}`); });
page.on('requestfailed', (r) => { const l = `[requestfailed] ${r.url()} ${r.failure()?.errorText}`; errors.push(l); logs.push(l); });

const shot = async (name) => { await page.screenshot({ path: `${OUT}/${name}.png` }); console.log('shot:', name); };
const round = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Math.round(v * 10) / 10]));
const angles = async () => round(await page.evaluate(() => window.__wristRom.state.angles[window.__wristRom.state.side]));
const uiState = async () => page.evaluate(() => ({
  cards: [...document.querySelectorAll('.axis-card')].map((c) => ({ axis: c.dataset.axis, tone: c.dataset.tone, val: c.querySelector('.axis-value b').textContent, chip: c.querySelector('.axis-chip').textContent, hint: c.querySelector('.axis-hint').textContent })),
  arcs: [...document.querySelectorAll('.group-arc')].map((c) => ({ tone: c.dataset.tone, text: c.textContent })),
  logCount: document.getElementById('logCount').textContent,
  meta: document.getElementById('panelMeta').textContent,
  view: [...document.querySelectorAll('.view-nav button.active')].map((b) => b.dataset.view).join(','),
  side: [...document.querySelectorAll('.side-switch button[aria-checked="true"]')].map((b) => b.dataset.side).join(','),
}));
const handPoint = async (offset = 0.07) => page.evaluate((off) => {
  const { rig, state, camera } = window.__wristRom;
  const r = rig[state.side];
  const W = r.hand.getWorldPosition(r.rest.W.clone());
  const tip = r.rest.tip.clone().sub(r.rest.W);
  r.hand.localToWorld(tip);            // 現在の姿勢での指先
  const f = tip.clone().sub(W).normalize();
  const p = W.clone().addScaledVector(f, off);
  p.project(camera);
  const rect = document.getElementById('gl').getBoundingClientRect();
  return { x: (p.x * 0.5 + 0.5) * rect.width + rect.left, y: (-p.y * 0.5 + 0.5) * rect.height + rect.top };
}, offset);

// いま掴んでいる手の点（ドラッグ中）の画面位置
const grabScreen = async () => page.evaluate(() => {
  const { state, rig, camera } = window.__wristRom;
  const d = state.drag;
  if (!d) return null;
  const p = d.gLocal.clone();
  rig[state.side].hand.localToWorld(p);
  p.project(camera);
  const rect = document.getElementById('gl').getBoundingClientRect();
  return { x: (p.x * 0.5 + 0.5) * rect.width + rect.left, y: (-p.y * 0.5 + 0.5) * rect.height + rect.top };
});

// リーチ IK の状態（残差・姿勢メトリクス・角度）
const reachInfo = async () => page.evaluate(() => {
  const { solvers, state, rig, camera } = window.__wristRom;
  const s = solvers[state.side];
  const r1 = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Math.round(v * 10) / 10]));
  const r3 = (v) => v.toArray().map((x) => Math.round(x * 1000) / 1000);
  const p = state.drag ? state.drag.gLocal.clone() : null;
  if (p) rig[state.side].hand.localToWorld(p);
  return { active: s.active, errMm: Math.round(s.lastError * 10000) / 10, metrics: r1(s.metrics), angles: r1(state.angles[state.side]), root: r3(s.root), slide: r3(s.slide), target: state.drag ? r3(state.drag.target) : null, hand: p ? r3(p) : null, cam: r3(camera.position) };
});

const failures = [];
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  if (!cond) failures.push(`${name} ${detail}`);
};

// ドラッグして、掴んだ点がマウス位置に届いたかを返す
const dragReach = async (to, steps = 26) => {
  const from = await handPoint();
  await page.mouse.move(from.x, from.y);
  await page.waitForTimeout(140);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
    await page.waitForTimeout(26);
  }
  await page.waitForTimeout(130);
  const g = await grabScreen();
  if (!g) throw new Error('drag did not start (pointerdown not on the hand / canvas)');
  const info = await reachInfo();
  await page.mouse.up();
  await page.waitForTimeout(140);
  return { offX: g.x - to.x, offY: g.y - to.y, dist: Math.hypot(g.x - to.x, g.y - to.y), ...info };
};

const drag = async (from, dx, dy, steps = 14, opts = {}) => {
  await page.mouse.move(from.x, from.y);
  await page.waitForTimeout(120);
  if (opts.shift) await page.keyboard.down('Shift');
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(from.x + (dx * i) / steps, from.y + (dy * i) / steps);
    await page.waitForTimeout(opts.wait ?? 45);
  }
  if (opts.beforeUp) await opts.beforeUp();
  await page.mouse.up();
  if (opts.shift) await page.keyboard.up('Shift');
  await page.waitForTimeout(250);
};

let failed = false;
try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__wristRom, null, { timeout: 180000 });
  await page.waitForTimeout(3000);
  console.log('model ready');
  await shot('01-initial');
  console.log('ui', JSON.stringify(await uiState()));

  // --- ホバー ---
  let hp = await handPoint();
  await page.mouse.move(hp.x, hp.y);
  await page.waitForTimeout(900);
  console.log('hover class:', await page.evaluate(() => document.getElementById('gl').className), 'callout:', await page.evaluate(() => document.getElementById('callout').innerText));
  await shot('02-hover');

  // --- ドラッグ1: 下方向（掌屈） ---
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) { await page.mouse.move(hp.x, hp.y + i * 9); await page.waitForTimeout(70); }
  await page.waitForTimeout(500);
  await shot('03-drag');
  console.log('dragging angles', JSON.stringify(await angles()), 'callout:', await page.evaluate(() => document.getElementById('callout').innerText));
  await page.mouse.up();
  await page.waitForTimeout(500);
  console.log('after drag1 (down=flex)', JSON.stringify(await angles()));

  // --- ドラッグ2: 上方向（背屈） ---
  hp = await handPoint();
  await drag(hp, 0, -130, 14);
  console.log('after drag2 (up=ext)', JSON.stringify(await angles()));
  await shot('04-after-drag-up');

  // --- ドラッグ3: 右方向（橈屈） ---
  hp = await handPoint();
  await drag(hp, 120, 0, 14);
  console.log('after drag3 (right=radial)', JSON.stringify(await angles()));
  await shot('05-after-drag-right');

  // --- ドラッグ4: 左方向（尺屈） ---
  hp = await handPoint();
  await drag(hp, -150, 0, 14);
  console.log('after drag4 (left=ulnar)', JSON.stringify(await angles()));

  // --- リセット → 参考値ジャンプ ---
  await page.click('#resetBtn');
  await page.waitForTimeout(900);
  console.log('after reset', JSON.stringify(await angles()));
  await page.click('.axis-card[data-axis="flex"] .gauge');
  await page.waitForTimeout(1100);
  console.log('after jump flex', JSON.stringify(await angles()), JSON.stringify((await uiState()).cards.find((c) => c.axis === 'flex')));
  await page.click('.axis-card[data-axis="ulnar"] .gauge');
  await page.waitForTimeout(1100);
  console.log('after jump ulnar', JSON.stringify(await angles()));
  await shot('06-reference-jump');

  // --- 前腕回旋（Shift + 横ドラッグ） ---
  hp = await handPoint();
  await drag(hp, 130, 0, 14, { shift: true });
  console.log('after shift-drag right (pronation)', JSON.stringify(await angles()));
  await shot('07-twist');
  // 「前腕をひねる」モードで縦ドラッグ（上＝回外）
  await page.click('#resetBtn');
  await page.waitForTimeout(900);
  await page.click('.dock-seg button[data-dragmode="twist"]');
  await page.waitForTimeout(200);
  hp = await handPoint();
  await drag(hp, 0, -80, 10);
  console.log('twist mode drag up (supination)', JSON.stringify(await angles()));
  await page.click('.dock-seg button[data-dragmode="wrist"]');
  await page.waitForTimeout(200);
  await page.click('#resetBtn');
  await page.waitForTimeout(900);

  // --- 記録 ---
  await page.click('.axis-card[data-axis="flex"] .gauge');
  await page.waitForTimeout(1000);
  await page.click('#recordBtn');
  await page.waitForTimeout(600);
  let st = await uiState();
  console.log('after record: count', st.logCount, 'log items', await page.locator('.log-item').count());
  await shot('08-recorded');

  // --- CSV ダウンロード ---
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), page.click('#exportBtn')]);
  const csvPath = `${OUT}/export.csv`;
  await download.saveAs(csvPath);
  console.log('downloaded:', download.suggestedFilename());

  // --- 左手に切替 ---
  await page.click('.side-switch button[data-side="left"]');
  await page.waitForTimeout(1900);
  st = await uiState();
  console.log('left side ui', JSON.stringify({ meta: st.meta, side: st.side, cards: st.cards.map((c) => `${c.axis}:${c.val}:${c.chip}`) }));
  await shot('09-left');
  let hpL = await handPoint();
  await drag(hpL, 60, 90, 14);
  console.log('left after drag', JSON.stringify(await angles()));
  await shot('10-left-drag');

  // --- 全身ビュー ---
  await page.click('.view-nav button[data-view="full"]');
  await page.waitForTimeout(2100);
  await shot('11-full');

  // --- 手の甲・手のひらビュー ---
  await page.click('.side-switch button[data-side="right"]');
  await page.waitForTimeout(1000);
  await page.click('#resetBtn');
  await page.waitForTimeout(900);
  await page.click('.view-nav button[data-view="dorsal"]');
  await page.waitForTimeout(1900);
  await shot('12-dorsal');
  await page.click('.view-nav button[data-view="palm"]');
  await page.waitForTimeout(1900);
  await shot('13-palm');
  // 手のひら側ビューでもドラッグできる（指先方向＝画面奥へ伸ばす動きなので腕が補う）
  hp = await handPoint();
  await drag(hp, 0, -90, 12);
  console.log('palm-view drag up', JSON.stringify(await angles()));
  await shot('13b-palm-drag');

  // --- ヘルプ ---
  await page.click('.view-nav button[data-view="hand"]');
  await page.waitForTimeout(1700);
  await page.click('#resetBtn');
  await page.waitForTimeout(800);
  await page.click('.axis-card[data-axis="flex"] .gauge');
  await page.waitForTimeout(1000);
  await page.click('#helpBtn');
  await page.waitForTimeout(500);
  await shot('14-help');
  await page.keyboard.press('Escape');

  // --- 基準値 AAOS ---
  await page.selectOption('#basisSelect', 'aaos');
  await page.waitForTimeout(500);
  st = await uiState();
  console.log('aaos cards', JSON.stringify(st.cards.map((c) => `${c.axis}:${c.hint}`)), JSON.stringify(st.arcs.map((a) => a.text)));

  // --- キーボード操作 ---
  await page.click('#resetBtn');
  await page.waitForTimeout(800);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(300);
  console.log('after keys', JSON.stringify(await angles()));

  // --- 背景ドラッグで視点回転（角度は変わらないこと） ---
  const before = JSON.stringify(await angles());
  console.log('orbit start: hitTest(720,250)=', await page.evaluate(() => window.__wristRom.hitTestHand(720, 250)), 'hitTest(675,500)=', await page.evaluate(() => window.__wristRom.hitTestHand(675, 500)));
  await page.mouse.move(720, 250);
  await page.mouse.down();
  await page.mouse.move(830, 300, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(700);
  const after = JSON.stringify(await angles());
  console.log('orbit keeps angles:', before === after, 'camera moved:', await page.evaluate(() => window.__wristRom.camera.position.toArray().map((v) => Math.round(v * 100) / 100)));
  await shot('15-orbited');

  /* ======================================================================
     リーチ IK：手をマウスでどこへ動かしても必ず届く（全身で補う）
     ====================================================================== */
  await page.click('.view-nav button[data-view="full"]');
  await page.waitForTimeout(2300);
  await page.click('.side-switch button[data-side="right"]');
  await page.waitForTimeout(900);
  await page.click('#resetBtn');
  await page.waitForTimeout(1000);
  await shot('16-reach-start');

  const fullTargets = [
    { label: '床・左', x: 420, y: 790, need: (m) => m.squatCm >= 20 && m.lookDeg >= 40 },
    { label: '床・中央', x: 700, y: 790, need: (m) => m.squatCm >= 20 && m.bendDeg >= 10 && m.lookDeg >= 40 && m.stanceCm >= 5 },
    { label: '床・右', x: 1050, y: 790, need: (m) => m.squatCm >= 25 && m.bendDeg >= 20 },
    { label: '左上', x: 420, y: 90, need: (m) => m.armDeg >= 25 },
    { label: '右上', x: 1050, y: 90, need: (m) => m.armDeg >= 25 },
    { label: '右中', x: 1050, y: 450, need: (m) => m.armDeg >= 25 },
  ];
  for (const t of fullTargets) {
    const r = await dragReach({ x: t.x, y: t.y });
    console.log(`reach full [${t.label}]`, `off=(${r.offX.toFixed(2)}, ${r.offY.toFixed(2)})px err=${r.errMm}mm`, 'metrics', JSON.stringify(r.metrics), 'angles', JSON.stringify(r.angles));
    check(`全身ビュー ${t.label}：掴んだ点がマウスに届く`, r.dist < 2.5, `off=(${r.offX.toFixed(2)}, ${r.offY.toFixed(2)})px`);
    check(`全身ビュー ${t.label}：IK 残差`, r.errMm < 3, `${r.errMm}mm`);
    check(`全身ビュー ${t.label}：手首は可動上限内`, r.angles.flex <= 110.01 && r.angles.ext <= 90.01 && r.angles.radial <= 45.01 && r.angles.ulnar <= 50.01, JSON.stringify(r.angles));
    check(`全身ビュー ${t.label}：全身で補っている`, t.need(r.metrics), JSON.stringify(r.metrics));
    await shot(`16-reach-full-${t.x}-${t.y}`);
  }

  // ニュートラル復帰：角度・姿勢・位置がすべて元に戻る
  await page.click('#resetBtn');
  await page.waitForTimeout(1100);
  const afterReset = await page.evaluate(() => {
    const { solvers, state, rig } = window.__wristRom;
    const s = solvers[state.side];
    const W = rig[state.side].hand.getWorldPosition(rig[state.side].rest.W.clone());
    return { active: s.active, angles: { ...state.angles[state.side] }, dist: W.distanceTo(rig[state.side].rest.W), root: s.root.toArray(), slide: s.slide.toArray() };
  });
  console.log('after reset (reach):', JSON.stringify(afterReset));
  check('ニュートラル復帰：IK が解除される', afterReset.active === false);
  check('ニュートラル復帰：手首位置がレストに戻る', afterReset.dist < 0.002, `${(afterReset.dist * 1000).toFixed(2)}mm`);
  check('ニュートラル復帰：角度が 0 に戻る', Object.values(afterReset.angles).every((v) => v < 0.05), JSON.stringify(afterReset.angles));

  // 手首アップ（近接）ビュー：手首の可動域を優先して使う
  await page.click('.view-nav button[data-view="hand"]');
  await page.waitForTimeout(1900);
  await page.click('#resetBtn');
  await page.waitForTimeout(1000);
  let hp0 = await handPoint();
  const rDown = await dragReach({ x: hp0.x, y: hp0.y + 300 });
  console.log('reach hand-view down', `off=(${rDown.offX.toFixed(2)}, ${rDown.offY.toFixed(2)})px`, JSON.stringify(rDown.angles), JSON.stringify(rDown.metrics));
  check('手首アップ：下へドラッグで届く', rDown.dist < 2.5, `off=(${rDown.offX.toFixed(2)}, ${rDown.offY.toFixed(2)})px`);
  check('手首アップ：下へドラッグはまず掌屈を使う', rDown.angles.flex >= 35, `flex=${rDown.angles.flex}`);
  await shot('17-reach-hand-down');
  await page.click('#resetBtn');
  await page.waitForTimeout(1000);
  hp0 = await handPoint();
  const rUp = await dragReach({ x: hp0.x - 240, y: hp0.y - 300 });
  console.log('reach hand-view up-left', `off=(${rUp.offX.toFixed(2)}, ${rUp.offY.toFixed(2)})px`, JSON.stringify(rUp.angles), JSON.stringify(rUp.metrics));
  check('手首アップ：左上へドラッグで届く', rUp.dist < 2.5, `off=(${rUp.offX.toFixed(2)}, ${rUp.offY.toFixed(2)})px`);
  check('手首アップ：左上へドラッグは背屈・尺屈を使う', rUp.angles.ext >= 25 && rUp.angles.ulnar >= 15, `ext=${rUp.angles.ext} ulnar=${rUp.angles.ulnar}`);
  await shot('18-reach-hand-upleft');

  // 前腕回旋（Shift＋ドラッグ）：手首の角度は変えず、体だけで掴んだ点を保つ
  await page.click('#resetBtn');
  await page.waitForTimeout(1000);
  hp0 = await handPoint();
  await page.mouse.move(hp0.x, hp0.y);
  await page.waitForTimeout(140);
  await page.keyboard.down('Shift');
  await page.mouse.down();
  for (let i = 1; i <= 14; i++) { await page.mouse.move(hp0.x + (120 * i) / 14, hp0.y); await page.waitForTimeout(30); }
  await page.waitForTimeout(130);
  const twState = await page.evaluate(() => {
    const { solvers, state, rig, camera } = window.__wristRom;
    const d = state.drag;
    const p = d.gLocal.clone(); rig[state.side].hand.localToWorld(p);
    const off = p.distanceTo(d.target);
    return { angles: { ...state.angles[state.side] }, off, active: solvers[state.side].active };
  });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await page.waitForTimeout(200);
  console.log('reach twist', JSON.stringify(twState));
  check('回旋ドラッグ：回内が進む', twState.angles.pronation >= 45, `pronation=${twState.angles.pronation.toFixed(1)}`);
  check('回旋ドラッグ：手首の屈伸・橈尺は動かない', twState.angles.flex + twState.angles.ext + twState.angles.radial + twState.angles.ulnar < 0.5, JSON.stringify(twState.angles));
  check('回旋ドラッグ：掴んだ点は動かない', twState.off < 0.004, `${(twState.off * 1000).toFixed(2)}mm`);

  // 左手でも全身ビューの端まで届く
  await page.click('#resetBtn');
  await page.waitForTimeout(900);
  await page.click('.view-nav button[data-view="full"]');
  await page.waitForTimeout(2100);
  await page.click('.side-switch button[data-side="left"]');
  await page.waitForTimeout(1000);
  await page.click('#resetBtn');
  await page.waitForTimeout(1000);
  const rL = await dragReach({ x: 420, y: 790 });
  console.log('reach full [左手・床左（体の前を横切る）]', `off=(${rL.offX.toFixed(2)}, ${rL.offY.toFixed(2)})px`, JSON.stringify(rL.metrics), JSON.stringify(rL.angles), 'root', JSON.stringify(rL.root), 'slide', JSON.stringify(rL.slide), 'target', JSON.stringify(rL.target), 'hand', JSON.stringify(rL.hand), 'cam', JSON.stringify(rL.cam));
  check('左手・全身ビュー：床左へ届く', rL.dist < 2.5, `off=(${rL.offX.toFixed(2)}, ${rL.offY.toFixed(2)})px`);
  check('左手・全身ビュー：しゃがみ・前屈・下向きで補う', rL.metrics.squatCm >= 20 && rL.metrics.bendDeg >= 10 && rL.metrics.lookDeg >= 40, JSON.stringify(rL.metrics));
  await shot('19-reach-left-floor');
  const rL2 = await dragReach({ x: 1050, y: 100 });
  console.log('reach full [左手・右上]', `off=(${rL2.offX.toFixed(2)}, ${rL2.offY.toFixed(2)})px`, JSON.stringify(rL2.metrics), JSON.stringify(rL2.angles));
  check('左手・全身ビュー：右上へ届く', rL2.dist < 2.5, `off=(${rL2.offX.toFixed(2)}, ${rL2.offY.toFixed(2)})px`);
  await shot('20-reach-left-up');

  /* ======================================================================
     リラックス（尻餅をついて足を広げた姿勢）
     ====================================================================== */
  await page.click('.dock-seg button[data-pose="stand"]');
  await page.waitForTimeout(1500);
  await page.click('.side-switch button[data-side="right"]');
  await page.waitForTimeout(900);
  await page.click('#resetBtn');
  await page.waitForTimeout(900);
  await page.click('.dock-seg button[data-pose="relax"]');
  await page.waitForTimeout(2900);
  await shot('21-relax');

  const relaxInfo = async () => page.evaluate(() => {
    const { solvers, state, rig } = window.__wristRom;
    const s = solvers[state.side];
    const V3 = rig.core.hips.position.constructor;
    const w = (b) => b.getWorldPosition(new V3());
    const r3 = (v) => Math.round(v * 1000) / 1000;
    const hip = w(rig.core.hips);
    const kneeL = w(rig.legs.left.leg), kneeR = w(rig.legs.right.leg);
    const footL = w(rig.legs.left.foot), footR = w(rig.legs.right.foot);
    const wR = w(rig.right.hand), wL = w(rig.left.hand);
    const tipR = rig.right.rest.tip.clone().sub(rig.right.rest.W); rig.right.hand.localToWorld(tipR);
    const tipL = rig.left.rest.tip.clone().sub(rig.left.rest.W); rig.left.hand.localToWorld(tipL);
    return {
      active: s.active, relaxW: r3(s.relaxW), handW: r3(s.handW), pose: state.pose, side: state.side, rootY: r3(s.root.y),
      hipsY: r3(hip.y), kneeLY: r3(kneeL.y), kneeRY: r3(kneeR.y),
      footLX: r3(footL.x), footRX: r3(footR.x), footLZ: r3(footL.z), footRZ: r3(footR.z),
      wRy: r3(wR.y), wLy: r3(wL.y), tipRy: r3(tipR.y), tipLy: r3(tipL.y),
      wR: [r3(wR.x), r3(wR.y), r3(wR.z)], wL: [r3(wL.x), r3(wL.y), r3(wL.z)],
      angles: Object.fromEntries(Object.entries(state.angles[state.side]).map(([k, v]) => [k, Math.round(v * 10) / 10])),
    };
  });

  const relax = await relaxInfo();
  console.log('relax', JSON.stringify(relax));
  check('リラックス：IK 状態で尻餅の姿勢になる', relax.active && relax.relaxW > 0.99 && relax.pose === 'relax');
  check('リラックス：骨盤が床の高さまで下りる', relax.rootY <= -0.69 && relax.hipsY < 0.16, `rootY=${relax.rootY} hipsY=${relax.hipsY}`);
  check('リラックス：両足を前へ広げて置く', relax.footLZ > 0.5 && relax.footRZ > 0.5 && relax.footLX > 0.38 && relax.footRX < -0.38, `L=(${relax.footLX},${relax.footLZ}) R=(${relax.footRX},${relax.footRZ})`);
  check('リラックス：膝を立てて開く', relax.kneeLY > 0.18 && relax.kneeRY > 0.18, `kneeY=${relax.kneeLY}`);
  check('リラックス：両手が太腿の上に置かれる', relax.wRy > 0.15 && relax.wRy < 0.4 && relax.wLy > 0.15 && relax.wLy < 0.4 && relax.tipRy > relax.wRy - 0.05 && relax.handW > 0.99, `wR=${relax.wR} wL=${relax.wL}`);
  check('リラックス：手首の角度は 0 のまま', Object.values(relax.angles).every((v) => v < 0.05), JSON.stringify(relax.angles));

  // 左手に切り替えても同じ姿勢を保ち、左手も太腿の上に置かれる
  await page.click('.side-switch button[data-side="left"]');
  await page.waitForTimeout(1400);
  const relaxL = await relaxInfo();
  console.log('relax (left)', JSON.stringify(relaxL));
  check('リラックス：左手に切り替えても姿勢を保つ', relaxL.active && relaxL.relaxW > 0.99 && relaxL.rootY <= -0.69 && relaxL.footLX > 0.38, `rootY=${relaxL.rootY}`);
  check('リラックス：切り替えた側の手も太腿の上', Math.abs(relaxL.wLy - relax.wLy) < 0.01 && Math.abs(relaxL.wRy - relax.wRy) < 0.01, `wL=${relaxL.wL}`);
  await shot('22-relax-left');

  // リラックス姿勢から手を上へドラッグしても届く（体を起こして補う）
  const rRelax = await dragReach({ x: 700, y: 180 });
  console.log('relax drag up', `off=(${rRelax.offX.toFixed(2)}, ${rRelax.offY.toFixed(2)})px`, JSON.stringify(rRelax.metrics), JSON.stringify(rRelax.angles));
  check('リラックスから手を上へドラッグ：掴んだ点がマウスに届く', rRelax.dist < 2.5, `off=(${rRelax.offX.toFixed(2)}, ${rRelax.offY.toFixed(2)})px`);
  check('リラックスから手を上へドラッグ：体を起こして補う', rRelax.root[1] > -0.69 && rRelax.angles.ext <= 90.01 && rRelax.angles.radial <= 45.01, `rootY=${rRelax.root[1]} angles=${JSON.stringify(rRelax.angles)}`);
  await shot('23-relax-drag');

  // 「立ち」でニュートラルに戻る
  await page.click('.dock-seg button[data-pose="stand"]');
  await page.waitForTimeout(1600);
  const backStand = await page.evaluate(() => {
    const { solvers, state, rig } = window.__wristRom;
    const s = solvers[state.side];
    const W = rig[state.side].hand.getWorldPosition(rig[state.side].rest.W.clone());
    return { active: s.active, relaxW: s.relaxW, pose: state.pose, rootY: s.root.y, dist: W.distanceTo(rig[state.side].rest.W), angles: { ...state.angles[state.side] } };
  });
  console.log('back to stand', JSON.stringify(backStand));
  check('「立ち」でニュートラルに戻る', !backStand.active && backStand.pose === 'stand' && backStand.rootY === 0 && backStand.dist < 0.002, `dist=${(backStand.dist * 1000).toFixed(2)}mm`);
  check('「立ち」で角度も 0 に戻る', Object.values(backStand.angles).every((v) => v < 0.05), JSON.stringify(backStand.angles));
  await shot('24-stand-again');

  console.log(`\nreach checks failed: ${failures.length}`);
  for (const f of failures) console.log('  FAILED:', f);
} catch (err) {
  failed = true;
  console.error('VERIFY ERROR:', err.message);
  try { await shot('99-error'); } catch { /* noop */ }
} finally {
  console.log('\n--- console logs ---');
  for (const l of logs) console.log(l);
  console.log(`\nerrors: ${errors.length}, failed checks: ${failures.length}`);
  await browser.close();
  process.exit(failed || errors.length || failures.length ? 1 : 0);
}
