'use strict';

const APP_VERSION = '2026-12-11b'; // 更新したら変える（スマホで新しい版が動いているか確認用）

// ---------- ブラウザ保存（localStorage） ----------
const LS = {
  visibility: 'scm.visibility.v1', // { eventId: false } 非表示にしたイベント
  cleared: 'scm.cleared.v1',       // { spotId: true }   攻略済スポット
  options: 'scm.options.v1',       // 表示オプション
  expanded: 'scm.expanded.v1',     // サイドバーで展開中のイベント
  order: 'scm.order.v1',           // イベントの並び順（イベント ID の配列）
  view: 'scm.view.v1',             // 最後の地図位置
};
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const store = (k, v) => localStorage.setItem(k, JSON.stringify(v));

const visibility = load(LS.visibility, {});
const cleared = load(LS.cleared, {});
const options = Object.assign({ labels: false, hideCleared: false }, load(LS.options, {}));
const expanded = load(LS.expanded, {});
let eventOrder = load(LS.order, []);

// ブラウザに記憶した並び順でイベントを返す。記憶に無い（新しく追加された）イベントは元の順で後ろに付ける
function orderedEvents() {
  const pos = new Map(eventOrder.map((id, i) => [id, i]));
  return data.events
    .map((ev, i) => ({ ev, k: pos.has(ev.id) ? pos.get(ev.id) : eventOrder.length + i }))
    .sort((a, b) => a.k - b.k)
    .map((x) => x.ev);
}

const isVisible = (ev) => visibility[ev.id] !== false;
const isCleared = (sp) => !!cleared[sp.id];

// ---------- 状態 ----------
let data = { events: [] };
let editMode = false;
let yahooAvailable = false; // ローカルサーバーに Yahoo! の Client ID が設定されているか
const PALETTE = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#42d4f4', '#f032e6', '#9a6324', '#808000', '#000075'];
const CLEARED_COLOR = '#888888';

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...children) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'style') e.style.cssText = v;
    else if (v === true) e.setAttribute(k, '');
    else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const c of children) if (c != null) e.append(c);
  return e;
};
const fmtRadius = (m) => (m >= 1000 ? `${+(m / 1000).toFixed(2)}km` : `${m}m`);
// スポットの範囲（駅スポットは最寄りエリア、それ以外は半径の円）
const spotBounds = (sp) => (sp.area ? L.latLngBounds(sp.area) : L.latLng(sp.lat, sp.lng).toBounds(sp.radius * 2));
const spotRangeText = (sp) => (sp.area ? `最寄りエリア（${sp.station.name}駅）` : `半径 ${fmtRadius(sp.radius)}`);
// 開催期間（startDate / endDate は "YYYY-MM-DD"、どちらも任意）
const fmtDate = (d) => d.replace(/-/g, '/');
function periodInfo(ev) {
  const s = ev.startDate, e = ev.endDate;
  if (!s && !e) return null;
  const text = `${s ? fmtDate(s) : ''}〜${e ? fmtDate(e) : ''}`;
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const state = s && today < s ? 'before' : e && today > e ? 'after' : 'now';
  return { text, state, label: { before: '開催前', now: '開催中', after: '終了' }[state] };
}
const newId = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const findEvent = (id) => data.events.find((e) => e.id === id);

function toast(msg, isErr = false) {
  const t = $('toast');
  t.textContent = msg;
  t.className = isErr ? 'err' : '';
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), isErr ? 5000 : 2000);
}

// ---------- 地図 ----------
const map = L.map('map', { zoomControl: true });
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);

// ---------- ダブルタップ＋スワイプで拡大・縮小（スマホ） ----------
// Google マップと同じ操作: 2 回目のタップで指を離さずに下へ動かすと拡大、上へ動かすと縮小。
// スワイプせずに離したら、通常のダブルタップとして 1 段階拡大する。
(function setupOneFingerZoom() {
  const box = map.getContainer();
  const TAP_MAX_MS = 400;     // 1 回目のタップとみなす最大の押下時間
  const DOUBLE_MS = 450;      // 1 回目と 2 回目のタップの最大間隔
  const NEAR_PX = 60;         // 2 回目のタップが 1 回目からこの距離以内ならダブルタップ
  const MOVE_PX = 15;         // これ以上動いたらタップではなくスワイプ
  const PX_PER_ZOOM = 120;    // 何 px 動かすとズーム 1 段階か

  let down = null;            // 1 回目のタッチ開始 { t, x, y }
  let lastTap = null;         // 直前のタップ { t, x, y }
  let zoomG = null;           // ズーム操作中 { y0, z0, pt, moved }

  const pos = (t) => { const r = box.getBoundingClientRect(); return { x: t.clientX - r.left, y: t.clientY - r.top }; };
  const stop = (e) => { e.preventDefault(); e.stopPropagation(); };

  box.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) { down = lastTap = null; if (zoomG) endZoom(); return; }
    const p = pos(e.touches[0]);
    const now = Date.now();
    if (lastTap && now - lastTap.t < DOUBLE_MS && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < NEAR_PX) {
      // 2 回目のタップ: Leaflet にはこのタッチを渡さず（地図のドラッグを止める）自前でズームする
      stop(e);
      const pt = L.point(lastTap.x, lastTap.y);
      // anchor: ダブルタップした地点の緯度経度。ズーム中もこの地点が指の下に留まるようにする
      zoomG = { y0: p.y, z0: map.getZoom(), z: map.getZoom(), pt, anchor: map.containerPointToLatLng(pt), moved: false };
      lastTap = null;
      return;
    }
    down = { t: now, ...p };
  }, { capture: true, passive: false });

  box.addEventListener('touchmove', (e) => {
    if (!zoomG) {
      if (down && e.touches.length === 1) {
        const p = pos(e.touches[0]);
        if (Math.hypot(p.x - down.x, p.y - down.y) > MOVE_PX) down = null; // ドラッグなのでタップではない
      }
      return;
    }
    stop(e);
    const y = pos(e.touches[0]).y;
    if (!zoomG.moved) {
      if (Math.abs(y - zoomG.y0) <= MOVE_PX) return;
      zoomG.moved = true;
      // ピンチ操作と同じ方式で開始する（今のタイルを拡大縮小して見せ、読み込み直しは指を離した後）
      map._stop();
      map._moveStart(true, false);
    }
    zoomG.z = Math.min(Math.max(zoomG.z0 + (y - zoomG.y0) / PX_PER_ZOOM, map.getMinZoom()), map.getMaxZoom());
    map._move(centerFor(zoomG, zoomG.z), zoomG.z, { pinch: true, round: false });
  }, { capture: true, passive: false });

  // ズーム z のとき、anchor が画面上の pt の位置に来るような地図の中心
  function centerFor(g, z) {
    const offset = g.pt.subtract(map.getSize().divideBy(2));
    return map.unproject(map.project(g.anchor, z).subtract(offset), z);
  }

  function endZoom(e) {
    const g = zoomG;
    zoomG = null;
    if (e) stop(e);
    if (!g) return;
    if (!g.moved) {
      // スワイプしなかった＝ただのダブルタップ → 1 段階拡大
      map.setZoomAround(g.pt, Math.min(Math.round(g.z0) + 1, map.getMaxZoom()));
      return;
    }
    // 指を離したら整数のズームに合わせて確定し、その倍率のタイルを読み込む（ピンチ操作の終了処理と同じ）
    const z = map._limitZoom(g.z);
    const c = centerFor(g, z);
    if (map._zoomAnimated) map._animateZoom(c, z, true, map.options.zoomSnap);
    else map._resetView(c, z);
  }

  box.addEventListener('touchend', (e) => {
    if (zoomG) { endZoom(e); return; }
    if (down && e.touches.length === 0 && Date.now() - down.t < TAP_MAX_MS) {
      lastTap = { t: Date.now(), x: down.x, y: down.y };
    }
    down = null;
  }, { capture: true, passive: false });

  box.addEventListener('touchcancel', () => { down = lastTap = null; if (zoomG) endZoom(); }, { capture: true });
}());

const spotsLayer = L.layerGroup().addTo(map);
const spotLayers = new Map(); // spotId -> { circle, dot, eventId }

map.on('moveend', () => {
  const c = map.getCenter();
  store(LS.view, { lat: c.lat, lng: c.lng, z: map.getZoom() });
});

function popupContent(ev, sp) {
  const done = isCleared(sp);
  const box = el('div', {},
    el('div', { class: 'popup-title' }, sp.name),
    el('div', { class: 'popup-sub' }, `${ev.name} ／ ${spotRangeText(sp)}`),
    el('button', {
      class: 'btn popup-btn' + (done ? ' cleared' : ''),
      onclick: () => { toggleCleared(sp.id); map.closePopup(); },
    }, done ? '✔ 攻略済（クリックで解除）' : '攻略済にする'),
  );
  if (editMode) {
    box.append(el('div', { class: 'row-end' },
      el('button', { class: 'btn small', onclick: () => { map.closePopup(); openSpotEditor(ev.id, sp.id); } }, '編集'),
    ));
  }
  return box;
}

const STATION_CREDIT = '駅データ: <a href="https://github.com/Seo-4d696b75/station_database" target="_blank" rel="noopener">station_database</a> (CC BY-SA 4.0)';

function renderMap() {
  // 駅エリアを使っていれば、元データのクレジットを地図に表示する
  const hasArea = data.events.some((ev) => ev.spots.some((sp) => sp.area));
  map.attributionControl[hasArea ? 'addAttribution' : 'removeAttribution'](STATION_CREDIT);
  spotsLayer.clearLayers();
  spotLayers.clear();
  for (const ev of data.events) {
    if (!isVisible(ev)) continue;
    for (const sp of ev.spots) {
      const done = isCleared(sp);
      if (done && options.hideCleared) continue;
      const color = done ? CLEARED_COLOR : ev.color;
      const ll = [sp.lat, sp.lng];
      const style = { color, weight: 2, fillColor: color, fillOpacity: done ? 0.05 : 0.15, dashArray: done ? '6 6' : null };
      // 駅スポットは最寄りエリア（ボロノイ領域）、それ以外は半径の円
      const circle = sp.area ? L.polygon(sp.area, style) : L.circle(ll, { radius: sp.radius, ...style });
      const dot = L.circleMarker(ll, {
        radius: 5, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1,
      });
      dot.bindTooltip((done ? '✔ ' : '') + sp.name, {
        permanent: options.labels, direction: 'top', offset: [0, -6],
        className: options.labels ? 'spot-label' : '',
      });
      const pop = () => popupContent(ev, sp);
      circle.bindPopup(pop);
      dot.bindPopup(pop);
      spotsLayer.addLayer(circle).addLayer(dot);
      spotLayers.set(sp.id, { circle, dot });
    }
  }
}

function focusSpot(ev, sp) {
  if (!isVisible(ev)) { visibility[ev.id] = true; store(LS.visibility, visibility); refresh(); }
  const b = spotBounds(sp).pad(0.2);
  map.fitBounds(b, { maxZoom: 17 });
  const l = spotLayers.get(sp.id);
  if (l) l.dot.openPopup();
  document.body.classList.remove('sb-open');
}

function fitEvent(ev) {
  if (!ev.spots.length) return;
  let b = null;
  for (const sp of ev.spots) {
    const sb = spotBounds(sp);
    b = b ? b.extend(sb) : sb;
  }
  map.fitBounds(b, { padding: [20, 20], maxZoom: 17 });
  document.body.classList.remove('sb-open');
}

// ---------- サイドバー ----------
function renderSidebar() {
  const list = $('event-list');
  list.replaceChildren();
  $('empty-msg').hidden = data.events.length > 0;

  for (const ev of orderedEvents()) {
    const vis = isVisible(ev);
    const done = ev.spots.filter(isCleared).length;
    const open = !!expanded[ev.id];

    const head = el('div', { class: 'event-head' },
      el('span', { class: 'drag-handle', title: 'ドラッグして並べ替え', onpointerdown: startEventDrag }, '⋮⋮'),
      el('input', {
        type: 'checkbox', checked: vis, title: '地図に表示',
        onchange: (e) => { visibility[ev.id] = e.target.checked; store(LS.visibility, visibility); refresh(); },
      }),
      el('span', { class: 'swatch', style: `background:${ev.color}` }),
      el('span', { class: 'event-name', title: 'このイベントのスポットを表示', onclick: () => fitEvent(ev) }, ev.name),
      el('span', { class: 'progress' }, `${done}/${ev.spots.length}`),
      el('button', {
        class: 'expander', title: 'スポット一覧',
        onclick: () => { expanded[ev.id] = !open; store(LS.expanded, expanded); renderSidebar(); },
      }, open ? '▲' : '▼'),
    );

    const card = el('div', { class: 'event-card' + (vis ? '' : ' off'), 'data-id': ev.id }, head);
    const period = periodInfo(ev);
    if (period) {
      card.append(el('div', { class: 'event-period' },
        `📅 ${period.text}`, el('span', { class: `period-tag ${period.state}` }, period.label)));
    }

    if (open) {
      card.append(el('div', { class: 'event-meta' },
        `デフォルト半径 ${fmtRadius(ev.defaultRadius)}`,
        editMode ? el('button', { class: 'btn small', onclick: () => openSpotEditor(ev.id) }, '＋ スポット追加') : null,
        editMode ? el('button', { class: 'btn small', onclick: () => openEventDialog(ev.id) }, '編集') : null,
        editMode ? el('button', { class: 'btn small danger', onclick: () => deleteEvent(ev.id) }, '削除') : null,
      ));
      const ul = el('ul', { class: 'spot-list' });
      for (const sp of ev.spots) {
        const c = isCleared(sp);
        ul.append(el('li', { class: c ? 'cleared' : '' },
          el('span', { class: 'spot-name', onclick: () => focusSpot(ev, sp) }, sp.name),
          el('span', { class: 'spot-r' }, sp.area ? '駅エリア' : fmtRadius(sp.radius)),
          el('label', { class: 'clear-chk', title: '攻略済' },
            el('input', { type: 'checkbox', checked: c, onchange: () => toggleCleared(sp.id) }), '攻略済'),
          editMode ? el('button', { class: 'btn small', title: '編集', onclick: () => openSpotEditor(ev.id, sp.id) }, '✎') : null,
          editMode ? el('button', { class: 'btn small danger', title: '削除', onclick: () => deleteSpot(ev.id, sp.id) }, '🗑') : null,
        ));
      }
      if (!ev.spots.length) ul.append(el('li', { class: 'muted small' }, 'スポットがありません'));
      card.append(ul);
    }
    list.append(card);
  }
}

// ---------- イベントの並べ替え（ドラッグ＆ドロップ） ----------
// マウスでもスマホのタッチでも動くよう、Pointer Events で実装している
function startEventDrag(e) {
  if (e.button !== 0) return;
  e.preventDefault();
  const handle = e.currentTarget;
  const card = handle.closest('.event-card');
  const list = $('event-list');
  const scroller = $('sidebar');
  const before = [...list.children].map((c) => c.dataset.id).join();
  try { handle.setPointerCapture(e.pointerId); } catch { /* 合成イベントなど */ }

  // つかんだ位置（カード上端からの距離）を覚えておき、カードがポインターに付いてくるようにする
  const grabOffset = e.clientY - card.getBoundingClientRect().top;
  let shift = 0; // ドラッグ中のカードに掛けている translateY
  card.style.transition = 'box-shadow .15s, transform .15s';
  card.classList.add('dragging');
  document.body.classList.add('dragging-event');

  const follow = (clientY) => {
    // 本来の（transform なしの）位置との差を translate で埋める。リストの外には出さない
    const layoutTop = card.getBoundingClientRect().top - shift;
    const lr = list.getBoundingClientRect();
    const target = Math.min(Math.max(clientY - grabOffset, lr.top - 4), lr.bottom - card.offsetHeight + 4);
    shift = target - layoutTop;
    card.style.transition = 'box-shadow .15s';
    card.style.transform = `translateY(${shift}px) scale(1.02)`;
  };

  // 他のカードを入れ替えるとき、元の位置から新しい位置へスライドさせる（FLIP アニメーション）
  const moveWithAnimation = (doMove) => {
    const others = [...list.children].filter((c) => c !== card);
    // 見た目の位置（スライド途中ならその途中の位置）を記録してから並べ替える
    const first = new Map(others.map((c) => [c, c.getBoundingClientRect().top]));
    doMove();
    for (const c of others) {
      c.style.transition = 'none';
      c.style.transform = '';
      const dy = first.get(c) - c.getBoundingClientRect().top;
      if (!dy) continue;
      c.style.transform = `translateY(${dy}px)`;
      c.getBoundingClientRect(); // ここで一度描画位置を確定させてから、アニメーションで元に戻す
      c.style.transition = 'transform .2s ease';
      c.style.transform = '';
    }
  };

  const onMove = (ev) => {
    // ドラッグ中のカードの中心が、他のカードの中心を越えたら入れ替える。
    // スライド中のカードの見た目に左右されないよう、判定は本来の配置（offsetTop）で行う
    const center = ev.clientY - grabOffset - list.getBoundingClientRect().top + card.offsetHeight / 2;
    const others = [...list.children].filter((c) => c !== card);
    const next = others.find((c) => center < c.offsetTop + c.offsetHeight / 2);
    if (next ? card.nextElementSibling !== next : list.lastElementChild !== card) {
      moveWithAnimation(() => (next ? list.insertBefore(card, next) : list.append(card)));
    }
    follow(ev.clientY);
    // サイドバーの上端・下端に近づいたら自動スクロール
    const sr = scroller.getBoundingClientRect();
    if (ev.clientY < sr.top + 40) scroller.scrollTop -= 12;
    else if (ev.clientY > sr.bottom - 40) scroller.scrollTop += 12;
  };

  const onEnd = () => {
    handle.removeEventListener('pointermove', onMove);
    handle.removeEventListener('pointerup', onEnd);
    handle.removeEventListener('pointercancel', onEnd);
    document.body.classList.remove('dragging-event');
    // 定位置へなめらかに戻す
    card.style.transition = 'transform .2s ease, box-shadow .2s';
    card.style.transform = '';
    card.classList.remove('dragging');
    card.addEventListener('transitionend', () => { card.style.transition = ''; }, { once: true });
    const ids = [...list.children].map((c) => c.dataset.id).filter(Boolean);
    if (ids.join() !== before) {
      eventOrder = ids;
      store(LS.order, eventOrder);
    }
  };
  handle.addEventListener('pointermove', onMove);
  handle.addEventListener('pointerup', onEnd);
  handle.addEventListener('pointercancel', onEnd);
}

function refresh() {
  renderMap();
  renderSidebar();
}

function toggleCleared(spotId) {
  insideSpots.delete(spotId); // 接近通知の「円の中にいる」記録もリセット
  if (cleared[spotId]) delete cleared[spotId];
  else cleared[spotId] = true;
  store(LS.cleared, cleared);
  refresh();
}

// ---------- 保存（ローカルサーバーのみ） ----------
async function save() {
  try {
    const res = await fetch('api/data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || res.statusText);
    toast('保存しました（公開サイトへの反映は「アップロード」ボタンで）');
    refreshPublishState();
    return true;
  } catch (e) {
    toast('保存に失敗しました: ' + e.message, true);
    return false;
  }
}

// ---------- 公開サイト（GitHub Pages）へのアップロード ----------
async function refreshPublishState() {
  const state = $('publish-state'), btn = $('btn-publish'), link = $('publish-link');
  try {
    const s = await (await fetch('api/publish', { cache: 'no-store' })).json();
    if (!s.available) {
      state.textContent = s.reason; state.className = 'small muted'; btn.disabled = true;
      return;
    }
    btn.disabled = false;
    state.textContent = s.pending ? '未アップロードの変更あり' : '公開サイトは最新です';
    state.className = 'small ' + (s.pending ? 'pending' : 'muted');
    if (s.url) { link.href = s.url; link.hidden = false; }
  } catch {
    state.textContent = '公開状態を取得できません'; state.className = 'small muted';
  }
}

$('btn-publish').addEventListener('click', async () => {
  const btn = $('btn-publish');
  if (!confirm('現在のデータを公開サイトへアップロードしますか？')) return;
  btn.disabled = true;
  btn.textContent = 'アップロード中…';
  try {
    const res = await fetch('api/publish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || res.statusText);
    toast('アップロードしました。公開サイトへの反映には 1〜2 分かかります');
  } catch (e) {
    alert('アップロードに失敗しました:\n' + e.message);
  } finally {
    btn.textContent = '公開サイトへアップロード';
    refreshPublishState();
  }
});

// ---------- イベント編集 ----------
let editingEventId = null;

function openEventDialog(eventId = null) {
  editingEventId = eventId;
  const ev = eventId ? findEvent(eventId) : null;
  $('event-dialog-title').textContent = ev ? 'イベント編集' : 'イベント追加';
  $('event-name').value = ev ? ev.name : '';
  $('event-radius').value = ev ? ev.defaultRadius : 200;
  $('event-color').value = ev ? ev.color : PALETTE[data.events.length % PALETTE.length];
  $('event-start').value = ev?.startDate || '';
  $('event-end').value = ev?.endDate || '';
  $('event-dialog').showModal();
  $('event-name').focus();
}

$('event-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('event-name').value.trim();
  const defaultRadius = Number($('event-radius').value);
  const color = $('event-color').value;
  const startDate = $('event-start').value; // 未入力なら ''
  const endDate = $('event-end').value;
  if (!name || !(defaultRadius > 0)) return;
  if (startDate && endDate && endDate < startDate) { toast('終了日が開始日より前になっています', true); return; }
  let ev;
  if (editingEventId) {
    ev = Object.assign(findEvent(editingEventId), { name, defaultRadius, color });
  } else {
    ev = { id: newId('e'), name, defaultRadius, color, spots: [] };
    data.events.push(ev);
    expanded[ev.id] = true;
    store(LS.expanded, expanded);
  }
  // 開催期間は任意。未入力の項目はデータに持たない
  if (startDate) ev.startDate = startDate; else delete ev.startDate;
  if (endDate) ev.endDate = endDate; else delete ev.endDate;
  $('event-dialog').close();
  refresh();
  await save();
});
$('event-cancel').addEventListener('click', () => $('event-dialog').close());

async function deleteEvent(eventId) {
  const ev = findEvent(eventId);
  if (!confirm(`イベント「${ev.name}」とそのスポット ${ev.spots.length} 件を削除しますか？`)) return;
  data.events = data.events.filter((e) => e.id !== eventId);
  refresh();
  await save();
}

async function deleteSpot(eventId, spotId) {
  const ev = findEvent(eventId);
  const sp = ev.spots.find((s) => s.id === spotId);
  if (!confirm(`スポット「${sp.name}」を削除しますか？`)) return;
  ev.spots = ev.spots.filter((s) => s.id !== spotId);
  refresh();
  await save();
}

// ---------- スポット編集 ----------
let spotEdit = null; // { eventId, spotId, lat, lng, station: { code, name, area } | null }
let tempMarker = null;
let tempCircle = null;
let tempArea = null;

function clearTempLayers() {
  if (tempMarker) { tempMarker.remove(); tempMarker = null; }
  if (tempCircle) { tempCircle.remove(); tempCircle = null; }
  if (tempArea) { tempArea.remove(); tempArea = null; }
}

function openSpotEditor(eventId, spotId = null) {
  // 前回のプレビュー（マーカー・円・エリア）が残らないように消しておく
  clearTempLayers();
  const ev = findEvent(eventId);
  const sp = spotId ? ev.spots.find((s) => s.id === spotId) : null;
  spotEdit = {
    eventId, spotId, lat: sp?.lat ?? null, lng: sp?.lng ?? null,
    station: sp?.area ? { code: sp.station.code, name: sp.station.name, area: sp.area } : null,
  };
  $('spot-is-station').checked = !!sp?.area;
  const sel = $('station-select');
  sel.replaceChildren();
  if (spotEdit.station) sel.append(el('option', { value: spotEdit.station.code }, spotEdit.station.name));
  setStationStatus('');
  applyStationUI();
  $('spot-panel-title').textContent = sp ? 'スポット編集' : 'スポット追加';
  $('spot-save-next').hidden = !!sp; // 「続けて追加」は新規追加のときだけ
  $('spot-panel-event').textContent = ev.name;
  $('spot-name').value = sp ? sp.name : '';
  setRadiusUI(sp ? sp.radius : ev.defaultRadius);
  $('search-q').value = '';
  $('search-results').replaceChildren();
  $('spot-panel').hidden = false;
  document.body.classList.remove('sb-open');
  updateTemp();
  if (sp) map.setView([sp.lat, sp.lng], Math.max(map.getZoom(), 16));
  $('search-q').focus();
}

function closeSpotEditor() {
  spotEdit = null;
  $('spot-panel').hidden = true;
  clearTempLayers();
}

function updateTemp() {
  if (!spotEdit || spotEdit.lat == null) {
    $('spot-coord').textContent = '未指定';
    return;
  }
  const ll = [spotEdit.lat, spotEdit.lng];
  const radius = Number($('spot-radius').value) || 0;
  const color = findEvent(spotEdit.eventId).color;
  $('spot-coord').textContent = `${spotEdit.lat.toFixed(6)}, ${spotEdit.lng.toFixed(6)}`;
  if (!tempMarker) {
    tempMarker = L.marker(ll, { draggable: true, zIndexOffset: 1000 }).addTo(map);
    tempMarker.on('drag', () => {
      const p = tempMarker.getLatLng();
      spotEdit.lat = p.lat; spotEdit.lng = p.lng;
      updateTemp();
    });
    // 駅のときは、ドラッグを離した位置で対応する駅を探し直す
    tempMarker.on('dragend', () => { if (isStationChecked()) fetchStationArea(); });
  } else {
    tempMarker.setLatLng(ll);
  }
  // プレビュー: 駅なら最寄りエリア、それ以外は半径の円
  const preview = { color, weight: 3, dashArray: '4 4', fillOpacity: 0.2, interactive: false };
  const area = isStationChecked() ? spotEdit.station?.area : null;
  if (area) {
    if (tempCircle) { tempCircle.remove(); tempCircle = null; }
    if (tempArea) tempArea.setLatLngs(area).setStyle({ color });
    else tempArea = L.polygon(area, preview).addTo(map);
  } else {
    if (tempArea) { tempArea.remove(); tempArea = null; }
    if (isStationChecked()) { if (tempCircle) { tempCircle.remove(); tempCircle = null; } return; }
    if (tempCircle) tempCircle.setLatLng(ll).setRadius(radius).setStyle({ color });
    else tempCircle = L.circle(ll, { radius, ...preview }).addTo(map);
  }
}

// ---------- 駅スポット（最寄りエリア） ----------
// 「駅」にチェックすると半径は無効になり、その駅が最寄りとなるエリア（ボロノイ領域）を表示する。
// エリアは駅メモ用現在地通知アプリと同じ駅データ・計算方法で、ローカルサーバーが計算する。
const isStationChecked = () => $('spot-is-station').checked;
// 名前に「駅」が含まれていれば駅とみなす（「道の駅」は鉄道駅ではないので除く）
const looksLikeStation = (name) => /駅/.test(String(name || '').replace(/道の駅/g, ''));
let stationReq = 0;

function setStationStatus(text, warn = false) {
  const st = $('station-status');
  st.textContent = text;
  st.classList.toggle('warn', warn);
}

function applyStationUI() {
  const on = isStationChecked();
  $('radius-field').disabled = on;
  $('station-pick').hidden = !on;
  updateTemp();
}

async function fetchStationArea(code = null) {
  if (!spotEdit || !isStationChecked()) return;
  if (code == null && spotEdit.lat == null) { setStationStatus('場所を指定すると、対応する駅を探します'); return; }
  const req = ++stationReq;
  setStationStatus('駅のエリアを計算中…');
  const params = code != null
    ? { code, lat: spotEdit.lat ?? '', lng: spotEdit.lng ?? '' }
    : { lat: spotEdit.lat, lng: spotEdit.lng, name: $('spot-name').value.trim() };
  try {
    const res = await fetch('api/station-area?' + new URLSearchParams(params));
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || res.statusText);
    if (req !== stationReq || !spotEdit) return; // より新しい要求が出ていれば捨てる
    spotEdit.station = { code: j.station.code, name: j.station.name, area: j.area };
    const sel = $('station-select');
    const list = j.candidates.some((c) => c.code === j.station.code) ? j.candidates : [j.station, ...j.candidates];
    sel.replaceChildren(...list.map((c) => el('option', { value: c.code },
      `${c.name}（${[c.prefecture, c.lines?.[0]].filter(Boolean).join('・')}${c.distKm != null ? `・${c.distKm}km` : ''}）`)));
    sel.value = String(j.station.code);
    if (j.nameMatched) setStationStatus(`「${j.station.name}」駅の最寄りエリアを表示しています`);
    else setStationStatus(`名前が一致する駅が近くに無いため、一番近い「${j.station.name}」を選びました。違う場合は上の一覧から選んでください`, true);
    updateTemp();
  } catch (err) {
    if (req === stationReq) setStationStatus('駅のエリアを取得できません: ' + err.message, true);
  }
}

$('spot-is-station').addEventListener('change', () => {
  applyStationUI();
  if (isStationChecked()) fetchStationArea();
});
$('station-select').addEventListener('change', (e) => fetchStationArea(Number(e.target.value)));

// 検索結果などで名前が決まったとき、「駅」を含むかどうかでチェックを自動で切り替える（後から手動で変更可）
function autoStationCheck(name) {
  $('spot-is-station').checked = looksLikeStation(name);
  applyStationUI();
}

function setSpotLocation(lat, lng, name) {
  if (!spotEdit) return;
  spotEdit.lat = lat; spotEdit.lng = lng;
  if (name && !$('spot-name').value.trim()) $('spot-name').value = name;
  updateTemp();
  if (isStationChecked()) fetchStationArea();
}

map.on('click', (e) => {
  if (!spotEdit) return;
  setSpotLocation(e.latlng.lat, e.latlng.lng);
});
$('spot-radius').addEventListener('input', updateTemp);

// 半径の選択（プリセット or カスタム）。実際の値は常に #spot-radius に入れる
const RADIUS_PRESETS = [50, 200, 1000, 5000, 10000];

function setRadiusUI(r) {
  const preset = RADIUS_PRESETS.includes(Number(r)) ? String(r) : 'custom';
  for (const rb of document.querySelectorAll('input[name=radius-preset]')) rb.checked = rb.value === preset;
  $('spot-radius').value = r;
  $('radius-custom').hidden = preset !== 'custom';
}

for (const rb of document.querySelectorAll('input[name=radius-preset]')) {
  rb.addEventListener('change', () => {
    if (rb.value === 'custom') {
      $('radius-custom').hidden = false;
      $('spot-radius').focus();
      $('spot-radius').select();
    } else {
      $('radius-custom').hidden = true;
      $('spot-radius').value = rb.value;
    }
    updateTemp();
  });
}
$('spot-cancel').addEventListener('click', closeSpotEditor);
$('spot-cancel-x').addEventListener('click', closeSpotEditor);

// ---------- 場所の検索 ----------
// 入力は次のどれでも可:
//   ・座標「34.9395, 133.1176」（Google マップで地点を右クリック → 座標をクリックでコピー）
//   ・Google マップの URL / 共有リンク（maps.app.goo.gl はローカルサーバーで展開）
//   ・名称（Nominatim / Photon / 国土地理院 を同時に検索して結果をまとめる）

function parseCoords(text) {
  const m = text.match(/^\s*(-?\d{1,2}(?:\.\d+)?)\s*[,，\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/);
  if (!m) return null;
  const lat = Number(m[1]), lng = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}

function parseGoogleMapsUrl(url) {
  let name = null;
  const pm = url.match(/\/maps\/place\/([^/@?]+)/);
  if (pm) { try { name = decodeURIComponent(pm[1].replace(/\+/g, ' ')); } catch { /* ignore */ } }
  // !3d<lat>!4d<lng> が地点そのもの。無ければ @lat,lng（表示中心）や q=lat,lng を使う
  const m = url.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/)
    || url.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/)
    || url.match(/[?&](?:q|query|ll|center|destination)=(-?\d+\.\d+)(?:,|%2C)(-?\d+\.\d+)/i);
  return m ? { lat: Number(m[1]), lng: Number(m[2]), name } : null;
}

async function resolveShortUrl(url) {
  const res = await fetch('api/resolve-url', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || res.statusText);
  return j.url;
}

// 種別の判定（駅 / バス停 / 地名 など）
// stop（停車位置）や subway_entrance（出入口）はホーム番号などの名前が付くので駅扱いしない
const STATION_VALUES = new Set(['station', 'halt', 'tram_stop']);
function kindOf(key, value) {
  if ((key === 'railway' && STATION_VALUES.has(value)) || (key === 'public_transport' && value === 'station')
      || (key === 'building' && value === 'train_station')) return '駅';
  if (key === 'highway' && value === 'bus_stop') return 'バス停';
  if (key === 'place' || key === 'boundary') return '地名';
  return null;
}
// OSM は駅を「東城」のように「駅」なしで登録しているので、駅のときは「駅」を補う
const stationName = (name, kind) => (kind === '駅' && !/駅$/.test(name) ? name + '駅' : name);

async function searchNominatim(q) {
  const b = map.getBounds();
  const params = new URLSearchParams({
    q, format: 'jsonv2', limit: '20', 'accept-language': 'ja', countrycodes: 'jp',
    viewbox: [b.getWest(), b.getNorth(), b.getEast(), b.getSouth()].join(','),
  });
  const res = await fetch('https://nominatim.openstreetmap.org/search?' + params);
  if (!res.ok) throw new Error('Nominatim ' + res.status);
  return (await res.json()).map((r) => {
    const kind = kindOf(r.category, r.type);
    return {
      src: 'OSM', kind, lat: Number(r.lat), lng: Number(r.lon),
      name: stationName(r.name || r.display_name.split(',')[0], kind), detail: r.display_name,
    };
  });
}

async function searchPhoton(q) {
  const c = map.getCenter();
  // bbox で日本周辺に限定、lat/lon で表示中の地図の近くを優先
  const params = new URLSearchParams({ q, limit: '20', lat: c.lat, lon: c.lng, bbox: '122,20,154,46' });
  const res = await fetch('https://photon.komoot.io/api/?' + params);
  if (!res.ok) throw new Error('Photon ' + res.status);
  return (await res.json()).features.map((f) => {
    const p = f.properties;
    const kind = kindOf(p.osm_key, p.osm_value);
    return {
      src: 'Photon', kind, lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0],
      name: stationName(p.name || p.street || '(名称なし)', kind),
      detail: [p.state, p.county, p.city, p.district, p.street, p.housenumber].filter(Boolean).join(' '),
    };
  });
}

// Yahoo! ローカルサーチ / ジオコーダ（ローカルサーバー経由。店舗・施設に強い）
async function searchYahoo(q) {
  const c = map.getCenter();
  const res = await fetch('api/yahoo-search?' + new URLSearchParams({ q, lat: c.lat, lng: c.lng }));
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || 'Yahoo! ' + res.status);
  return j.results;
}

async function searchGsi(q) {
  const res = await fetch('https://msearch.gsi.go.jp/address-search/AddressSearch?q=' + encodeURIComponent(q));
  if (!res.ok) throw new Error('国土地理院 ' + res.status);
  return (await res.json()).map((r) => {
    const t = r.properties.title;
    return {
      src: '地理院', kind: /駅$/.test(t) ? '駅' : '地名',
      lat: r.geometry.coordinates[1], lng: r.geometry.coordinates[0], name: t, detail: t,
    };
  });
}

// ---------- 検索結果の並べ替え ----------
// 名前の一致度で点数を付ける。「駅」の有無・全角半角・空白の違いは無視して比較する
const norm = (s) => s.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
// 「東城駅（JR）」のような末尾のカッコ書きと「駅」は比較時に無視する
const baseName = (s) => norm(s).replace(/\([^)]*\)$/, '').replace(/駅$/, '');

function scoreResult(r, q) {
  const qb = baseName(q), nb = baseName(r.name);
  const wantsStation = /駅$/.test(q.trim());
  let s;
  if (nb === qb) s = 100;                 // 完全一致
  else if (nb.startsWith(qb)) s = 60;     // 前方一致
  else if (nb.endsWith(qb)) s = 50;       // 後方一致（例: 備後庄原 ← 庄原）
  else if (nb.includes(qb)) s = 30;       // 部分一致（例: 広島県庄原市）
  else s = 0;                             // 表記ゆれなど
  if (r.kind === '駅') s += wantsStation ? 40 : 10;
  if (r.kind === 'バス停' && wantsStation) s -= 40;
  return s;
}

function rankResults(results, q) {
  const c = map.getCenter();
  for (const r of results) {
    r.score = scoreResult(r, q);
    r.dist = map.distance(c, [r.lat, r.lng]);
  }
  // 点数が高い順、同点なら今見ている地図の中心に近い順
  results.sort((a, b) => b.score - a.score || a.dist - b.dist);
  const out = [];
  for (const r of results) {
    // 同じ名前で近いもの（駅は路線・データ元ごとに位置がずれるので 1km、それ以外は 50m）は重複として除外
    const dup = out.some((m) => baseName(m.name) === baseName(r.name)
      && map.distance([m.lat, m.lng], [r.lat, r.lng]) < (r.kind === '駅' || m.kind === '駅' ? 1000 : 50));
    if (!dup) out.push(r);
  }
  return out.slice(0, 30);
}

const fmtDist = (m) => (m >= 1000 ? `${Math.round(m / 1000)}km` : `${Math.round(m)}m`);

function showResults(results, emptyMsg) {
  const ul = $('search-results');
  ul.replaceChildren();
  if (!results.length) { ul.append(el('li', { class: 'muted' }, emptyMsg)); return; }
  for (const r of results) {
    const li = el('li', {
      onclick: () => {
        ul.querySelectorAll('li').forEach((x) => x.classList.remove('sel'));
        li.classList.add('sel');
        $('spot-name').value = r.name;
        autoStationCheck(r.name);
        setSpotLocation(r.lat, r.lng);
        map.setView([r.lat, r.lng], Math.max(map.getZoom(), 16));
      },
    },
    el('b', {}, r.name,
      r.kind ? el('span', { class: 'kind' + (r.kind === '駅' ? ' station' : '') }, r.kind) : null,
      el('span', { class: 'src' }, r.src)),
    r.detail,
    el('span', { class: 'dist' }, `（地図の中心から ${fmtDist(r.dist)}）`));
    ul.append(li);
  }
}

function placeDirect(lat, lng, name) {
  $('search-results').replaceChildren(el('li', { class: 'muted' }, '指定した座標に配置しました'));
  if (name) { $('spot-name').value = name; autoStationCheck(name); }
  setSpotLocation(lat, lng);
  map.setView([lat, lng], Math.max(map.getZoom(), 16));
}

$('search-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = $('search-q').value.trim();
  if (!q) return;
  const ul = $('search-results');

  // 座標
  const c = parseCoords(q);
  if (c) { placeDirect(c.lat, c.lng); return; }

  // Google マップの URL
  if (/^https?:\/\//i.test(q)) {
    ul.replaceChildren(el('li', { class: 'muted' }, 'URL を解析中…'));
    try {
      let url = q;
      if (!parseGoogleMapsUrl(url) && /(maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/kgs)/i.test(url)) {
        url = await resolveShortUrl(url);
      }
      const g = parseGoogleMapsUrl(url);
      if (!g) throw new Error('この URL から座標を読み取れませんでした');
      placeDirect(g.lat, g.lng, g.name);
    } catch (err) {
      ul.replaceChildren(el('li', { class: 'muted' }, err.message));
    }
    return;
  }

  // 名称検索（3 サービスを並列に）→ 一致度順に並べ替え
  ul.replaceChildren(el('li', { class: 'muted' }, '検索中…'));
  const settled = await Promise.allSettled([
    searchGsi(q), searchNominatim(q), searchPhoton(q), ...(yahooAvailable ? [searchYahoo(q)] : []),
  ]);
  const all = settled.filter((s) => s.status === 'fulfilled').flatMap((s) => s.value);
  const failed = settled.filter((s) => s.status === 'rejected').map((s) => s.reason.message);
  showResults(rankResults(all, q), '見つかりませんでした。Google マップで地点を右クリック → 座標をコピーして貼り付けるか、地図をクリックして指定してください');
  if (failed.length) ul.append(el('li', { class: 'muted' }, '一部の検索に失敗: ' + failed.join(', ')));
});

$('spot-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!spotEdit) return;
  if (spotEdit.lat == null) { toast('場所を指定してください（検索結果を選択 or 地図をクリック）', true); return; }
  const name = $('spot-name').value.trim();
  const radius = Number($('spot-radius').value);
  if (!name || !(radius > 0)) return;
  const ev = findEvent(spotEdit.eventId);
  const isStation = isStationChecked();
  if (isStation && !spotEdit.station?.area) { toast('駅のエリアがまだ計算されていません。少し待ってから保存してください', true); return; }
  const vals = { name, radius, lat: +spotEdit.lat.toFixed(7), lng: +spotEdit.lng.toFixed(7) };
  let target = spotEdit.spotId && ev.spots.find((s) => s.id === spotEdit.spotId);
  if (target) Object.assign(target, vals);
  else ev.spots.push((target = { id: newId('s'), ...vals }));
  if (isStation) {
    target.station = { code: spotEdit.station.code, name: spotEdit.station.name };
    target.area = spotEdit.station.area;
  } else {
    delete target.station;
    delete target.area;
  }
  expanded[ev.id] = true;
  store(LS.expanded, expanded);
  // 「続けて追加」なら同じイベントで入力欄を空にして開き直す（地図の位置はそのまま）
  const next = e.submitter?.id === 'spot-save-next' && !spotEdit.spotId;
  if (next) openSpotEditor(ev.id);
  else closeSpotEditor();
  refresh();
  if (await save() && next) toast(`「${name}」を保存しました。続けて次のスポットを入力できます`);
});

// ---------- その他 UI ----------
$('btn-add-event').addEventListener('click', () => openEventDialog());
$('sb-open').addEventListener('click', () => document.body.classList.add('sb-open'));
$('sb-close').addEventListener('click', () => document.body.classList.remove('sb-open'));

for (const [id, key] of [['opt-labels', 'labels'], ['opt-hide-cleared', 'hideCleared']]) {
  $(id).checked = options[key];
  $(id).addEventListener('change', (e) => { options[key] = e.target.checked; store(LS.options, options); renderMap(); });
}

// ---------- 現在地 ----------
let locMarker = null;
let accCircle = null;

function showMyLocation(ll, accuracy) {
  if (locMarker) {
    locMarker.setLatLng(ll);
    accCircle.setLatLng(ll).setRadius(accuracy);
  } else {
    accCircle = L.circle(ll, { radius: accuracy, color: '#1976d2', weight: 1, fillOpacity: 0.08, interactive: false }).addTo(map);
    locMarker = L.circleMarker(ll, { radius: 8, color: '#fff', weight: 3, fillColor: '#1976d2', fillOpacity: 1 }).addTo(map);
  }
}

// 地図を表示している間は常に現在地を監視して、青い点を随時更新する（地図の表示位置は動かさない）。
// アプリを裏に回したり画面を閉じたりしている間は、電池節約のため監視を止める。
let trackId = null;
let lastPos = null;          // 最新の現在地 { lat, lng, accuracy, time }
let centerOnNextFix = false; // ◎ を押したがまだ現在地が無いとき、取れ次第そこへ移動する

function onPosition(p) {
  const { latitude: lat, longitude: lng, accuracy } = p.coords;
  lastPos = { lat, lng, accuracy, time: Date.now() };
  showMyLocation([lat, lng], accuracy);
  if (centerOnNextFix) {
    centerOnNextFix = false;
    map.setView([lat, lng], Math.max(map.getZoom(), 16));
  }
  if (options.proximity) {
    const n = checkProximity(lat, lng);
    const time = new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    setProxStatus(`監視中（精度 ±${Math.round(accuracy)}m・${time} 更新）${n ? `／${n} か所のサークル内` : ''}`);
  }
}

function onPositionError(err) {
  if (options.proximity) setProxStatus('現在地を取得できません: ' + err.message, true);
  if (centerOnNextFix) {
    centerOnNextFix = false;
    toast('現在地を取得できませんでした: ' + err.message, true);
  }
  // 位置情報の利用を拒否された場合は監視をやめる（◎ を押せば再度試す）
  if (err.code === err.PERMISSION_DENIED) stopTracking();
}

function startTracking() {
  if (!navigator.geolocation || trackId != null) return;
  trackId = navigator.geolocation.watchPosition(onPosition, onPositionError,
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 });
}

function stopTracking() {
  if (trackId != null) navigator.geolocation.clearWatch(trackId);
  trackId = null;
}

$('btn-locate').addEventListener('click', () => {
  if (!navigator.geolocation) { toast('このブラウザは位置情報に対応していません', true); return; }
  // 直近（30 秒以内）の現在地があればすぐ移動、無ければ取得でき次第移動
  if (lastPos && Date.now() - lastPos.time < 30000) {
    map.setView([lastPos.lat, lastPos.lng], Math.max(map.getZoom(), 16));
  } else {
    centerOnNextFix = true;
  }
  startTracking();
});

// ---------- 接近通知 ----------
// ON の間は現在地を監視し、表示中・未攻略のスポットの円に入ったら知らせる。
// 一度知らせたスポットは、円から出る（半径 + 20m より離れる）まで再通知しない。
const EXIT_MARGIN = 20;
let wakeLock = null;
let audioCtx = null;
const insideSpots = new Set();

function setProxStatus(text, isErr = false) {
  const s = $('prox-status');
  s.textContent = text;
  s.hidden = !text;
  s.classList.toggle('err', isErr);
}

function beep() {
  if (!audioCtx) return;
  const t = audioCtx.currentTime;
  for (const [i, f] of [880, 1320].entries()) {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = f;
    g.gain.setValueAtTime(0.25, t + i * 0.18);
    g.gain.exponentialRampToValueAtTime(0.001, t + i * 0.18 + 0.15);
    o.connect(g).connect(audioCtx.destination);
    o.start(t + i * 0.18);
    o.stop(t + i * 0.18 + 0.16);
  }
}

async function notifyEnter(hits) {
  const names = hits.map((h) => h.sp.name).join('、');
  // 画面上のバナー（タップで閉じる）
  const banner = $('prox-banner');
  banner.replaceChildren(el('b', {}, '📍 サークルに入りました'), el('div', {}, names));
  banner.hidden = false;
  beep();
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
  // スマホの通知欄（許可されている場合）
  if ('Notification' in window && Notification.permission === 'granted') {
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      const opts = { body: names, tag: 'spot-enter', renotify: true };
      if (reg) await reg.showNotification('サークルに入りました', opts);
      else new Notification('サークルに入りました', opts);
    } catch { /* 通知できない環境では画面表示だけ */ }
  }
}

// 点が多角形 [[lat, lng], ...] の内側か（駅エリアの境界は緯度経度平面で直線なので、この判定で厳密）
function pointInPolygon(lat, lng, poly) {
  let inside = false;
  for (let k = 0, m = poly.length, j = m - 1; k < m; j = k++) {
    const [y1, x1] = poly[k], [y2, x2] = poly[j];
    if ((y1 > lat) !== (y2 > lat) && lng < ((x2 - x1) * (lat - y1)) / (y2 - y1) + x1) inside = !inside;
  }
  return inside;
}

// 点から多角形の辺までの最短距離（m、近距離用の近似）
function distToPolygonM(lat, lng, poly) {
  const ky = 110540, kx = 111320 * Math.cos((lat * Math.PI) / 180);
  let best = Infinity;
  for (let k = 0, m = poly.length; k < m; k++) {
    const ax = (poly[k][1] - lng) * kx, ay = (poly[k][0] - lat) * ky;
    const b = poly[(k + 1) % m];
    const bx = (b[1] - lng) * kx, by = (b[0] - lat) * ky;
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

function checkProximity(lat, lng) {
  const here = L.latLng(lat, lng);
  const hits = [];
  const active = new Set();
  for (const ev of data.events) {
    if (!isVisible(ev)) continue;
    for (const sp of ev.spots) {
      if (isCleared(sp)) continue;
      // d: スポットの範囲の外側にどれだけ離れているか（m）。0 以下なら範囲内
      const d = sp.area
        ? (pointInPolygon(lat, lng, sp.area) ? 0 : distToPolygonM(lat, lng, sp.area))
        : here.distanceTo([sp.lat, sp.lng]) - sp.radius;
      if (d <= 0) {
        active.add(sp.id);
        if (!insideSpots.has(sp.id)) { insideSpots.add(sp.id); hits.push({ ev, sp }); }
      } else if (d <= EXIT_MARGIN && insideSpots.has(sp.id)) {
        active.add(sp.id); // 境界付近でのぶれでは「出た」扱いにしない
      }
    }
  }
  for (const id of [...insideSpots]) if (!active.has(id)) insideSpots.delete(id);
  if (hits.length) notifyEnter(hits);
  return active.size;
}

async function requestWakeLock() {
  // 画面が消えると位置の取得が止まるので、ON の間は画面を点けたままにする
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { wakeLock = null; }
}

function startProximity() {
  if (!navigator.geolocation) {
    setProxStatus('このブラウザは位置情報に対応していません', true);
    return false;
  }
  insideSpots.clear();
  setProxStatus('現在地を取得中…');
  startTracking();
  if (lastPos) onPosition({ coords: { latitude: lastPos.lat, longitude: lastPos.lng, accuracy: lastPos.accuracy } });
  requestWakeLock();
  return true;
}

function stopProximity() {
  // 現在地の監視自体は続ける（地図上の現在地表示のため）
  insideSpots.clear();
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  setProxStatus('');
}

$('opt-proximity').addEventListener('change', async (e) => {
  options.proximity = e.target.checked;
  store(LS.options, options);
  if (options.proximity) {
    // 音とスマホ通知の許可は、スイッチを押した操作のタイミングでしか取れない
    try { audioCtx ??= new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch { /* 音なし */ }
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
    startProximity();
  } else {
    stopProximity();
  }
});

$('prox-banner').addEventListener('click', () => ($('prox-banner').hidden = true));

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    startTracking();
    // 画面点灯の維持はタブを離れると自動で解除されるので取り直す
    if (options.proximity) requestWakeLock();
  } else {
    stopTracking();
  }
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

// ---------- アプリとしてインストール ----------
// Android / PC の Chrome・Edge: ブラウザがインストール可能と判断したらボタンを出す
// iPhone / iPad の Safari: 自動インストールの仕組みが無いので「ホーム画面に追加」の手順を出す
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
let installPrompt = null;

function updateInstallBox() {
  const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const showBtn = !!installPrompt;
  const showIos = isIos && !installPrompt;
  $('btn-install').hidden = !showBtn;
  $('ios-install').hidden = !showIos;
  // インストール済み（アプリとして起動中）や編集モードでは出さない
  $('install-box').hidden = editMode || isStandalone() || !(showBtn || showIos);
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  updateInstallBox();
});

$('btn-install').addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice.catch(() => null);
  installPrompt = null;
  updateInstallBox();
});

window.addEventListener('appinstalled', () => {
  installPrompt = null;
  updateInstallBox();
  toast('インストールしました。ホーム画面（アプリ一覧）から起動できます');
});

// ---------- 起動 ----------
async function init() {
  // ローカルサーバー（server.py）経由なら編集モード。?view を付けると閲覧モードで確認できる
  if (!new URLSearchParams(location.search).has('view')) {
    try {
      const r = await fetch('api/status', { cache: 'no-store' });
      const st = r.ok ? await r.json() : {};
      editMode = st.edit === true;
      yahooAvailable = editMode && st.yahoo === true;
    } catch { editMode = false; }
  }
  document.body.classList.toggle('editing', editMode);
  $('mode-badge').textContent = editMode ? '編集モード' : '閲覧モード';
  $('mode-badge').classList.toggle('edit', editMode);
  $('yahoo-credit').hidden = !yahooAvailable;
  if (editMode) refreshPublishState();

  try {
    const r = await fetch('data/events.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error(r.status);
    data = await r.json();
    data.events ??= [];
  } catch (e) {
    toast('データの読み込みに失敗しました', true);
  }

  const view = load(LS.view, null);
  const all = data.events.flatMap((e) => e.spots);
  if (view) map.setView([view.lat, view.lng], view.z);
  else if (all.length) map.fitBounds(L.latLngBounds(all.map((s) => [s.lat, s.lng])), { padding: [30, 30], maxZoom: 16 });
  else map.setView([35.681236, 139.767125], 13); // 東京駅

  refresh();

  updateInstallBox();
  $('app-version').textContent = 'ver. ' + APP_VERSION;
  $('opt-proximity').checked = !!options.proximity;
  if (options.proximity) startProximity();
  else startTracking();
}
init();
