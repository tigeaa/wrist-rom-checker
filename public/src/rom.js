// rom.js — 手首関節の可動域（ROM）に関する純粋な計算ロジック
// DOM / three.js に依存しないので、Node での単体テストにもそのまま使える。

export const SIDES = {
  right: { id: 'right', label: '右手', short: '右', mixamo: 'Right' },
  left:  { id: 'left',  label: '左手', short: '左', mixamo: 'Left' },
};
export const SIDE_ORDER = ['right', 'left'];

// 参考可動域（正常可動域の目安）。個人差・年齢・性別により変動する。
export const BASES = {
  joa: {
    id: 'joa',
    label: '日本整形外科学会 参考値',
    short: '日本整形外科学会',
    refs: { flex: 90, ext: 70, radial: 25, ulnar: 30, pronation: 90, supination: 90 },
  },
  aaos: {
    id: 'aaos',
    label: 'AAOS 参考値',
    short: 'AAOS',
    refs: { flex: 80, ext: 70, radial: 20, ulnar: 30, pronation: 80, supination: 80 },
  },
};
export const BASIS_ORDER = ['joa', 'aaos'];

// 各軸の定義。channel は符号付きの内部チャネル、sign は正方向がどちらか。
// limit は 3D モデルを破綻させないための可動上限（参考値より広めに取っている）。
export const AXES = {
  flex:       { key: 'flex',       label: '掌屈', en: 'Palmar flexion',    channel: 'flexExt', sign: +1, limit: 110, group: 'flexext' },
  ext:        { key: 'ext',        label: '背屈', en: 'Dorsiflexion',      channel: 'flexExt', sign: -1, limit: 90,  group: 'flexext' },
  radial:     { key: 'radial',     label: '橈屈', en: 'Radial deviation',  channel: 'dev',     sign: +1, limit: 45,  group: 'deviation' },
  ulnar:      { key: 'ulnar',      label: '尺屈', en: 'Ulnar deviation',   channel: 'dev',     sign: -1, limit: 50,  group: 'deviation' },
  pronation:  { key: 'pronation',  label: '回内', en: 'Pronation',         channel: 'twist',   sign: +1, limit: 100, group: 'rotation' },
  supination: { key: 'supination', label: '回外', en: 'Supination',        channel: 'twist',   sign: -1, limit: 100, group: 'rotation' },
};
export const AXIS_ORDER = ['flex', 'ext', 'radial', 'ulnar', 'pronation', 'supination'];

export const GROUPS = [
  { id: 'flexext',   label: '屈曲・伸展',  en: 'Flexion / Extension',        axes: ['flex', 'ext'],          arcLabel: '屈伸アーチ', wrist: true },
  { id: 'deviation', label: '橈屈・尺屈',  en: 'Radial / Ulnar deviation',   axes: ['radial', 'ulnar'],      arcLabel: '橈尺アーチ', wrist: true },
  { id: 'rotation',  label: '前腕回旋',    en: 'Forearm rotation',           axes: ['pronation', 'supination'], arcLabel: '回旋アーチ', wrist: false, note: '参考' },
];

// 符号付きチャネル ↔ 正負の軸キー
export const CHANNELS = {
  flexExt: { pos: 'flex', neg: 'ext' },
  dev:     { pos: 'radial', neg: 'ulnar' },
  twist:   { pos: 'pronation', neg: 'supination' },
};

export const STATUS = {
  neutral:  { label: '中立',       tone: 'neutral' },
  normal:   { label: '参考値内',   tone: 'normal' },
  mild:     { label: '軽度低下',   tone: 'mild' },
  moderate: { label: '中等度低下', tone: 'moderate' },
  severe:   { label: '高度低下',   tone: 'severe' },
  limit:    { label: '可動上限',   tone: 'limit' },
};
export const SEVERITY = { neutral: 0, normal: 0, mild: 1, moderate: 2, severe: 3 };

export function zeroAngles() {
  return { flex: 0, ext: 0, radial: 0, ulnar: 0, pronation: 0, supination: 0 };
}

export function signedOf(angles, channel) {
  const c = CHANNELS[channel];
  return (angles[c.pos] || 0) - (angles[c.neg] || 0);
}

// 符号付きチャネルへ値を設定（可動上限でクランプ）。clamped は上限に張り付いたか。
export function setSigned(angles, channel, value) {
  const c = CHANNELS[channel];
  const posLim = AXES[c.pos].limit;
  const negLim = AXES[c.neg].limit;
  const v = Math.max(-negLim, Math.min(posLim, value));
  angles[c.pos] = Math.max(0, v);
  angles[c.neg] = Math.max(0, -v);
  return { clamped: Math.abs(v - value) > 1e-6, value: v };
}

export function classify(ratio, value) {
  if (value < 0.5) return 'neutral';
  if (ratio >= 1) return 'normal';
  if (ratio >= 0.8) return 'mild';
  if (ratio >= 0.5) return 'moderate';
  return 'severe';
}

// 1軸の評価。tone は表示色（上限到達時は 'limit'）。
export function evaluateAxis(axisKey, value, refs) {
  const axis = AXES[axisKey];
  const ref = refs[axisKey];
  const limit = axis.limit;
  const v = Math.max(0, value);
  const ratio = ref > 0 ? v / ref : 0;
  const atLimit = v >= limit - 0.05;
  const status = classify(ratio, v);
  return {
    key: axisKey,
    value: v,
    ref,
    limit,
    ratio,
    remaining: Math.max(0, ref - v),
    exceeded: Math.max(0, v - ref),
    atLimit,
    status,
    tone: atLimit ? 'limit' : STATUS[status].tone,
    label: STATUS[status].label,
  };
}

// 全軸＋アーチ＋総合判定
export function summarize(angles, refs) {
  const axes = {};
  for (const k of AXIS_ORDER) axes[k] = evaluateAxis(k, angles[k] || 0, refs);

  const arcs = {};
  for (const g of GROUPS) {
    const value = g.axes.reduce((s, k) => s + (angles[k] || 0), 0);
    const ref = g.axes.reduce((s, k) => s + refs[k], 0);
    const status = classify(value / ref, value);
    arcs[g.id] = {
      id: g.id,
      value,
      ref,
      ratio: value / ref,
      status,
      tone: STATUS[status].tone,
      label: STATUS[status].label,
    };
  }

  const tested = AXIS_ORDER.filter((k) => (angles[k] || 0) >= 1);
  const wristTested = tested.filter((k) => AXES[k].group !== 'rotation');
  const judged = wristTested.length ? wristTested : tested;
  let overall = 'neutral';
  if (judged.length) {
    overall = judged
      .map((k) => axes[k].status)
      .sort((a, b) => SEVERITY[a] - SEVERITY[b])
      .pop();
  }
  const overallLabel = judged.length ? STATUS[overall].label : '未計測';

  return { axes, arcs, tested, wristTested, overall, overallLabel };
}

export function round1(v) {
  return Math.round(v * 10) / 10;
}

// 記録エントリを生成
export function makeEntry(angles, refs, { side, basis, now = new Date(), id } = {}) {
  const sum = summarize(angles, refs);
  const rounded = {};
  for (const k of AXIS_ORDER) rounded[k] = round1(angles[k] || 0);
  return {
    id: id || `${now.getTime()}-${Math.random().toString(36).slice(2, 7)}`,
    at: now.toISOString(),
    side,
    basis,
    angles: rounded,
    arcs: {
      flexext:   { value: round1(sum.arcs.flexext.value),   ref: sum.arcs.flexext.ref },
      deviation: { value: round1(sum.arcs.deviation.value), ref: sum.arcs.deviation.ref },
      rotation:  { value: round1(sum.arcs.rotation.value),  ref: sum.arcs.rotation.ref },
    },
    testedCount: sum.tested.length,
    overall: sum.overall,
    overallLabel: sum.overallLabel,
  };
}

function csvCell(v) {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function pad2(n) { return String(n).padStart(2, '0'); }

export function formatTime(iso) {
  const d = new Date(iso);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatDateTime(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

// CSV（BOM は呼び出し側で付与）
export function toCSV(entries) {
  const head = [
    '記録日時', '側', '基準',
    '掌屈(°)', '背屈(°)', '橈屈(°)', '尺屈(°)', '回内(°)', '回外(°)',
    '屈伸アーチ(°)', '屈伸アーチ参考(°)', '橈尺アーチ(°)', '橈尺アーチ参考(°)',
    '回旋アーチ(°)', '回旋アーチ参考(°)', '総合判定', '計測軸数',
  ];
  const rows = entries.map((e) => [
    formatDateTime(e.at),
    SIDES[e.side]?.label ?? e.side,
    BASES[e.basis]?.short ?? e.basis,
    ...AXIS_ORDER.map((k) => Math.round(e.angles?.[k] ?? 0)),
    Math.round(e.arcs?.flexext?.value ?? 0), e.arcs?.flexext?.ref ?? '',
    Math.round(e.arcs?.deviation?.value ?? 0), e.arcs?.deviation?.ref ?? '',
    Math.round(e.arcs?.rotation?.value ?? 0), e.arcs?.rotation?.ref ?? '',
    e.overallLabel ?? '',
    `${e.testedCount ?? 0}/6`,
  ]);
  return [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');
}
