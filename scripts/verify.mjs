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
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'ja-JP', acceptDownloads: true, hasTouch: true });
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
const angles = async (side) => round(await page.evaluate((s) => ({ ...window.__wristRom.state.angles[s || window.__wristRom.state.side] }), side));
const uiState = async () => page.evaluate(() => ({
  cards: [...document.querySelectorAll('.axis-card')].map((c) => ({ axis: c.dataset.axis, tone: c.dataset.tone, val: c.querySelector('.axis-value b').textContent, chip: c.querySelector('.axis-chip').textContent, hint: c.querySelector('.axis-hint').textContent })),
  arcs: [...document.querySelectorAll('.group-arc')].map((c) => ({ tone: c.dataset.tone, text: c.textContent })),
  logCount: document.getElementById('logCount').textContent,
  meta: document.getElementById('panelMeta').textContent,
  gaugeCollapsed: document.getElementById('gaugePanel').classList.contains('collapsed'),
  gaugeDisplay: getComputedStyle(document.getElementById('gaugePanel')).display,
  visibleButtons: [...document.querySelectorAll('button')].filter((b) => b.offsetParent).map((b) => b.id || b.textContent.trim().slice(0, 12)),
  callout: document.getElementById('callout').innerText,
}));

const handPoint = async (side, offset = 0.07) => page.evaluate(({ side, offset }) => {
  const { rig, camera } = window.__wristRom;
  const r = rig[side || window.__wristRom.state.side];
  const W = r.hand.getWorldPosition(r.rest.W.clone());
  const tip = r.rest.tip.clone().sub(r.rest.W);
  r.hand.localToWorld(tip);            // 現在の姿勢での指先
  const f = tip.clone().sub(W).normalize();
  const p = W.clone().addScaledVector(f, offset);
  p.project(camera);
  const rect = document.getElementById('gl').getBoundingClientRect();
  return { x: (p.x * 0.5 + 0.5) * rect.width + rect.left, y: (-p.y * 0.5 + 0.5) * rect.height + rect.top };
}, { side, offset });

// いま掴んでいる手の点（ドラッグ中）の画面位置
const grabScreen = async (side) => page.evaluate((side) => {
  const { state, rig, camera } = window.__wristRom;
  const d = state.drags[side];
  if (!d) return null;
  const p = d.gLocal.clone();
  rig[side].hand.localToWorld(p);
  p.project(camera);
  const rect = document.getElementById('gl').getBoundingClientRect();
  return { x: (p.x * 0.5 + 0.5) * rect.width + rect.left, y: (-p.y * 0.5 + 0.5) * rect.height + rect.top };
}, side);

// リーチ IK の状態（残差・姿勢メトリクス・角度）
const reachInfo = async (side) => page.evaluate((side) => {
  const { solver, state, rig, camera } = window.__wristRom;
  const k = side || state.side;
  const d = state.drags[k];
  const r1 = (o) => Object.fromEntries(Object.entries(o).map(([key, v]) => [key, Math.round(v * 10) / 10]));
  const r3 = (v) => v.toArray().map((x) => Math.round(x * 1000) / 1000);
  const p = d ? d.gLocal.clone() : null;
  if (p) rig[k].hand.localToWorld(p);
  return { active: solver.active, errMm: Math.round(solver.lastError * 10000) / 10, metrics: r1(solver.metrics), angles: r1(state.angles[k]), root: r3(solver.root), slide: r3(solver.slide), target: d ? r3(d.target) : null, hand: p ? r3(p) : null, cam: r3(camera.position) };
}, side);

// 腕・手が体（胴体・頭・脚・反対側の腕）にめり込んでいないか [m]
const penetration = async () => page.evaluate(() => {
  const { solver, rig } = window.__wristRom;
  const V = rig.core.hips.position.constructor;
  const cols = solver.buildColliders();
  const closest = (p, a, b) => {
    const d = b.clone().sub(a); const l2 = d.lengthSq();
    const t = l2 < 1e-9 ? 0 : Math.max(0, Math.min(1, p.clone().sub(a).dot(d) / l2));
    return p.distanceTo(a.clone().addScaledVector(d, t));
  };
  const worst = { right: 0, left: 0 };
  const detail = { right: '', left: '' };
  for (const k of ['right', 'left']) {
    const r = rig[k];
    const W = r.hand.getWorldPosition(new V());
    const tip = r.rest.tip.clone().sub(r.rest.W);
    r.hand.localToWorld(tip);
    const el = r.foreArm.getWorldPosition(new V());
    const sh = r.arm.getWorldPosition(new V());
    const pts = [
      { p: W, rad: 0.036, n: 'wrist' },
      { p: W.clone().lerp(tip, 0.5), rad: 0.026, n: 'midHand' },
      { p: tip, rad: 0.018, n: 'tip' },
      { p: el, rad: 0.030, n: 'elbow' },
      { p: el.clone().lerp(W, 0.5), rad: 0.032, n: 'foreMid' },
      { p: sh.clone().lerp(el, 0.5), rad: 0.044, n: 'upperMid' },
      { p: sh.clone().lerp(el, 0.85), rad: 0.040, n: 'upperEnd' },
    ];
    const idx = solver._armIdx[k];
    for (const q of pts) {
      for (let j = 0; j < cols.length; j++) {
        if (j >= idx && j < idx + 3) continue; // 自分の腕のカプセルは除く
        const c = cols[j];
        const pen = c.r + q.rad - closest(q.p, c.a, c.b);
        if (pen > worst[k]) { worst[k] = pen; detail[k] = `${q.n}:j${j}`; }
      }
    }
  }
  return { right: +worst.right.toFixed(4), left: +worst.left.toFixed(4), detail };
});

// 肩の付け根がレスト位置から動いていないか [m]（腕が引き伸ばされていないことの指標）
const shoulderOffset = async () => page.evaluate(() => {
  const { solver, rig } = window.__wristRom;
  return Math.max(...['left', 'right'].map((k) => rig[k].clav.position.distanceTo(solver.clavRest[k])));
});

const failures = [];
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  if (!cond) failures.push(`${name} ${detail}`);
};

// ドラッグして、掴んだ点がマウス位置に届いたかを返す
const dragReach = async (to, steps = 26, side = null) => {
  const k = side || await page.evaluate(() => window.__wristRom.state.side);
  const from = await handPoint(k);
  await page.mouse.move(from.x, from.y);
  await page.waitForTimeout(140);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
    await page.waitForTimeout(26);
  }
  await page.waitForTimeout(130);
  const g = await grabScreen(k);
  if (!g) throw new Error('drag did not start (pointerdown not on the hand / canvas)');
  const info = await reachInfo(k);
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
  let st = await uiState();
  console.log('ui', JSON.stringify(st));
  check('初期状態：計測値パネルは畳まれている', st.gaugeCollapsed && st.gaugeDisplay === 'none');
  check('初期状態：選択ボタンが少ない（8個以下）', st.visibleButtons.length <= 8, st.visibleButtons.join(','));
  check('初期状態：画面に数値ゲージが出ていない', await page.locator('.axis-card:visible').count() === 0);

  // --- ホバー ---
  let hp = await handPoint('right');
  await page.mouse.move(hp.x, hp.y);
  await page.waitForTimeout(900);
  console.log('hover class:', await page.evaluate(() => document.getElementById('gl').className), 'callout:', await page.evaluate(() => document.getElementById('callout').innerText));
  await shot('02-hover');

  // --- ドラッグ1: 下方向（掌屈）／ドラッグ中の数値・丸い強調がないこと ---
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) { await page.mouse.move(hp.x, hp.y + i * 9); await page.waitForTimeout(70); }
  await page.waitForTimeout(500);
  const during = await page.evaluate(() => ({
    callout: document.getElementById('callout').innerText,
    gaugeVisible: getComputedStyle(document.getElementById('gaugePanel')).display !== 'none',
    overlay: document.querySelectorAll('.overlay, .halo, .ring, canvas.overlay').length,
    drags: Object.keys(window.__wristRom.state.drags),
  }));
  console.log('during drag', JSON.stringify(during), 'angles', JSON.stringify(await angles()));
  check('ドラッグ中：吹き出しに数値がない', !/\d/.test(during.callout), JSON.stringify(during.callout));
  check('ドラッグ中：円形ハイライト／オーバーレイがない', during.overlay === 0);
  check('ドラッグ中：計測値パネルは閉じたまま', !during.gaugeVisible);
  await shot('03-drag');
  await page.mouse.up();
  await page.waitForTimeout(500);
  console.log('after drag1 (down=flex)', JSON.stringify(await angles()));

  // --- ドラッグ2〜4: 背屈・橈屈・尺屈 ---
  hp = await handPoint('right');
  await drag(hp, 0, -130, 14);
  console.log('after drag2 (up=ext)', JSON.stringify(await angles()));
  await shot('04-after-drag-up');
  hp = await handPoint('right');
  await drag(hp, 120, 0, 14);
  console.log('after drag3 (right=radial)', JSON.stringify(await angles()));
  await shot('05-after-drag-right');
  hp = await handPoint('right');
  await drag(hp, -150, 0, 14);
  console.log('after drag4 (left=ulnar)', JSON.stringify(await angles()));

  // --- 計測値を開く／参考値ジャンプ／記録 ---
  await page.click('#gaugeToggle');
  await page.waitForTimeout(300);
  st = await uiState();
  check('「計測値」を押すと数値が見える', !st.gaugeCollapsed && st.gaugeDisplay !== 'none' && await page.locator('.axis-card:visible').count() === 6);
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
  hp = await handPoint('right');
  await drag(hp, 130, 0, 14, { shift: true });
  console.log('after shift-drag right (pronation)', JSON.stringify(await angles()));
  await shot('07-twist');
  await page.click('#resetBtn');
  await page.waitForTimeout(900);

  // --- 記録 & CSV ---
  await page.click('.axis-card[data-axis="flex"] .gauge');
  await page.waitForTimeout(1000);
  await page.click('#recordBtn');
  await page.waitForTimeout(600);
  st = await uiState();
  console.log('after record: count', st.logCount, 'log items', await page.locator('.log-item').count());
  await shot('08-recorded');
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), page.click('#exportBtn')]);
  const csvPath = `${OUT}/export.csv`;
  await download.saveAs(csvPath);
  console.log('downloaded:', download.suggestedFilename());

  // --- 基準値 AAOS ---
  await page.selectOption('#basisSelect', 'aaos');
  await page.waitForTimeout(500);
  st = await uiState();
  console.log('aaos cards', JSON.stringify(st.cards.map((c) => `${c.axis}:${c.hint}`)), JSON.stringify(st.arcs.map((a) => a.text)));
  await page.selectOption('#basisSelect', 'joa');
  await page.waitForTimeout(300);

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
  await shot('09-orbited');

  // --- ヘルプ ---
  await page.click('#helpBtn');
  await page.waitForTimeout(400);
  await shot('10-help');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  st = await uiState();
  check('Esc で計測値が閉じる', st.gaugeCollapsed && st.gaugeDisplay === 'none');
  await page.click('#gaugeToggle');
  await page.waitForTimeout(250);
  await page.click('#gaugeClose');
  await page.waitForTimeout(250);
  st = await uiState();
  check('「×」で計測値が閉じる', st.gaugeCollapsed && st.gaugeDisplay === 'none');

  /* ======================================================================
     リーチ IK：手をマウスでどこへ動かしても必ず届く（全身で補う）
     ====================================================================== */
  await page.evaluate(() => window.__wristRom.setView('full'));
  await page.waitForTimeout(2300);
  await page.click('#resetBtn');
  await page.waitForTimeout(1000);
  await shot('11-reach-start');

  // 脚や体の内部を指すターゲットは「表面で止まる」のが正しいため、許容差を別に持たせる
  const fullTargets = [
    { label: '床・左', x: 420, y: 790, tol: 2.5, errTol: 3, need: (m) => m.squatCm >= 20 && m.lookDeg >= 40 },
    { label: '床・中央', x: 700, y: 790, tol: 2.5, errTol: 3, need: (m) => m.squatCm >= 20 && m.bendDeg >= 10 && m.lookDeg >= 40 && m.stanceCm >= 5 },
    { label: '床・右', x: 1050, y: 790, tol: 2.5, errTol: 3, need: (m) => m.squatCm >= 25 && m.lookDeg >= 30 && m.stanceCm >= 5 },
    { label: '左上', x: 420, y: 90, tol: 2.5, errTol: 3, need: (m) => m.armDeg >= 25 },
    { label: '右上', x: 1050, y: 90, tol: 2.5, errTol: 3, need: (m) => m.armDeg >= 25 },
    { label: '右中', x: 1050, y: 450, tol: 2.5, errTol: 3, need: (m) => m.armDeg >= 25 },
  ];
  for (const t of fullTargets) {
    await page.click('#resetBtn');
    await page.waitForTimeout(900);
    const r = await dragReach({ x: t.x, y: t.y });
    console.log(`reach full [${t.label}]`, `off=(${r.offX.toFixed(2)}, ${r.offY.toFixed(2)})px err=${r.errMm}mm`, 'metrics', JSON.stringify(r.metrics), 'angles', JSON.stringify(r.angles));
    check(`全身ビュー ${t.label}：掴んだ点がマウスに届く（体で止まるぶんは表面まで）`, r.dist < t.tol, `off=(${r.offX.toFixed(2)}, ${r.offY.toFixed(2)})px`);
    check(`全身ビュー ${t.label}：IK 残差`, r.errMm < t.errTol, `${r.errMm}mm`);
    check(`全身ビュー ${t.label}：肩が外れない`, (await shoulderOffset()) < 0.0005);
    check(`全身ビュー ${t.label}：手首は可動上限内`, r.angles.flex <= 110.01 && r.angles.ext <= 90.01 && r.angles.radial <= 45.01 && r.angles.ulnar <= 50.01, JSON.stringify(r.angles));
    check(`全身ビュー ${t.label}：全身で補っている`, t.need(r.metrics), JSON.stringify(r.metrics));
    await shot(`12-reach-full-${t.x}-${t.y}`);
  }

  // 体の前（胸・腹・膝・床）へドラッグしても、手や腕が体を貫通しない
  for (const t of [{ label: '胸の前', x: 720, y: 300 }, { label: 'お腹', x: 720, y: 460 }, { label: 'ひざ', x: 780, y: 680 }, { label: '床中央', x: 720, y: 790 }]) {
    await page.click('#resetBtn');
    await page.waitForTimeout(900);
    const r = await dragReach({ x: t.x, y: t.y });
    const pen = await penetration();
    const sh = await shoulderOffset();
    console.log(`contact [${t.label}]`, `off=${r.dist.toFixed(2)}px`, 'penetration', pen, 'shoulder', sh);
    check(`体に触れるターゲット ${t.label}：届く`, r.dist < 2.5, `${r.dist.toFixed(2)}px`);
    check(`体に触れるターゲット ${t.label}：指先まで貫通しない`, pen.right < 0.006 && pen.left < 0.006, JSON.stringify(pen));
    check(`体に触れるターゲット ${t.label}：肩が外れない`, sh < 0.0005, `${(sh * 1000).toFixed(2)}mm`);
  }

  // ニュートラル復帰
  await page.click('#resetBtn');
  await page.waitForTimeout(1100);
  const afterReset = await page.evaluate(() => {
    const { solver, state, rig } = window.__wristRom;
    const W = rig[state.side].hand.getWorldPosition(rig[state.side].rest.W.clone());
    return { active: solver.active, angles: { ...state.angles[state.side] }, dist: W.distanceTo(rig[state.side].rest.W), root: solver.root.toArray(), slide: solver.slide.toArray() };
  });
  console.log('after reset (reach):', JSON.stringify(afterReset));
  check('ニュートラル復帰：IK が解除される', afterReset.active === false);
  check('ニュートラル復帰：手首位置がレストに戻る', afterReset.dist < 0.002, `${(afterReset.dist * 1000).toFixed(2)}mm`);
  check('ニュートラル復帰：角度が 0 に戻る', Object.values(afterReset.angles).every((v) => v < 0.05), JSON.stringify(afterReset.angles));

  // 手首アップ（近接）ビュー：手首の可動域を優先して使う
  await page.evaluate(() => window.__wristRom.setView('hand'));
  await page.waitForTimeout(1900);
  await page.click('#resetBtn');
  await page.waitForTimeout(1000);
  let hp0 = await handPoint('right');
  const rDown = await dragReach({ x: hp0.x, y: hp0.y + 300 });
  console.log('reach hand-view down', `off=(${rDown.offX.toFixed(2)}, ${rDown.offY.toFixed(2)})px`, JSON.stringify(rDown.angles), JSON.stringify(rDown.metrics));
  check('手首アップ：下へドラッグで届く', rDown.dist < 2.5, `off=(${rDown.offX.toFixed(2)}, ${rDown.offY.toFixed(2)})px`);
  check('手首アップ：下へドラッグはまず掌屈を使う', rDown.angles.flex >= 35, `flex=${rDown.angles.flex}`);
  await shot('13-reach-hand-down');
  await page.click('#resetBtn');
  await page.waitForTimeout(1000);
  hp0 = await handPoint('right');
  const rUp = await dragReach({ x: hp0.x - 240, y: hp0.y - 300 });
  console.log('reach hand-view up-left', `off=(${rUp.offX.toFixed(2)}, ${rUp.offY.toFixed(2)})px`, JSON.stringify(rUp.angles), JSON.stringify(rUp.metrics));
  check('手首アップ：左上へドラッグで届く', rUp.dist < 2.5, `off=(${rUp.offX.toFixed(2)}, ${rUp.offY.toFixed(2)})px`);
  check('手首アップ：左上へドラッグは背屈・尺屈を使う', rUp.angles.ext >= 25 && rUp.angles.ulnar >= 15, `ext=${rUp.angles.ext} ulnar=${rUp.angles.ulnar}`);
  await shot('14-reach-hand-upleft');

  // 前腕回旋（Shift＋ドラッグ）：手首の角度は変えず、体だけで掴んだ点を保つ
  await page.click('#resetBtn');
  await page.waitForTimeout(1000);
  hp0 = await handPoint('right');
  await page.mouse.move(hp0.x, hp0.y);
  await page.waitForTimeout(140);
  await page.keyboard.down('Shift');
  await page.mouse.down();
  for (let i = 1; i <= 14; i++) { await page.mouse.move(hp0.x + (120 * i) / 14, hp0.y); await page.waitForTimeout(30); }
  await page.waitForTimeout(130);
  const twState = await page.evaluate(() => {
    const { solver, state, rig } = window.__wristRom;
    const d = state.drags.right;
    const p = d.gLocal.clone(); rig.right.hand.localToWorld(p);
    return { angles: { ...state.angles.right }, off: p.distanceTo(d.target), active: solver.active };
  });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await page.waitForTimeout(200);
  console.log('reach twist', JSON.stringify(twState));
  check('回旋ドラッグ：回内が進む', twState.angles.pronation >= 45, `pronation=${twState.angles.pronation.toFixed(1)}`);
  check('回旋ドラッグ：手首の屈伸・橈尺は動かない', twState.angles.flex + twState.angles.ext + twState.angles.radial + twState.angles.ulnar < 0.5, JSON.stringify(twState.angles));
  check('回旋ドラッグ：掴んだ点は動かない', twState.off < 0.004, `${(twState.off * 1000).toFixed(2)}mm`);

  // 左手でも全身ビューの端まで届く
  await page.evaluate(() => { window.__wristRom.setSide('left'); window.__wristRom.setView('full'); });
  await page.waitForTimeout(2100);
  await page.click('#resetBtn');
  await page.waitForTimeout(1000);
  const rL = await dragReach({ x: 420, y: 790 }, 26, 'left');
  console.log('reach full [左手・床左（体の前を横切る）]', `off=(${rL.offX.toFixed(2)}, ${rL.offY.toFixed(2)})px`, JSON.stringify(rL.metrics), JSON.stringify(rL.angles));
  check('左手・全身ビュー：床左へ届く', rL.dist < 2.5, `off=(${rL.offX.toFixed(2)}, ${rL.offY.toFixed(2)})px`);
  check('左手・全身ビュー：しゃがみ・前屈・下向きで補う', rL.metrics.squatCm >= 20 && rL.metrics.lookDeg >= 25, JSON.stringify(rL.metrics));
  await shot('15-reach-left-floor');
  const rL2 = await dragReach({ x: 1050, y: 100 }, 26, 'left');
  console.log('reach full [左手・右上]', `off=(${rL2.offX.toFixed(2)}, ${rL2.offY.toFixed(2)})px`, JSON.stringify(rL2.metrics), JSON.stringify(rL2.angles));
  check('左手・全身ビュー：右上へ届く', rL2.dist < 2.5, `off=(${rL2.offX.toFixed(2)}, ${rL2.offY.toFixed(2)})px`);
  await shot('16-reach-left-up');

  /* ======================================================================
     両手同時ドラッグ（2 本指のタッチイベント）
     ====================================================================== */
  await page.evaluate(() => { window.__wristRom.setSide('right'); window.__wristRom.setView('full'); });
  await page.waitForTimeout(2100);
  await page.click('#resetBtn');
  await page.waitForTimeout(1000);
  const cdp = await context.newCDPSession(page);
  const touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: pts.map((p, i) => ({ x: p.x, y: p.y, id: i + 1 })),
  });
  const r0 = await handPoint('right'), l0 = await handPoint('left');
  const targetR = { x: 460, y: 150 }, targetL = { x: 980, y: 150 };
  await touch('touchStart', [r0, l0]);
  await page.waitForTimeout(150);
  const bothDrags = await page.evaluate(() => Object.keys(window.__wristRom.state.drags).sort());
  const bothCallout = await page.evaluate(() => document.getElementById('callout').innerText);
  check('両手同時：右と左のドラッグが同時に登録される', bothDrags.join(',') === 'left,right', bothDrags.join(','));
  check('両手同時：ドラッグ中の吹き出しに数値がない', !/\d/.test(bothCallout), JSON.stringify(bothCallout));
  for (let i = 1; i <= 20; i++) {
    const k = i / 20;
    await touch('touchMove', [
      { x: r0.x + (targetR.x - r0.x) * k, y: r0.y + (targetR.y - r0.y) * k },
      { x: l0.x + (targetL.x - l0.x) * k, y: l0.y + (targetL.y - l0.y) * k },
    ]);
    await page.waitForTimeout(28);
  }
  const gR = await grabScreen('right'), gL = await grabScreen('left');
  const offR = Math.hypot(gR.x - targetR.x, gR.y - targetR.y);
  const offL = Math.hypot(gL.x - targetL.x, gL.y - targetL.y);
  const penBoth = await penetration();
  console.log('two-hand simultaneous', 'offR', offR.toFixed(2), 'offL', offL.toFixed(2), 'penetration', penBoth,
    'angles', JSON.stringify({ r: await angles('right'), l: await angles('left') }));
  check('両手同時：右手がマウス位置に届く', offR < 3, `${offR.toFixed(2)}px`);
  check('両手同時：左手がマウス位置に届く', offL < 3, `${offL.toFixed(2)}px`);
  check('両手同時：体を貫通しない', penBoth.right < 0.006 && penBoth.left < 0.006, JSON.stringify(penBoth));
  check('両手同時：肩が外れない', (await shoulderOffset()) < 0.0005);
  await shot('17-two-hand-simultaneous');
  await touch('touchEnd', []);
  await page.waitForTimeout(250);
  check('両手同時：指を離すとドラッグが終了する', await page.evaluate(() => Object.keys(window.__wristRom.state.drags).length === 0));

  /* ======================================================================
     リラックス（尻餅をついて足を広げた姿勢）
     ====================================================================== */
  await page.click('#resetBtn');
  await page.waitForTimeout(1000);
  await page.click('#relaxBtn');
  await page.waitForTimeout(2900);
  await shot('18-relax');

  const relaxInfo = async () => page.evaluate(() => {
    const { solver, state, rig } = window.__wristRom;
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
      active: solver.active, relaxW: r3(solver.relaxW), handW: r3(solver.arms.right.handW), pose: state.pose, rootY: r3(solver.root.y),
      hipsY: r3(hip.y), kneeLY: r3(kneeL.y), kneeRY: r3(kneeR.y),
      footLX: r3(footL.x), footRX: r3(footR.x), footLZ: r3(footL.z), footRZ: r3(footR.z),
      wRy: r3(wR.y), wLy: r3(wL.y), tipRy: r3(tipR.y), tipLy: r3(tipL.y),
      wR: [r3(wR.x), r3(wR.y), r3(wR.z)], wL: [r3(wL.x), r3(wL.y), r3(wL.z)],
      angles: Object.fromEntries(Object.entries(state.angles.right).map(([k, v]) => [k, Math.round(v * 10) / 10])),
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
  check('リラックス：肩が外れない', (await shoulderOffset()) < 0.0005);
  const penRelax = await penetration();
  check('リラックス：指先まで貫通しない', penRelax.right < 0.006 && penRelax.left < 0.006, JSON.stringify(penRelax));

  // リラックス姿勢から太腿を横切って引っ張っても肩が伸びず貫通しない
  const rAcross = await dragReach({ x: 820, y: 530 });
  const penAcross = await penetration();
  const shAcross = await shoulderOffset();
  console.log('relax drag across', `off=${rAcross.dist.toFixed(2)}px`, 'penetration', penAcross, 'shoulder', shAcross);
  check('リラックスから横へドラッグ：肩が外れない', shAcross < 0.0005, `${(shAcross * 1000).toFixed(2)}mm`);
  check('リラックスから横へドラッグ：指先まで貫通しない', penAcross.right < 0.006 && penAcross.left < 0.006, JSON.stringify(penAcross));

  // リラックス姿勢から手を上へドラッグしても届く
  const rRelax = await dragReach({ x: 700, y: 180 });
  console.log('relax drag up', `off=(${rRelax.offX.toFixed(2)}, ${rRelax.offY.toFixed(2)})px`, JSON.stringify(rRelax.metrics), JSON.stringify(rRelax.angles));
  check('リラックスから手を上へドラッグ：掴んだ点がマウスに届く', rRelax.dist < 2.5, `off=(${rRelax.offX.toFixed(2)}, ${rRelax.offY.toFixed(2)})px`);
  check('リラックスから手を上へドラッグ：体を起こして補う', rRelax.root[1] > -0.72 && rRelax.angles.ext <= 90.01 && rRelax.angles.radial <= 45.01, `rootY=${rRelax.root[1]} angles=${JSON.stringify(rRelax.angles)}`);
  await shot('19-relax-drag');

  // 「ニュートラル」で立ちに戻る
  await page.click('#resetBtn');
  await page.waitForTimeout(1600);
  const backStand = await page.evaluate(() => {
    const { solver, state, rig } = window.__wristRom;
    const W = rig[state.side].hand.getWorldPosition(rig[state.side].rest.W.clone());
    return { active: solver.active, relaxW: solver.relaxW, pose: state.pose, rootY: solver.root.y, dist: W.distanceTo(rig[state.side].rest.W), angles: { ...state.angles[state.side] } };
  });
  console.log('back to stand', JSON.stringify(backStand));
  check('「ニュートラル」で立ちに戻る', !backStand.active && backStand.pose === 'stand' && backStand.rootY === 0 && backStand.dist < 0.002, `dist=${(backStand.dist * 1000).toFixed(2)}mm`);
  check('「ニュートラル」で角度も 0 に戻る', Object.values(backStand.angles).every((v) => v < 0.05), JSON.stringify(backStand.angles));
  await shot('20-stand-again');

  /* ======================================================================
     試着クローゼット（実ブランド画像由来の 3D 在庫）
     ====================================================================== */
  await page.click('#wardrobeToggle');
  await page.waitForTimeout(400);
  const ward = await page.evaluate(() => {
    const w = window.__wristRom.wardrobe;
    return w ? {
      brands: Object.keys(w.catalog.brands).length,
      items: w.catalog.items.length,
      worn: w.worn.slice(),
      groups: w.group.children.length,
      verts: w.group.children.reduce((s, g) => s + g.children.reduce((a, c) => a + c.geometry.attributes.position.count, 0), 0),
      allColored: w.catalog.items.every((it) => /^#[0-9a-f]{6}$/i.test(it.color)),
      allImages: w.catalog.items.every((it) => it.image && it.image.includes('assets/catalog/')),
    } : null;
  });
  console.log('wardrobe', JSON.stringify(ward));
  check('試着：12ブランド・40アイテムの画像在庫が読み込まれる', ward && ward.brands >= 12 && ward.items >= 40 && ward.allColored && ward.allImages, JSON.stringify(ward));
  check('試着：初期コーデがスキニングメッシュとして生成される', ward && ward.groups >= 2 && ward.verts > 5000, `groups=${ward?.groups} verts=${ward?.verts}`);
  check('試着：開いたときだけクローゼットが見える', await page.locator('#wardrobePanel').isVisible() && await page.locator('.cat-card').count() >= 40);

  // カードを押して着せ替え（ブラ → Tシャツ → ワンピース）
  await page.click('.cat-card[data-id="colorfulstandard-36"]');
  await page.waitForTimeout(300);
  const afterTee = await page.evaluate(() => ({
    worn: window.__wristRom.wardrobe.worn.slice(),
    groups: window.__wristRom.wardrobe.group.children.length,
  }));
  check('試着：カード選択でアイテムが着替わる', afterTee.worn.includes('colorfulstandard-36') && afterTee.groups >= 2, JSON.stringify(afterTee));
  await shot('21-tryon-tee');

  await page.click('.cat-chip[data-cat="dress"]');
  await page.waitForTimeout(200);
  await page.click('.cat-card[data-id="everlane-25"]');
  await page.waitForTimeout(300);
  const afterDress = await page.evaluate(() => ({
    worn: window.__wristRom.wardrobe.worn.slice(),
    skirt: window.__wristRom.wardrobe.group.children.some((g) => g.children.some((c) => /Skirt/.test(c.name))),
  }));
  check('試着：ワンピースのスカートが生成される', afterDress.worn.includes('everlane-25') && afterDress.skirt, JSON.stringify(afterDress));
  await shot('22-tryon-dress');

  await page.click('#wardrobeClose');
  await page.waitForTimeout(200);
  check('試着：閉じるとクローゼットの操作が消える', !(await page.locator('#wardrobePanel').isVisible()) && await page.locator('.cat-chip:visible').count() === 0);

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
