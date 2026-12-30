// 実ブランドの商品 JSON / 商品画像から試着在庫カタログを生成する
// 実行: node scripts/build-catalog.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = '/tmp/catalog';
const OUT_DIR = path.join(ROOT, 'public', 'assets', 'catalog');
const OUT_JSON = path.join(ROOT, 'public', 'src', 'catalog.json');
fs.mkdirSync(CACHE, { recursive: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

const BRANDS = {
  wacoal:    { name: 'Wacoal',            ja: 'ワコール',   site: 'https://www.wacoal-america.com', url: 'https://www.wacoal-america.com' },
  aimer:     { name: 'Aimer',             ja: 'エメフィール', site: 'https://www.aimer.com',         url: 'https://www.aimer.com' },
  skims:     { name: 'SKIMS',             ja: 'SKIMS',     site: 'https://www.skims.com',          url: 'https://www.skims.com' },
  muji:      { name: 'MUJI',              ja: '無印良品',   site: 'https://www.muji.us',            url: 'https://www.muji.us' },
  thirdlove: { name: 'ThirdLove',         ja: 'サードラブ', site: 'https://www.thirdlove.com',      url: 'https://www.thirdlove.com' },
  trueandco: { name: 'True&Co',           ja: 'トゥルーアンドコー', site: 'https://www.trueandco.com', url: 'https://www.trueandco.com' },
  everlane:  { name: 'Everlane',          ja: 'エヴァーレーン', site: 'https://www.everlane.com',    url: 'https://www.everlane.com' },
  negative:  { name: 'Negative Underwear',ja: 'ネガティブ', site: 'https://www.negativeunderwear.com', url: 'https://www.negativeunderwear.com' },
  harperwilde:{ name: 'Harper Wilde',     ja: 'ハーパーワイルド', site: 'https://www.harperwilde.com', url: 'https://www.harperwilde.com' },
  boody:     { name: 'Boody',             ja: 'ブーディ',   site: 'https://www.boody.com',          url: 'https://www.boody.com' },
  colorfulstandard: { name: 'Colorful Standard', ja: 'カラフルスタンダード', site: 'https://www.colorfulstandard.com', url: 'https://www.colorfulstandard.com' },
  organicbasics:{ name: 'Organic Basics', ja: 'オーガニックベーシックス', site: 'https://www.organicbasics.com', url: 'https://www.organicbasics.com' },
};

// garment: bra / brief / cami / tee / pants / dress
// params: hem(下端Y), top(上端Y), loose(オフセット), sleeve(袖長さ 0..1), cup(カップ盛り), flare(裾広がり)
const SELECTION = [
  // Wacoal
  ['wacoal', 'bra',   'Etched in Style Bralette: Night', { cup: 0.016, loose: 0.006 }],
  ['wacoal', 'bra',   'Heartstrings Underwire Bra',      { cup: 0.024, loose: 0.006 }],
  ['wacoal', 'brief', 'Feeling Flexible Brief',          { hem: 0.735, top: 0.875, loose: 0.005 }],
  ['wacoal', 'tee',   'Soft Set Short Sleeve T-Shirt: Black', { hem: 0.90, top: 1.28, sleeve: 0.34, loose: 0.016 }],
  ['wacoal', 'pants', 'Winslow Full Length Pant',        { hem: 0.09, top: 0.885, loose: 0.018 }],
  // Aimer (Japan)
  ['aimer', 'bra',    'AIMER CHUANG Wirefree Tank-Style Bra', { cup: 0.018, loose: 0.006, cami: true }],
  ['aimer', 'bra',    'AIMER CHUANG Deep-V Underwire Bra', { cup: 0.026, loose: 0.006 }],
  ['aimer', 'brief',  'Aimer Lace Low-rise Briefs',       { hem: 0.745, top: 0.855, loose: 0.005 }],
  ['aimer', 'cami',   'AIMER V-Neck Silk Camisole',       { hem: 0.90, top: 1.27, loose: 0.010, cup: 0.006 }],
  ['aimer', 'pants',  'AIMER CHUANG Straight Leg Lounge Pants', { hem: 0.09, top: 0.885, loose: 0.020 }],
  // SKIMS
  ['skims', 'cami',   'COTTON JERSEY CAMI | SOOT',        { hem: 0.91, top: 1.26, loose: 0.009, cup: 0.008 }],
  ['skims', 'cami',   'SKIMS BODY LIGHTLY LINED CAMI | SIENNA', { hem: 0.90, top: 1.26, loose: 0.008, cup: 0.020 }],
  ['skims', 'brief',  'SKIMS BODY HIGH-WAISTED PERIOD BRIEF', { hem: 0.735, top: 0.94, loose: 0.008 }],
  ['skims', 'tee',    'COTTON JERSEY T-SHIRT | BASALT',   { hem: 0.90, top: 1.28, sleeve: 0.36, loose: 0.016 }],
  ['skims', 'pants',  'COTTON JERSEY STRAIGHT LEG PANT',  { hem: 0.09, top: 0.90, loose: 0.016 }],
  // MUJI (Japan)
  ['muji',  'cami',   'Rib Tank Top',                     { hem: 0.92, top: 1.27, loose: 0.008 }],
  ['muji',  'pants',  'Quick Dry Wide Pants',             { hem: 0.09, top: 0.89, loose: 0.024 }],
  // ThirdLove
  ['thirdlove', 'bra',   '24/7® Classic Smoothing Scoop Wireless Bra', { cup: 0.022, loose: 0.006 }],
  ['thirdlove', 'brief', 'Zero Edge® Invisible Thong',    { hem: 0.755, top: 0.86, loose: 0.004, thong: true }],
  ['thirdlove', 'tee',   'TempSync™ Lounge Cooling Sleep Tee', { hem: 0.88, top: 1.28, sleeve: 0.36, loose: 0.018 }],
  // True&Co
  ['trueandco', 'bra',   'Soft Form Seamless V-Neck Bralette', { cup: 0.016, loose: 0.006 }],
  ['trueandco', 'brief', 'Soft Form Seamless Thong',       { hem: 0.755, top: 0.86, loose: 0.004, thong: true }],
  // Everlane
  ['everlane', 'tee',   'The Box-Cut Tee in Essential Cotton | Sagebrush | No Pocket', { hem: 0.90, top: 1.28, sleeve: 0.34, loose: 0.017 }],
  ['everlane', 'pants', 'The Organic Wide-Leg Pant',      { hem: 0.09, top: 0.89, loose: 0.024 }],
  ['everlane', 'dress', 'The Dream Square-Neck Dress',    { hem: 0.48, top: 1.25, loose: 0.014, flare: 0.10 }],
  // Negative Underwear
  ['negative', 'bra',   'Sieve Stealth Non-Wire Bra in Buff', { cup: 0.014, loose: 0.006 }],
  ['negative', 'dress', 'Royale Stretch Silk Mini Slip in Cream', { hem: 0.50, top: 1.25, loose: 0.010, flare: 0.03 }],
  ['negative', 'brief', 'Whipped Boy Short in Static',    { hem: 0.715, top: 0.89, loose: 0.009 }],
  // Harper Wilde
  ['harperwilde', 'bra',   'Base Unlined Bra - Mirage',   { cup: 0.018, loose: 0.006 }],
  ['harperwilde', 'brief', 'ComfortMesh™ Highwaist Brief - Pearl', { hem: 0.735, top: 0.94, loose: 0.006 }],
  ['harperwilde', 'tee',   'Cloud Cotton T-Shirt - Cherry', { hem: 0.90, top: 1.28, sleeve: 0.36, loose: 0.016 }],
  // Boody
  ['boody', 'bra',   'Wireless T-Shirt Bralette - Espresso', { cup: 0.018, loose: 0.006 }],
  ['boody', 'brief', 'Midi Briefs - Maple',                { hem: 0.735, top: 0.87, loose: 0.005 }],
  ['boody', 'dress', 'Goodnight Slip Sleep Dress - Lilac', { hem: 0.50, top: 1.25, loose: 0.012, flare: 0.06 }],
  ['boody', 'pants', 'High Waist Flare Pants - Regular  - Black', { hem: 0.09, top: 0.90, loose: 0.020, flare: 0.04 }],
  // Colorful Standard
  ['colorfulstandard', 'tee',   'Classic Organic Tee - Teal Blue', { hem: 0.90, top: 1.28, sleeve: 0.34, loose: 0.018 }],
  ['colorfulstandard', 'pants', 'Organic Straight Leg Pants - Deep Black', { hem: 0.09, top: 0.89, loose: 0.020 }],
  // Organic Basics
  ['organicbasics', 'bra',   'Flex Bralette',      { cup: 0.016, loose: 0.006 }],
  ['organicbasics', 'brief', 'Flex Cheeky Briefs', { hem: 0.74, top: 0.875, loose: 0.005 }],
  ['organicbasics', 'pants', 'Active Leggings',    { hem: 0.08, top: 0.885, loose: 0.007 }],
];

async function getCatalog(brand) {
  const file = path.join(CACHE, `${brand}.json`);
  if (!fs.existsSync(file)) {
    const r = await fetch(`${BRANDS[brand].url}/products.json?limit=250`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!r.ok) throw new Error(`catalog fetch failed: ${brand} ${r.status}`);
    fs.writeFileSync(file, await r.text());
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const items = [];
const colorsOnly = process.argv.includes('--colors-only');
if (colorsOnly && fs.existsSync(OUT_JSON)) {
  items.push(...JSON.parse(fs.readFileSync(OUT_JSON, 'utf8')).items);
} else for (let i = 0; i < SELECTION.length; i++) {
  const [brand, garment, titlePrefix, params] = SELECTION[i];
  const data = await getCatalog(brand);
  const p = data.products.find((x) => x.title === titlePrefix) ||
            data.products.find((x) => x.title.startsWith(titlePrefix));
  if (!p) { console.error('MISSING:', brand, titlePrefix); continue; }
  const imgs = (p.images || []).map((x) => x.src).filter(Boolean);
  // 商品単体（flat / product）画像を優先。なければ先頭画像。
  const src = imgs.find((u) => /flat|product|_org|main/i.test(u)) || imgs[0];
  if (!src) { console.error('NO IMAGE:', brand, titlePrefix); continue; }
  const id = `${brand}-${String(i + 1).padStart(2, '0')}`;
  const imgFile = `${id}.jpg`;
  const imgUrl = src.includes('?') ? `${src}&width=400` : `${src}?width=400`;
  const r = await fetch(imgUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!r.ok) { console.error('IMG FAIL:', id, r.status); continue; }
  const buf = Buffer.from(await r.arrayBuffer());
  fs.writeFileSync(path.join(OUT_DIR, imgFile), buf);
  const handle = p.handle || '';
  items.push({
    id, brand, brandJa: BRANDS[brand].ja, brandUrl: BRANDS[brand].url,
    title: p.title, garment, price: Number(p.variants?.[0]?.price || 0), currency: 'USD',
    url: `${BRANDS[brand].url}/products/${handle}`,
    image: `./assets/catalog/${imgFile}`,
    params,
    color: '#8fa9a4', // 後で画像から抽出
  });
  console.log('OK', id, brand, p.title, buf.length);
}

// 画像から代表色を抽出（中央領域の彩度加重平均＝画像駆動の在庫生成）
const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage();
for (const it of items) {
  const b64 = fs.readFileSync(path.join(OUT_DIR, path.basename(it.image))).toString('base64');
  const hex = await page.evaluate(async (dataUrl) => {
    const img = new Image();
    img.src = dataUrl;
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; });
    const c = document.createElement('canvas');
    const w = 64, h = 64;
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, img.width * 0.15, img.height * 0.15, img.width * 0.7, img.height * 0.7, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;
    let r = 0, g = 0, b = 0, sw = 0;
    for (let i = 0; i < d.length; i += 4) {
      const R = d[i], G = d[i + 1], B = d[i + 2];
      const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
      const sat = (mx - mn) / 255;
      const lum = (R + G + B) / 765;
      // 白背景（商品写真の背面）をほぼ完全に除外し、衣服領域だけから代表色を取る
      if (mn > 222) continue;
      const weight = (0.3 + sat * 3.0) * (lum > 0.04 ? 1 : 0.2);
      r += R * weight; g += G * weight; b += B * weight; sw += weight;
    }
    if (sw < 1) return '#8fa9a4';
    r /= sw; g /= sw; b /= sw;
    const clamp = (v) => Math.max(20, Math.min(225, Math.round(v)));
    return '#' + [clamp(r), clamp(g), clamp(b)].map((v) => v.toString(16).padStart(2, '0')).join('');
  }, `data:image/jpeg;base64,${b64}`);
  it.imageColor = hex;
  it.color = hex;
}
await browser.close();

// 商品名の色表示で画像抽出色を補正（モデル肌・影の混入を防ぐ）
const COLOR_HINTS = [
  [/Night|Black|ONYX|SOOT|Soot|BASALT|Espresso|Static/i, '#2b2a2c'],
  [/Pink Flambé/i, '#d96b8e'], [/Amparo Blue/i, '#4b66ba'], [/Teal Blue/i, '#2f8f9d'],
  [/Cherry/i, '#a53540'], [/Lilac/i, '#b7a6d8'], [/SIENNA/i, '#b56a4c'],
  [/Buff/i, '#d5bfa8'], [/Cream/i, '#e2d8c6'], [/Pearl/i, '#e1dcd6'],
  [/Pale Oak Heather/i, '#c7c1b9'], [/Mirage/i, '#b58c82'], [/Deep Taupe/i, '#8d7463'],
  [/Pink Sorbet|Ballet/i, '#d9a8b3'], [/Maple/i, '#bd7e58'], [/Cabernet/i, '#6b2b38'],
  [/Olive/i, '#747a55'], [/Lemon/i, '#e0d06a'], [/Mint/i, '#8dc5b0'],
  [/Rib Tank Top/i, '#eeece7'], [/Quick Dry Wide Pants/i, '#222e40'],
  [/Flex Cheeky Briefs|Flex Bralette/i, '#c9c9c7'], [/Active Leggings/i, '#3b3a3e'],
  [/Aimer Lace Low-rise Briefs/i, '#cbc6bf'], [/Sagebrush/i, '#a8b39d'],
];
for (const it of items) {
  for (const [re, hex] of COLOR_HINTS) {
    if (re.test(it.title)) { it.color = hex; break; }
  }
}

fs.writeFileSync(OUT_JSON, JSON.stringify({ generatedAt: new Date().toISOString(), brands: BRANDS, items }, null, 2));
console.log(`\nCatalog written: ${items.length} items, ${Object.keys(BRANDS).length} brands -> ${OUT_JSON}`);
