'use strict';
{
// ---- 設定 ----
const JMA = 'https://www.jma.go.jp/bosai/amedas/';
const REFRESH = 10 * 60e3;               // 再取得の間隔
const STEPS = {                          // 等高線の値(cm)
  snowDepthCm: [1, 5, 10, 20, 30, 50, 100, 150, 200, 300],
  snow24hCm: [1, 3, 5, 10, 15, 20, 30, 50, 70, 100],
};
const RAMP = ['#1a436b', '#20578a', '#2b6ca9', '#3d83c2', '#5a9bd5', '#7bb3e3', '#9ccaee', '#bedef6', '#dfeffb', '#ffffff'];
const SPOTS = [                          // 目印をつける駅
  ['越後湯沢', 36.9358, 138.8092], ['高山', 36.1406, 137.2513], ['北濃', 35.9299, 136.8298], ['金沢', 36.5781, 136.6482],
  ['関ヶ原', 35.3637, 136.4705], ['米原', 35.3147, 136.29], ['長浜', 35.3788, 136.2649], ['城崎温泉', 35.6238, 134.8134],
].map(([name, lat, lon]) => ({ id: 'spot-' + name, spot: true, name: name + '駅', lat, lon }));
const PIN = '#ffc24b';
const LAND = '#1d2f40', INK = '#f2f7fb', DARK = '#0a1622';
const RANGE_KM = 24;                     // 1地点の値が周囲に効く距離の目安
const FONT = 'system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif';

const $ = id => document.getElementById(id);
const cv = $('c'), g = cv.getContext('2d');
let W = 0, H = 0, dpr = 1;
let view = null;                         // {x, y, k}: 画面 = 世界座標 * k + (x, y)
let geo = null, data = null, metric = 'snowDepthCm', sel = null, me = null;
let iso = null, showIso = true, showPts = true, showSpots = true, queued = false;

// ---- 投影: メルカトル(1度を1とする) ----
const R = Math.PI / 180;
const px = lon => lon - 137;
const py = lat => -Math.log(Math.tan(Math.PI / 4 + lat * R / 2)) / R + 42;
const unLat = y => (2 * Math.atan(Math.exp((42 - y) * R)) - Math.PI / 2) / R;

const level = v => { const s = STEPS[metric]; let i = -1; while (i + 1 < s.length && v >= s[i + 1]) i++; return i; };
const color = v => { const i = level(v); return i < 0 ? '#33495d' : RAMP[i]; };
const val = s => s[metric] ?? null;
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 保存できなくても動く */ } },
};

// ---- 地形 ----
function buildGeo(t) {
  const [sx, sy] = t.transform.scale, [tx, ty] = t.transform.translate;
  const arcs = t.arcs.map(a => { let x = 0, y = 0; return a.map(d => [px((x += d[0]) * sx + tx), py((y += d[1]) * sy + ty)]); });
  const land = new Path2D(), coast = new Path2D(), border = new Path2D();
  const uses = new Uint8Array(arcs.length);
  for (const f of t.objects.pref.geometries)
    for (const poly of f.type === 'Polygon' ? [f.arcs] : f.arcs)
      for (const ring of poly) {
        let first = true;
        for (const i of ring) {
          const n = i < 0 ? ~i : i; uses[n]++;
          const pts = i < 0 ? arcs[n].slice().reverse() : arcs[n];
          for (const [x, y] of pts) { first ? land.moveTo(x, y) : land.lineTo(x, y); first = false; }
        }
        land.closePath();
      }
  arcs.forEach((a, i) => { const p = uses[i] > 1 ? border : coast; a.forEach(([x, y], j) => j ? p.lineTo(x, y) : p.moveTo(x, y)); });
  return { land, coast, border };
}

// ---- 補間: 平均0の単純クリギング(平方根の値で計算し、観測点から離れると0に近づく) ----
const kern = d => (1 + d / RANGE_KM) * Math.exp(-d / RANGE_KM);
function solve(A, b, n) {                // コレスキー分解
  for (let j = 0; j < n; j++) {
    for (let i = j; i < n; i++) {
      let s = A[i * n + j];
      for (let k = 0; k < j; k++) s -= A[i * n + k] * A[j * n + k];
      A[i * n + j] = i === j ? Math.sqrt(s) : s / A[j * n + j];
    }
    for (let k = 0; k < j; k++) b[j] -= A[j * n + k] * b[k];
    b[j] /= A[j * n + j];
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let k = i + 1; k < n; k++) b[i] -= A[k * n + i] * b[k];
    b[i] /= A[i * n + i];
  }
  return b;
}
const CELL = 0.06, GX = px(129.3), GY = py(45.8), NX = 282, NY = 300;
let mask = null;
function landMask() {                    // 陸地とその周り1〜2マスだけ計算する
  const o = document.createElement('canvas'); o.width = NX; o.height = NY;
  const c = o.getContext('2d', { willReadFrequently: true });
  c.setTransform(1 / CELL, 0, 0, 1 / CELL, -GX / CELL, -GY / CELL);
  c.fill(geo.land); c.lineWidth = CELL * 4; c.stroke(geo.land);
  const d = c.getImageData(0, 0, NX, NY).data, m = new Uint8Array(NX * NY);
  for (let i = 0; i < m.length; i++) m[i] = d[i * 4 + 3] > 0 ? 1 : 0;
  return m;
}
function buildIso(stations) {
  const s = stations.filter(o => val(o) !== null), n = s.length;
  if (!n) return null;
  const X = s.map(o => px(o.lon)), Y = s.map(o => py(o.lat));
  const km = lat => 111.2 * Math.cos(lat * R);  // メルカトルの1単位が何kmか
  const A = new Float64Array(n * n), b = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    b[i] = Math.sqrt(val(s[i]));
    for (let j = 0; j <= i; j++) A[i * n + j] = kern(Math.hypot(X[i] - X[j], Y[i] - Y[j]) * km((s[i].lat + s[j].lat) / 2)) + (i === j ? 0.03 : 0);
  }
  solve(A, b, n);
  mask ??= landMask();
  const F = new Float32Array(NX * NY), reach = RANGE_KM * 8;
  for (let r = 1; r < NY - 1; r++) {
    const y = GY + (r + .5) * CELL, k = km(unLat(y)), near = [];
    for (let i = 0; i < n; i++) if (Math.abs(Y[i] - y) * k < reach) near.push(i);
    for (let c = 1; c < NX - 1; c++) {
      if (!mask[r * NX + c]) continue;
      const x = GX + (c + .5) * CELL; let v = 0;
      for (const i of near) { const d = Math.hypot(X[i] - x, Y[i] - y) * k; if (d < reach) v += b[i] * kern(d); }
      F[r * NX + c] = Math.max(0, v);
    }
  }
  return STEPS[metric].map((cm, i) => trace(F, Math.sqrt(cm), cm, i));
}

// ---- マーチングスクエア法。辺の番号で線分をつないで閉じた輪にする ----
// 左上1 右上2 右下4 左下8。[始点の辺, 終点の辺] 辺: 0上 1右 2下 3左
const CASES = [[], [[3, 0]], [[0, 1]], [[3, 1]], [[1, 2]], [[3, 0], [1, 2]], [[0, 2]], [[3, 2]],
  [[2, 3]], [[2, 0]], [[0, 1], [2, 3]], [[2, 1]], [[1, 3]], [[1, 0]], [[0, 3]], []];
function trace(F, t, cm, i) {
  const next = new Map(), edge = (r, c, e) => e === 0 ? (r * NX + c) * 2 : e === 2 ? ((r + 1) * NX + c) * 2 : e === 3 ? (r * NX + c) * 2 + 1 : (r * NX + c + 1) * 2 + 1;
  for (let r = 0; r < NY - 1; r++) for (let c = 0; c < NX - 1; c++) {
    const o = r * NX + c;
    const k = (F[o] >= t) | (F[o + 1] >= t) << 1 | (F[o + NX + 1] >= t) << 2 | (F[o + NX] >= t) << 3;
    for (const [a, b] of CASES[k]) next.set(edge(r, c, a), edge(r, c, b));
  }
  const at = e => {
    const o = e >> 1, c = o % NX, r = (o - c) / NX, d = e & 1 ? NX : 1, f = (t - F[o]) / (F[o + d] - F[o]);
    return [GX + (c + .5 + (d === 1 ? f : 0)) * CELL, GY + (r + .5 + (d === 1 ? 0 : f)) * CELL];
  };
  const path = new Path2D(), marks = [];
  while (next.size) {
    const start = next.keys().next().value, p = [];
    for (let e = start; next.has(e);) { p.push(at(e)); const q = next.get(e); next.delete(e); e = q; }
    const m = p.length, mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    path.moveTo(...mid(p[m - 1], p[0]));
    for (let j = 0; j < m; j++) path.quadraticCurveTo(...p[j], ...mid(p[j], p[(j + 1) % m]));
    path.closePath();
    if (m > 14) for (let j = 0; j < m; j += 9) marks.push(p[j]);
  }
  return { path, marks, cm, i };
}

// ---- 描画 ----
function draw() {
  queued = false;
  if (!view || !geo) return;
  const { x, y, k } = view, world = () => g.setTransform(k * dpr, 0, 0, k * dpr, x * dpr, y * dpr);
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = DARK; g.fillRect(0, 0, W, H);
  world();
  g.fillStyle = LAND; g.fill(geo.land);
  if (iso && showIso) {
    g.save(); g.clip(geo.land);
    for (const c of iso) { g.fillStyle = RAMP[c.i]; g.fill(c.path, 'evenodd'); }
    for (const c of iso) { g.lineWidth = (c.cm === 100 ? 1.8 : .9) / k; g.strokeStyle = c.i > 4 ? '#12304d' : '#cfe4f5'; g.stroke(c.path); }
    g.restore();
  }
  g.lineWidth = .8 / k; g.strokeStyle = '#8199ae88'; g.stroke(geo.border);
  g.strokeStyle = '#8199ae'; g.stroke(geo.coast);
  g.setTransform(dpr, 0, 0, dpr, 0, 0);

  const boxes = [], free = (a, b, w, h) => {
    if (a < 0 || b < 0 || a + w > W || b + h > H) return false;
    for (const q of boxes) if (a < q[0] + q[2] && a + w > q[0] && b < q[1] + q[3] && b + h > q[1]) return false;
    boxes.push([a, b, w, h]); return true;
  };
  g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
  const halo = (s, a, b, ink, back) => { g.lineWidth = 3.5; g.strokeStyle = back; g.strokeText(s, a, b); g.fillStyle = ink; g.fillText(s, a, b); };

  const pins = showSpots ? SPOTS.map(s => [s, px(s.lon) * k + x, py(s.lat) * k + y]) : [];
  for (const [, a, b] of pins) boxes.push([a - 7, b - 7, 14, 14]);
  g.font = `700 14px ${FONT}`;
  const pinText = [];                    // 駅名は右、左、上、下の順に空いている所へ置く
  for (const [s, a, b] of pins) {
    const w = s.name.length * 14 + 6;
    for (const [u, v] of [[a + 9, b - 9], [a - 9 - w, b - 9], [a - w / 2, b - 27], [a - w / 2, b + 9]])
      if (free(u, v, w, 18)) { pinText.push([s.name, u + w / 2, v + 9]); break; }
  }

  if (data && showPts) {
    const rad = Math.min(7, 2 + k / 40), named = k > 150, on = [];
    for (const s of data.stations) {      // 深い順に並んでいるので、浅い点から描く
      const a = px(s.lon) * k + x, b = py(s.lat) * k + y;
      if (a > -20 && b > -20 && a < W + 20 && b < H + 20) on.push([s, a, b]);
    }
    for (let i = on.length - 1; i >= 0; i--) {
      const [s, a, b] = on[i], v = val(s);
      g.beginPath(); g.arc(a, b, rad, 0, 7);
      g.fillStyle = v === null ? DARK : color(v); g.fill();
      g.lineWidth = 1.4; g.strokeStyle = v === null ? '#a9bccd' : DARK; g.stroke();
    }
    if (k > 16) for (const [s, a, b] of on) {
      const v = val(s); if (v === null && !named) continue;
      if (v === 0 && k < 60) continue;
      const t = v === null ? '欠測' : String(v);
      g.font = `700 14px ${FONT}`;
      const w = Math.max(t.length * 9, named ? s.name.length * 13 : 0) + 6, h = named ? 32 : 17;
      if (!free(a - w / 2, b - rad - h, w, h)) continue;
      halo(t, a, b - rad - 9, INK, DARK);
      if (named) { g.font = `13px ${FONT}`; halo(s.name, a, b - rad - 24, INK, DARK); }
    }
  }
  if (iso && showIso && k > 34) {         // 等高線の数値
    g.font = `600 13px ${FONT}`;
    for (const c of iso) {
      const placed = [];
      for (const [u, v] of c.marks) {
        const a = u * k + x, b = v * k + y;
        if (a < 0 || b < 0 || a > W || b > H || placed.some(q => Math.hypot(q[0] - a, q[1] - b) < 190)) continue;
        if (!g.isPointInPath(geo.land, u, v) || !free(a - 15, b - 9, 30, 18)) continue;
        placed.push([a, b]);
        const lit = c.i > 4; halo(String(c.cm), a, b, lit ? DARK : INK, lit ? RAMP[c.i] : '#17375a');
      }
    }
  }
  g.font = `700 14px ${FONT}`;
  for (const [, a, b] of pins) {
    g.beginPath(); g.moveTo(a, b - 8); g.lineTo(a + 8, b); g.lineTo(a, b + 8); g.lineTo(a - 8, b); g.closePath();
    g.fillStyle = PIN; g.fill(); g.lineWidth = 1.6; g.strokeStyle = DARK; g.stroke();
  }
  for (const [t, a, b] of pinText) halo(t, a, b, PIN, DARK);
  for (const [p, col] of [[sel && [sel.lon, sel.lat], '#ffc24b'], [me, '#ff6b5e']]) if (p) {
    g.beginPath(); g.arc(px(p[0]) * k + x, py(p[1]) * k + y, 11, 0, 7); g.lineWidth = 3; g.strokeStyle = col; g.stroke();
  }
}
const redraw = () => { if (!queued) { queued = true; requestAnimationFrame(draw); } };

// ---- 表示範囲 ----
function fit() {
  const x0 = px(130.6), x1 = px(146), y0 = py(45.8), y1 = py(33), k = Math.min(W / (x1 - x0), H / (y1 - y0));
  view = { k, x: W / 2 - k * (x0 + x1) / 2, y: H / 2 - k * (y0 + y1) / 2 };
}
function zoom(f, a = W / 2, b = H / 2) {
  const k = Math.max(12, Math.min(900, view.k * f)); f = k / view.k;
  view = { k, x: a - (a - view.x) * f, y: b - (b - view.y) * f }; redraw();
}
function go(lon, lat, k = Math.max(view.k, 170)) {   // 低い画面では、推移のカードに隠れないよう中央より下に置く
  resize();
  view = { k, x: W / 2 - px(lon) * k, y: Math.min(H - 70, Math.max(H / 2, 412)) - py(lat) * k }; redraw();
}
function resize() {
  const w = cv.clientWidth, h = cv.clientHeight; if (!w || !h || w === W && h === H) return;
  const c = view && [(W / 2 - view.x) / view.k, (H / 2 - view.y) / view.k];
  W = w; H = h; dpr = Math.min(devicePixelRatio || 1, 2.5); cv.width = W * dpr; cv.height = H * dpr;
  if (c) { view.x = W / 2 - c[0] * view.k; view.y = H / 2 - c[1] * view.k; } else fit();
  draw();
}
new ResizeObserver(resize).observe(cv);

// ---- 操作 ----
const touch = new Map(); let moved = 0;
const xy = e => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
cv.addEventListener('pointerdown', e => { cv.setPointerCapture(e.pointerId); if (!touch.size) moved = 0; touch.set(e.pointerId, xy(e)); });
cv.addEventListener('pointermove', e => {
  const p = xy(e), old = touch.get(e.pointerId);
  if (!old) { if (e.pointerType === 'mouse') { const s = pick(...p); cv.style.cursor = s ? 'pointer' : ''; if (!sel) card(s); } return; }
  if (touch.size === 1) { view.x += p[0] - old[0]; view.y += p[1] - old[1]; moved += Math.hypot(p[0] - old[0], p[1] - old[1]); redraw(); }
  else {
    const q = [...touch].find(([id]) => id !== e.pointerId)[1];
    view.x += (p[0] - old[0]) / 2; view.y += (p[1] - old[1]) / 2; moved = 99;
    zoom(Math.hypot(p[0] - q[0], p[1] - q[1]) / Math.max(1, Math.hypot(old[0] - q[0], old[1] - q[1])), (p[0] + q[0]) / 2, (p[1] + q[1]) / 2);
  }
  touch.set(e.pointerId, p);
});
cv.addEventListener('pointerup', e => { if (touch.delete(e.pointerId) && moved < 8) choose(pick(...xy(e))); });
cv.addEventListener('pointercancel', e => touch.delete(e.pointerId));
cv.addEventListener('wheel', e => { e.preventDefault(); zoom(Math.exp(-e.deltaY * (e.ctrlKey ? .01 : .002)), ...xy(e)); }, { passive: false });
cv.addEventListener('keydown', e => {
  const d = { ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60] }[e.key];
  if (d) { view.x += d[0]; view.y += d[1]; redraw(); e.preventDefault(); }
  else if (e.key === '+' || e.key === ';') zoom(1.5); else if (e.key === '-') zoom(1 / 1.5);
});
function pick(a, b) {
  let best = null, d = 24;
  for (const s of [...showSpots ? SPOTS : [], ...data && showPts ? data.stations : []]) { const h = Math.hypot(px(s.lon) * view.k + view.x - a, py(s.lat) * view.k + view.y - b); if (h < d) { d = h; best = s; } }
  return best;
}
const text = v => v === null ? '欠測' : v + ' cm';
function nearest(p) {                    // 値のある最寄りの観測点と距離(km)
  let near = null, km = 1e9;
  for (const s of data?.stations ?? []) {
    if (val(s) === null) continue;
    const h = 111.2 * Math.hypot((s.lon - p.lon) * Math.cos(p.lat * R), s.lat - p.lat);
    if (h < km) { km = h; near = s; }
  }
  return near && { near, km, note: `最寄りの観測点 ${near.name}(${Math.max(1, Math.round(km))}km)` };
}
function card(s) {
  const c = $('card'); c.hidden = !s; if (!s) return;
  const b = document.createElement('b'), n = document.createElement('span'), m = document.createElement('span');
  let at = s;                             // 推移を出す観測点。駅なら最寄りの観測点
  if (s.spot) {
    const q = nearest(s); at = q?.near; b.textContent = s.name; n.textContent = q ? q.note : '';
    m.textContent = q ? $(metric === 'snowDepthCm' ? 'mD' : 'mS').textContent + ' ' + text(val(q.near)) : '';
  } else {
    const o = metric === 'snowDepthCm' ? 'snow24hCm' : 'snowDepthCm';
    b.textContent = text(val(s)); n.textContent = `${s.name}(${s.pref})`;
    m.textContent = s[o] == null ? '' : (o === 'snow24hCm' ? '24時間降雪量 ' : '積雪の深さ ') + s[o] + ' cm';
  }
  c.replaceChildren(b, n, m);
  if (s === sel && at) {                  // マウスを重ねただけでは通信しない
    const box = document.createElement('div'); box.className = 'hist'; box.textContent = '過去10日間の推移を読み込み中';
    c.append(box); place(s);
    history10(at).then(p => { if (box.isConnected) chart(box, p); }, () => { box.textContent = '過去10日間の推移を取得できませんでした'; });
  } else c.classList.remove('low');
}
function place(s) {                       // 選んだ地点にカードが重なるなら下側に出す
  const y = py(s.lat) * view.k + view.y, h = $('card').offsetHeight;
  $('card').classList.toggle('low', y < h + 90 && H - y > h + 70);
}

// ---- 過去10日間の推移: 地点別ファイル(3時間分ずつ、1日8個)を読む ----
const blocks = new Map(), HOUR = 36e5, DAY = 24 * HOUR;
const jst = t => new Date(t + 9 * HOUR).toISOString();
function block(id, t, now) {
  const j = jst(t), u = `${JMA}data/point/${id}/${j.slice(0, 10).replace(/-/g, '')}_${j.slice(11, 13)}.json`;
  const key = t + 2 * HOUR < now ? u : u + now;   // まだ書き足されるファイルは、観測時刻が進んだら読み直す
  if (!blocks.has(key)) {
    const p = fetch(u, { signal: AbortSignal.timeout(12000) }).then(async r => {
      if (r.status === 404) return [];    // 気象庁側に無い時間帯は欠測として扱う
      if (!r.ok) throw new Error(r.status + ' ' + u);
      return Object.entries(await r.json()).filter(([k]) => k.slice(10, 12) === '00').map(([k, o]) => ({
        t: Date.parse(`${k.slice(0, 4)}-${k.slice(4, 6)}-${k.slice(6, 8)}T${k.slice(8, 10)}:00+09:00`),
        snow: good(o.snow), new6: good(o.snow6h), rain1: good(o.precipitation1h), temp: good(o.temp), sun: good(o.sun1h),
      }));
    });
    p.catch(() => blocks.delete(key)); blocks.set(key, p);
  }
  return blocks.get(key);
}
async function history10(s) {
  const now = Date.parse(data.observedAt), from = now - 10 * DAY, jobs = [];
  // 間引くと最大値を取りこぼすので、全時間を読む
  for (let t = Math.ceil((from + 9 * HOUR) / (3 * HOUR)) * 3 * HOUR - 9 * HOUR; t <= now; t += 3 * HOUR)
    jobs.push(block(s.id, t, now));
  const done = await Promise.allSettled(jobs), obs = done.flatMap(d => d.value ?? []).filter(o => o.t <= now);
  const pts = obs.filter(o => o.snow !== null && o.t < now).map(o => [o.t, o.snow]);
  if (!pts.length) throw new Error('推移がありません');
  if (s.snowDepthCm !== null) pts.push([now, s.snowDepthCm]);
  return { pts, from, now, days: weather(obs, from, now) };
}

// ---- 日ごとの天気の推定: 天気そのものを観測するのは一部の地点だけなので、全地点で降水量、気温、日照から決める ----
const SKY = { sun: '晴れ', cloud: 'くもり', rain: '雨', snow: '雪', mix: '雪と雨', wet: '雨か雪', dry: '降水なし' };
function weather(obs, from, now) {
  const days = [];
  for (let a = Math.floor((from + 9 * HOUR) / DAY) * DAY - 9 * HOUR; a < now; a += DAY) {
    const day = obs.filter(o => o.t > a && o.t <= a + DAY);   // 1時間値は、その時刻までの1時間の値
    let rain = 0, snow = 0, wet = 0, fresh = 0, sun = 0, sunN = 0, n = 0;
    for (const o of day) {
      const h = +jst(o.t).slice(11, 13), p = o.rain1;
      if (p !== null) { n++; if (o.temp === null) wet += p; else if (o.temp <= 2) snow += p; else rain += p; }   // 2℃は天気の観測値がある97地点と比べて決めた境
      if (h % 6 === 0) fresh += o.new6 ?? 0;                  // 6時間ごとの降雪の深さ
      if (h >= 8 && h <= 14 && o.sun !== null) { sun += o.sun; sunN++; }
    }
    const all = rain + snow + wet;
    let k = null;
    if (fresh >= 1 && rain >= 1 && rain >= all * .25) k = 'mix';
    else if (fresh >= 1) k = 'snow';
    else if (all >= .5) k = wet > all / 2 ? 'wet' : snow >= all * .75 ? 'snow' : snow > all * .25 ? 'mix' : 'rain';
    else if (sunN >= 3) k = sun / sunN >= .4 ? 'sun' : 'cloud';
    else if (n >= 4) k = 'dry';
    days.push({ a, k });
  }
  return days;
}
const DROP = 'M0-5C3-1 4 1 4 2.5A4 4 0 0 1-4 2.5C-4 1-3-1 0-5Z';
const FLAKE = 'M0-7V7M-6-3.5L6 3.5M-6 3.5L6-3.5M-2-6L0-4L2-6M-2 6L0 4L2 6';
const ICON = {                           // 18px四方、中心が原点。[形, クラス, 位置と大きさ]
  sun: [['M3.8 0A3.8 3.8 0 1 1-3.8 0A3.8 3.8 0 1 1 3.8 0ZM0-8V-6M0 6V8M-8 0H-6M6 0H8M-5.7-5.7L-4.3-4.3M4.3 4.3L5.7 5.7M-5.7 5.7L-4.3 4.3M4.3-4.3L5.7-5.7', 'w-sun']],
  cloud: [['M-5 5A3.5 3.5 0 0 1-5-2A5 5 0 0 1 4.5-2.5A3.8 3.8 0 0 1 4.5 5Z', 'w-cloud']],
  rain: [[DROP, 'w-rain', 'scale(1.15)']], snow: [[FLAKE, 'w-snow']],
  mix: [[FLAKE, 'w-snow', 'translate(-4 -2)scale(.72)'], [DROP, 'w-rain', 'translate(6 3)scale(.75)']],
  wet: [[FLAKE, 'w-snow', 'translate(-4 -2)scale(.72)'], [DROP, 'w-rain', 'translate(6 3)scale(.75)']],
  dry: [['M-4 0H4', 'w-cloud']],
};
const md = t => { const j = jst(t); return +j.slice(5, 7) + '/' + +j.slice(8, 10); };
function chart(box, { pts, from, now, days }) {
  const w = 288, h = 146, L = 30, T = 10, B = 104, Rt = w - 8, NS = 'http://www.w3.org/2000/svg';
  const top = pts.reduce((m, p) => p[1] >= m[1] ? p : m), last = pts[pts.length - 1];
  const step = [5, 10, 20, 25, 50, 100, 200].find(v => v * 2 >= top[1]) ?? 400, max = step * 2;
  const X = t => L + (t - from) / (now - from) * (Rt - L), Y = v => B - v / max * (B - T);
  const svg = document.createElementNS(NS, 'svg'), add = (tag, at, t) => { const e = document.createElementNS(NS, tag); for (const k in at) e.setAttribute(k, at[k]); if (t != null) e.textContent = t; svg.append(e); return e; };
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`); svg.setAttribute('role', 'img');
  for (const v of [0, step, max]) { add('line', { x1: L, x2: Rt, y1: Y(v), y2: Y(v), class: 'grid' }); add('text', { x: L - 6, y: Y(v) + 4, 'text-anchor': 'end' }, v); }
  for (let t = Math.ceil((from + 9 * HOUR) / DAY) * DAY - 9 * HOUR; t <= now; t += DAY) {
    add('line', { x1: X(t), x2: X(t), y1: B, y2: B + 4, class: 'grid' });
  }
  for (const { a, k } of days) {          // 横軸の下: 日付と、その日の天気
    const l = Math.max(a, from), e = Math.min(a + DAY, now), x = (X(l) + X(e)) / 2;
    if (X(e) - X(l) < 18) continue;       // 端の数時間だけの日は省く
    add('text', { x, y: B + 17, 'text-anchor': 'middle' }, +jst(a).slice(8, 10));
    for (const [d, c, f] of ICON[k] ?? []) add('path', { d, class: c, transform: `translate(${x} ${B + 32})` + (f ?? '') });
  }
  const runs = [];                        // 12時間を超えて値がない所は線を切る
  pts.forEach((p, i) => { if (!i || p[0] - pts[i - 1][0] > 12 * HOUR) runs.push([]); runs.at(-1).push(p); });
  for (const q of runs) {
    const d = q.map(p => X(p[0]).toFixed(1) + ' ' + Y(p[1]).toFixed(1)).join('L');
    add('path', { d: `M${X(q[0][0])} ${B}L${d}L${X(q.at(-1)[0])} ${B}Z`, class: 'area' }); add('path', { d: 'M' + d, class: 'line' });
  }
  const rule = add('line', { y1: T, y2: B, class: 'rule' }), dot = add('circle', { r: 4, class: 'dot' }), cap = document.createElement('span');
  const diff = last[1] - pts[0][1];
  const sum = top[1] === 0 ? 'この10日間は積雪なし' : `${md(pts[0][0])}から${diff > 0 ? '+' : diff < 0 ? '−' : '±'}${Math.abs(diff)} cm、最大 ${top[1]} cm(${md(top[0])})`;
  svg.setAttribute('aria-label', '過去10日間の積雪の深さ。' + sum + '。天気の推定: ' + days.filter(d => d.k).map(d => md(d.a) + SKY[d.k]).join('、'));
  const sky = t => { const k = days.find(d => t >= d.a && t < d.a + DAY)?.k; return k ? `、この日は${SKY[k]}` : ''; };
  const show = p => {
    const q = p ?? last; dot.setAttribute('cx', X(q[0])); dot.setAttribute('cy', Y(q[1]));
    rule.setAttribute('x1', X(q[0])); rule.setAttribute('x2', X(q[0])); rule.style.display = p ? '' : 'none';
    cap.textContent = p ? `${md(p[0])} ${+jst(p[0]).slice(11, 13)}時 ${p[1]} cm${sky(p[0])}` : sum;
  };
  const scrub = e => { const r = svg.getBoundingClientRect(), x = (e.clientX - r.left) / r.width * w; show(pts.reduce((m, p) => Math.abs(X(p[0]) - x) < Math.abs(X(m[0]) - x) ? p : m)); };
  svg.onpointerdown = svg.onpointermove = scrub; svg.onpointerleave = e => { if (e.pointerType === 'mouse') show(null); };
  const head = document.createElement('span'); head.textContent = '積雪の深さ、過去10日間(cm)';
  const note = document.createElement('span'); note.className = 'note'; note.textContent = '天気は降水量・気温・日照からの推定';
  show(null); box.replaceChildren(head, svg, cap, note);
}
function choose(s) { sel = s; card(s); for (const e of $('list').children) e.firstChild.classList.toggle('on', !!s && e.dataset.id === s.id); redraw(); }

function legend() {
  const s = STEPS[metric], k = $('key'), p = document.createElement('p'); p.textContent = 'cm'; k.replaceChildren(p);
  for (let i = s.length - 1; i >= 0; i--) { const d = document.createElement('div'), c = document.createElement('i'); c.style.background = RAMP[i]; d.append(c, s[i] + (i === s.length - 1 ? '以上' : '〜')); k.append(d); }
}
function list() {
  const q = $('q').value.trim(), f = document.createDocumentFragment();
  for (const s of data ? [...SPOTS, ...data.stations] : []) {
    if (q && !(s.name + (s.pref ?? '')).includes(q)) continue;
    const at = s.spot && nearest(s);
    const li = document.createElement('li'), b = document.createElement('button'), n = document.createElement('span'), m = document.createElement('small'), v = document.createElement('b');
    li.dataset.id = s.id; n.textContent = s.name; m.textContent = at ? at.note : s.pref ?? ''; n.append(m); v.textContent = at ? text(val(at.near)) : text(val(s));
    if (s.spot) li.className = 'spot';
    b.append(n, v); b.classList.toggle('on', s.id === sel?.id);
    b.onclick = () => { open(false); go(s.lon, s.lat); choose(s); };
    li.append(b); f.append(li);
  }
  if (!f.childNodes.length) { const li = document.createElement('li'); li.textContent = data ? '該当する地点がありません' : ''; li.style.padding = '8px'; f.append(li); }
  $('list').replaceChildren(f);
}
function open(on) { document.querySelector('aside').classList.toggle('open', on); $('more').textContent = on ? '閉じる' : '一覧'; $('more').setAttribute('aria-expanded', on); }
function status() {
  if (!data) return;
  const t = new Date(data.observedAt), n = data.stations.filter(s => val(s) !== null).length, h = (Date.now() - t) / 36e5;
  const at = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(t);
  $('stat').textContent = `${at}観測、${n}地点` + (h > 3 ? `(${h < 48 ? Math.floor(h) + '時間' : Math.floor(h / 24) + '日'}前の値)` : '');
  $('stat').classList.toggle('old', h > 3);
}
function render() {
  if (!geo || !data) return;
  const has = data.stations.some(s => s.snow24hCm != null);
  $('mS').disabled = !has; $('mS').style.opacity = has ? '' : .45;
  data.stations.sort((a, b) => (val(b) ?? -1) - (val(a) ?? -1));
  iso = buildIso(data.stations);
  legend(); list(); status(); card(sel); redraw();
}
function setMetric(m) { metric = m; $('mD').setAttribute('aria-pressed', m === 'snowDepthCm'); $('mS').setAttribute('aria-pressed', m === 'snow24hCm'); render(); }
$('mD').onclick = () => setMetric('snowDepthCm'); $('mS').onclick = () => setMetric('snow24hCm');
$('iso').onclick = e => { showIso = !showIso; e.currentTarget.setAttribute('aria-pressed', showIso); redraw(); };
$('pts').onclick = e => { showPts = !showPts; e.currentTarget.setAttribute('aria-pressed', showPts); redraw(); };
$('spot').onclick = e => { showSpots = !showSpots; e.currentTarget.setAttribute('aria-pressed', showSpots); redraw(); };
$('zin').onclick = () => zoom(1.6); $('zout').onclick = () => zoom(1 / 1.6);
$('more').onclick = () => open(!document.querySelector('aside').classList.contains('open'));
$('q').oninput = list;
$('loc').onclick = () => {
  const no = () => { $('stat').textContent = '現在地を取得できませんでした'; setTimeout(status, 4000); };
  if (!navigator.geolocation) return no();
  navigator.geolocation.getCurrentPosition(p => {
    me = [p.coords.longitude, p.coords.latitude];
    go(...me, 170); choose(nearest({ lon: me[0], lat: me[1] })?.near ?? null);
  }, no, { maximumAge: 6e5, timeout: 1e4 });
};

// ---- データ取得 ----
const json = async (u, o) => { const r = await fetch(u, { signal: AbortSignal.timeout(12000), ...o }); if (!r.ok) throw new Error(r.status + ' ' + u); return r.json(); };
const good = v => v && v[0] != null && v[1] <= 1 ? v[0] : null;    // [値, 品質]。正常と準正常だけ使う
let table = null;                        // stations.json: 積雪計のある全地点
async function live() {
  const tableP = table ? null : json('stations.json'); tableP?.catch(() => {});
  const r = await fetch(JMA + 'data/latest_time.txt', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error('latest_time ' + r.status);
  const hour = Math.floor(Date.parse((await r.text()).trim()) / 36e5) * 36e5;
  table ??= await tableP;
  for (let t = hour; t >= hour - 3 * 36e5; t -= 36e5) {   // 積雪が入るのは毎正時のファイルだけ
    const at = new Date(t + 9 * 36e5).toISOString().slice(0, 19), observedAt = at + '+09:00';
    if (data?.observedAt === observedAt) return data;
    let obs; try { obs = await json(`${JMA}data/map/${at.replace(/\D/g, '')}.json`); } catch { continue; }
    const stations = table.map(([id, name, pref, lat, lon]) => ({ id, name, pref, lat, lon, snowDepthCm: good(obs[id]?.snow), snow24hCm: good(obs[id]?.snow24h) }));
    if (stations.filter(s => s.snowDepthCm !== null).length > stations.length / 2) return { observedAt, stations };
  }
  throw new Error('積雪の値がありません');
}
let busy = false;
async function refresh() {
  if (busy) return; busy = true;
  try {
    const d = await live().catch(e => { console.warn('気象庁から直接取得できません:', e.message); return json('latest.json', { cache: 'no-store' }); });
    if (d !== data && !(data && Date.parse(d.observedAt) < Date.parse(data.observedAt))) {
      data = d; sel = sel?.spot ? sel : sel && d.stations.find(s => s.id === sel.id) || null; store.set('last', d); render();
    } else status();
  } catch (e) { console.warn(e); if (!data) $('stat').textContent = '積雪データを取得できません。10分後に再試行します'; else status(); }
  busy = false;
}
legend();
data = store.get('last');                // 前回の値をまず表示し、裏で更新する
json('japan.json').then(t => { geo = buildGeo(t); draw(); render(); }).catch(() => { $('stat').textContent = '地図を読み込めません。再読み込みしてください'; });
refresh();
setInterval(() => { if (!document.hidden) refresh(); }, REFRESH);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
}
