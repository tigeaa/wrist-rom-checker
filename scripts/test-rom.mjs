// ROM 計算ロジックの単体テスト:  node scripts/test-rom.mjs
import assert from 'node:assert/strict';
import {
  BASES, AXES, AXIS_ORDER, GROUPS, zeroAngles, signedOf, setSigned,
  summarize, makeEntry, toCSV, evaluateAxis,
} from '../public/src/rom.js';

const refs = BASES.joa.refs;

// 1. 中立
{
  const a = zeroAngles();
  const s = summarize(a, refs);
  assert.equal(s.overallLabel, '未計測');
  for (const k of AXIS_ORDER) assert.equal(s.axes[k].tone, 'neutral');
}

// 2. 符号付きチャネルとクランプ
{
  const a = zeroAngles();
  let r = setSigned(a, 'flexExt', 120);
  assert.equal(r.clamped, true);
  assert.equal(a.flex, 110);
  assert.equal(a.ext, 0);
  r = setSigned(a, 'flexExt', -100);
  assert.equal(r.clamped, true);
  assert.equal(a.flex, 0);
  assert.equal(a.ext, 90);
  r = setSigned(a, 'dev', 20);
  assert.equal(a.radial, 20);
  assert.equal(signedOf(a, 'dev'), 20);
  setSigned(a, 'dev', -5);
  assert.equal(a.radial, 0);
  assert.equal(a.ulnar, 5);
  assert.equal(signedOf(a, 'dev'), -5);
}

// 3. 判定しきい値
{
  assert.equal(evaluateAxis('flex', 0, refs).status, 'neutral');
  assert.equal(evaluateAxis('flex', 72, refs).status, 'mild');       // 80%
  assert.equal(evaluateAxis('flex', 71.9, refs).status, 'moderate'); // <80%
  assert.equal(evaluateAxis('flex', 45, refs).status, 'moderate');   // 50%
  assert.equal(evaluateAxis('flex', 44.9, refs).status, 'severe');
  assert.equal(evaluateAxis('flex', 90, refs).status, 'normal');
  assert.equal(evaluateAxis('flex', 90, refs).tone, 'normal');
  assert.equal(evaluateAxis('flex', 110, refs).tone, 'limit');
  assert.equal(evaluateAxis('flex', 110, refs).atLimit, true);
}

// 4. 総合判定：計測した手首軸のうち最悪のもの
{
  const a = zeroAngles();
  a.flex = 95; a.ulnar = 20; // normal + mild(20/30=0.67→moderate)
  const s = summarize(a, refs);
  assert.equal(s.axes.flex.status, 'normal');
  assert.equal(s.axes.ulnar.status, 'moderate');
  assert.equal(s.overall, 'moderate');
  assert.equal(s.tested.length, 2);
}

// 5. 回旋のみ計測した場合も総合判定される
{
  const a = zeroAngles();
  a.pronation = 90;
  const s = summarize(a, refs);
  assert.equal(s.overall, 'normal');
  assert.equal(s.arcs.rotation.value, 90);
  assert.equal(s.arcs.rotation.ref, 180);
}

// 6. AAOS 基準
{
  const s = summarize({ ...zeroAngles(), flex: 85 }, BASES.aaos.refs);
  assert.equal(s.axes.flex.status, 'normal');
  const s2 = summarize({ ...zeroAngles(), flex: 85 }, BASES.joa.refs);
  assert.equal(s2.axes.flex.status, 'mild');
}

// 7. 記録・CSV
{
  const a = { ...zeroAngles(), flex: 90, ulnar: 30.04 };
  const e = makeEntry(a, refs, { side: 'left', basis: 'joa', id: 't1', now: new Date('2026-01-02T03:04:05') });
  assert.equal(e.overall, 'normal');
  assert.equal(e.testedCount, 2);
  assert.equal(e.angles.ulnar, 30);
  const csv = toCSV([e]);
  const lines = csv.split('\r\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith('記録日時,側,基準,掌屈(°),背屈(°)'));
  assert.ok(lines[1].includes('左手,日本整形外科学会,90,0,0,30,0,0,90,160,30,55,0,180,参考値内,2/6'));
}

// 8. グループ定義の整合
{
  assert.equal(GROUPS.flatMap((g) => g.axes).length, AXIS_ORDER.length);
  for (const g of GROUPS) for (const k of g.axes) assert.equal(AXES[k].group, g.id);
}

console.log('rom.js: all tests passed');
