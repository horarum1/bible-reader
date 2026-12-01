/* Reading Companion — offline reader for the Hebrew Bible and Greek NT. */
'use strict';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ------------------------------------------------------------ settings */
const DEFAULTS = {
  book: null, chapter: 1, fontSize: 26, layout: 'para', hebPar: 'mt', hideAccents: false, theme: 'auto',
  reader: false, thHeb: 50, thGrk: 25, glossMode: 'under', skipProper: true,
  interlinear: false, openLemmas: [],
  ilRows: { gloss: true, bsb: false, kjv: false, parse: false, lemma: false, freq: false },
  parBSB: true, parKJV: true, scroll: {},
};
const IL_LABELS = { gloss: 'Gloss', bsb: 'BSB', kjv: 'KJV (approx.)', parse: 'Parsing', lemma: 'Lemma', freq: 'Frequency' };
let S = loadSettings();
function loadSettings() {
  let s = {};
  try { s = JSON.parse(localStorage.getItem('rc-settings') || '{}'); } catch (e) { /* storage unavailable */ }
  return { ...DEFAULTS, ...s, ilRows: { ...DEFAULTS.ilRows, ...(s.ilRows || {}) } };
}
function saveSettings() { try { localStorage.setItem('rc-settings', JSON.stringify(S)); } catch (e) { /* ignore */ } }

/* ------------------------------------------------------------ IndexedDB: history + known */
const DB = {
  db: null, history: new Map(), known: new Set(),
  async open() {
    try {
      this.db = await new Promise((res, rej) => {
        const r = indexedDB.open('reading-companion', 1);
        r.onupgradeneeded = () => {
          const d = r.result;
          if (!d.objectStoreNames.contains('history')) d.createObjectStore('history', { keyPath: 'lemma' });
          if (!d.objectStoreNames.contains('known')) d.createObjectStore('known', { keyPath: 'lemma' });
        };
        r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
      });
      for (const h of await this.all('history')) this.history.set(h.lemma, h);
      for (const k of await this.all('known')) this.known.add(k.lemma);
    } catch (e) { console.warn('IndexedDB unavailable; history will not persist', e); this.db = null; }
  },
  all(store) {
    return new Promise((res, rej) => {
      const r = this.db.transaction(store).objectStore(store).getAll();
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
  },
  put(store, obj) { if (this.db) try { this.db.transaction(store, 'readwrite').objectStore(store).put(obj); } catch (e) { console.warn(e); } },
  del(store, key) { if (this.db) try { this.db.transaction(store, 'readwrite').objectStore(store).delete(key); } catch (e) { console.warn(e); } },
  clear(store) { if (this.db) try { this.db.transaction(store, 'readwrite').objectStore(store).clear(); } catch (e) { console.warn(e); } },
  lookup(lemma, ref) {
    const h = this.history.get(lemma) || { lemma, count: 0, last: null, first: null, lastAt: 0 };
    const prev = { count: h.count, last: h.last };
    h.count += 1; h.last = ref; h.lastAt = Date.now(); h.first = h.first || ref;
    this.history.set(lemma, h); this.put('history', h);
    return prev;
  },
  setPinned(lemma, on) {
    const h = this.history.get(lemma);
    if (!h) return;
    h.pinned = on; this.put('history', h);
  },
  forget(lemma) { this.history.delete(lemma); this.del('history', lemma); },
  setKnown(lemma, on) {
    if (on) { this.known.add(lemma); this.put('known', { lemma, at: Date.now() }); }
    else { this.known.delete(lemma); this.del('known', lemma); }
  },
};

/* ------------------------------------------------------------ data */
const D = { index: null, lemmas: null, books: {}, lex: {} };
async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.json();
}
async function loadBook(id) {
  if (!D.books[id]) {
    const meta = D.index.books.find(b => b.id === id);
    D.books[id] = await getJSON('data/' + meta.file);
  }
  return D.books[id];
}
async function loadLex(name) {
  if (!D.lex[name]) D.lex[name] = await getJSON(`data/lex/${name}.json`);
  return D.lex[name];
}

/* ------------------------------------------------------------ helpers */
const ACCENTS = /[֑-֯׀]/g;
const showText = (t, lang) => (lang === 'he' && S.hideAccents) ? t.replace(ACCENTS, '') : t;
const lemmaOf = k => (D.lemmas && D.lemmas[k]) || { w: '', g: '', f: 0 };
const langOfKey = k => k[0] === 'G' ? 'gr' : 'he';
const corpusName = k => k[0] === 'G' ? 'NT' : k[0] === 'A' ? 'Aramaic OT' : 'Hebrew OT';
const threshold = k => k[0] === 'G' ? S.thGrk : S.thHeb;
const isProper = w => /^(pn|gent)\b/.test(w.p || '');
function belowThreshold(w) {
  if (DB.known.has(w.l)) return false;
  if (S.skipProper && isProper(w)) return false;
  return lemmaOf(w.l).f < threshold(w.l);
}
function isRare(w) { return S.reader && belowThreshold(w); }
/* Blue lookup tint: a word you have looked up, if it is rarer than your Reader's-mode
   threshold (whether or not Reader's mode is on) or you chose "Remember this lookup".
   Words marked as known are never tinted. */
function isTinted(w) {
  const h = DB.history.get(w.l);
  if (!h || DB.known.has(w.l)) return false;
  return !!h.pinned || belowThreshold(w);
}
function refreshTint(l) {
  for (const el of $$(`.w[data-l="${l}"]`)) {
    const [vi, wi] = el.dataset.i.split(':').map(Number);
    el.classList.toggle('seen', isTinted(CUR.verses[vi].w[wi]));
  }
}
function bookName(id) { return (D.index.books.find(b => b.id === id) || {}).name || id; }
function refStr(bid, c, v) { return `${bookName(bid)} ${c}:${v}`; }

/* ------------------------------------------------------------ rendering */
let CUR = null;          // current book object
let tappedIdx = null;    // "verse:word" of the word whose details popup is open
const OPEN = new Set(S.openLemmas || []);  // lemmas whose interlinear rows are shown (tap to toggle)
function saveOpen() { S.openLemmas = [...OPEN]; saveSettings(); }

function wordHTML(w, vi, wi, lang) {
  const id = `${vi}:${wi}`;
  const rare = isRare(w);
  const cls = ['w'];
  if (rare) cls.push('rare');
  if (isTinted(w)) cls.push('seen');
  if (tappedIdx === id) cls.push('tapped');
  if (OPEN.has(w.l)) cls.push('open');
  const after = w.a || '';
  let punct = after.replace(/\s+/g, '');
  if (lang === 'he' && S.hideAccents) punct = punct.replace(ACCENTS, '');
  const space = /\s/.test(after) || /[׃׀]/.test(after) ? ' ' : '';
  const text = esc(showText(w.t, lang) + punct);

  const rows = [];
  const il = S.interlinear || OPEN.has(w.l);
  if (il) {
    const L = lemmaOf(w.l);
    for (const [k, on] of Object.entries(S.ilRows)) {
      if (!on) continue;
      if (k === 'gloss') rows.push(`<span class="ir gloss">${esc(w.g || ' ')}</span>`);
      if (k === 'bsb') rows.push(`<span class="ir bsb">${esc(w.b || ' ')}</span>`);
      if (k === 'kjv') rows.push(`<span class="ir kjv">${esc(w.k || ' ')}</span>`);
      if (k === 'parse') rows.push(`<span class="ir parse">${esc(w.p || ' ')}</span>`);
      if (k === 'lemma') rows.push(`<span class="ir lemma ${lang}">${esc(showText(L.w, lang) || ' ')}</span>`);
      if (k === 'freq') rows.push(`<span class="ir freq">${L.f ? L.f + '×' : ' '}</span>`);
    }
  } else if (rare && S.glossMode === 'under') {
    rows.push(`<span class="ir rg">${esc(w.g || lemmaOf(w.l).g)}</span>`);
  }
  if (rows.length) {
    cls.push('stack');
    return `<span class="${cls.join(' ')}" data-i="${id}" data-l="${w.l}"><span class="t">${text}</span>${rows.join('')}</span>${space}`;
  }
  return `<span class="${cls.join(' ')}" data-i="${id}" data-l="${w.l}">${text}</span>${space}`;
}

function render() {
  const book = CUR;
  const lang = book.lang;
  const ch = S.chapter;
  const verses = book.verses.map((v, i) => [v, i]).filter(([v]) => v.c === ch);
  const out = [`<h2 class="chapter-title">${esc(book.name)} ${ch}</h2>`];
  const vn = (v, vi) => `<span class="vn" data-v="${vi}" role="button" aria-label="Verse ${v.v}: show English">${v.v}</span>`;
  const pmHTML = v => v.pm === 'P' ? '<span class="pmark">פ</span>' : v.pm === 'S' ? '<span class="pmark">ס</span>' : '';
  if (S.layout === 'verse') {
    for (const [v, vi] of verses) {
      out.push(`<div class="vline">${vn(v, vi)}${v.w.map((w, wi) => wordHTML(w, vi, wi, lang)).join('')}${pmHTML(v)}</div>`);
    }
  } else {
    let para = [];
    const flush = () => { if (para.length) out.push(`<p>${para.join('')}</p>`); para = []; };
    const bsbPars = lang === 'he' && S.hebPar === 'bsb';
    for (const [v, vi] of verses) {
      if (bsbPars && v.bp) flush();
      v.w.forEach((w, wi) => {
        if (w.pb) flush();
        if (wi === 0) para.push(vn(v, vi));
        para.push(wordHTML(w, vi, wi, lang));
      });
      if (v.pm === 'P') { para.push(pmHTML(v)); if (!bsbPars) flush(); }
      else if (v.pm === 'S') { para.push(pmHTML(v) + (bsbPars ? '' : '<span class="setumah"></span>')); }
    }
    flush();
  }
  const text = $('#text');
  text.innerHTML = `<div class="passage ${lang}" lang="${lang === 'he' ? 'hbo' : 'grc'}">${out.join('')}</div>`;
}

function rerenderKeepScroll() {
  const t = $('#text'); const y = t.scrollTop; render(); t.scrollTop = y;
}

/* ------------------------------------------------------------ navigation */
async function go(bookId, chapter, { scrollTop = 0 } = {}) {
  closePop();
  const book = await loadBook(bookId);
  CUR = book;
  S.book = bookId; S.chapter = Math.max(1, Math.min(chapter, book.chapters));
  saveSettings();
  tappedIdx = null;
  fillChapterSelect();
  $('#book').value = bookId;
  $('#chapter').value = String(S.chapter);
  render();
  $('#text').scrollTop = scrollTop;
}
function fillBookSelect() {
  const opts = bs => bs.map(b => `<option value="${b.id}">${esc(b.name)}</option>`).join('');
  const ot = D.index.books.filter(b => b.lang === 'he'), nt = D.index.books.filter(b => b.lang === 'gr');
  $('#book').innerHTML = (ot.length ? `<optgroup label="Hebrew Bible">${opts(ot)}</optgroup>` : '') +
    (nt.length ? `<optgroup label="New Testament">${opts(nt)}</optgroup>` : '');
}
function fillChapterSelect() {
  const n = CUR.chapters;
  $('#chapter').innerHTML = Array.from({ length: n }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join('');
}
function step(dir) {
  const books = D.index.books;
  const bi = books.findIndex(b => b.id === S.book);
  let c = S.chapter + dir;
  if (c < 1) {
    if (bi > 0) { const pb = books[bi - 1]; return go(pb.id, pb.chapters); }
    return;
  }
  if (c > CUR.chapters) {
    if (bi < books.length - 1) return go(books[bi + 1].id, 1);
    return;
  }
  go(S.book, c);
}

/* ------------------------------------------------------------ lookups */
// A "lookup" is recorded the first time a given word instance is opened (tap or hold);
// prevLookup keeps what the history said before that, for the details popup.
const counted = new Set();
const prevLookup = new Map();
function recordLookup(el) {
  const [vi] = el.dataset.i.split(':').map(Number);
  const v = CUR.verses[vi];
  const l = el.dataset.l;
  const key = `${CUR.id}:${el.dataset.i}`;
  if (counted.has(key)) return;
  counted.add(key);
  prevLookup.set(l, DB.lookup(l, refStr(CUR.id, v.c, v.v)));
  refreshTint(l);
}

/* Tap: toggle the interlinear rows for this lemma everywhere. */
function toggleLemma(el) {
  const l = el.dataset.l;
  closePop();
  if (OPEN.has(l)) OPEN.delete(l);
  else { OPEN.add(l); recordLookup(el); }
  saveOpen();
  const id = el.dataset.i;
  const t = $('#text');
  const before = el.getBoundingClientRect().top;
  render();
  // keep the tapped word where it was on screen
  const again = $(`.w[data-i="${id}"]`);
  if (again) t.scrollTop += again.getBoundingClientRect().top - before;
}

/* ------------------------------------------------------------ word details popup (press and hold) */
function openWord(el) {
  const [vi, wi] = el.dataset.i.split(':').map(Number);
  const v = CUR.verses[vi];
  const w = v.w[wi];
  const lang = CUR.lang;
  const L = lemmaOf(w.l);

  recordLookup(el);
  const h = DB.history.get(w.l);
  const prev = prevLookup.get(w.l) || { count: h.count - 1, last: h.last };

  $$('.w.tapped').forEach(x => x.classList.remove('tapped'));
  el.classList.add('tapped');
  tappedIdx = el.dataset.i;

  const known = DB.known.has(w.l);
  const morphs = (w.m || []).filter(m => m[0] || m[2]);
  const pop = $('#pop');
  pop.innerHTML = `
    <div class="hw" dir="ltr"><bdi class="form ${lang}">${esc(showText(w.t, lang))}</bdi>
      <bdi class="lem ${lang}">${esc(L.w)}</bdi>
      <span class="muted">${esc(w.l)}</span></div>
    <dl>
      <dt>Gloss</dt><dd>${esc(L.g || '—')}</dd>
      ${w.g ? `<dt>Here</dt><dd>${esc(w.g)}</dd>` : ''}
      <dt>Parsing</dt><dd>${esc(w.p || '—')}</dd>
      ${w.b ? `<dt>BSB</dt><dd>${esc(w.b)}</dd>` : ''}
      ${w.k ? `<dt>KJV</dt><dd>${esc(w.k)} <span class="muted">(approx.)</span></dd>` : ''}
      <dt>Frequency</dt><dd>${L.f}× in ${corpusName(w.l)}</dd>
    </dl>
    ${morphs.length > 1 ? `<div class="morphs">${morphs.map(m =>
      `<div dir="ltr"><bdi class="he" dir="rtl">${esc(showText(m[0], 'he') || '∅')}</bdi> · ${esc(m[3])} · ${esc(m[2])} · <a href="#" data-lex="${m[1]}"><bdi class="he" dir="rtl">${esc(lemmaOf(m[1]).w || m[1])}</bdi></a> <span class="muted">${lemmaOf(m[1]).f}×</span></div>`).join('')}</div>` : ''}
    <div class="hist">${h.count <= 1 || !prev.last ? 'First lookup of this word.' : `Looked up ${h.count}× · before this at ${esc(prev.last)}`}</div>
    <div class="actions">
      <button class="btn" data-act="lex">Lexicon</button>
      ${lang === 'gr' ? `<a class="btn" href="https://logeion.uchicago.edu/${encodeURIComponent(L.w)}" target="_blank" rel="noopener">LSJ (Logeion, online)</a>` : ''}
      <button class="btn" data-act="known" title="${known ? 'Reader’s mode will highlight this word again' : 'Reader’s mode will stop highlighting this word everywhere'}">${known ? 'Highlight this word again' : 'I know this word'}</button>
      <button class="btn" data-act="close">Close</button>
    </div>
    <div class="actions">
      ${!known && !h.pinned && !belowThreshold(w) ? '<button class="btn" data-act="remember">Remember this lookup</button>' : ''}
      <button class="btn" data-act="forget">Forget this lookup</button>
    </div>
    <p class="muted">${tintNote(w, h, known)}</p>`;
  pop.dataset.l = w.l;
  pop.hidden = false;
  placePop(pop, el);
}
function tintNote(w, h, known) {
  if (known) return 'You marked this word as known: Reader’s mode won’t highlight it and it isn’t tinted blue.';
  if (h.pinned) return 'Remembered: this word is tinted blue wherever it appears. “Forget this lookup” clears it.';
  if (belowThreshold(w)) return `Rarer than your ${threshold(w.l)}× threshold, so it is now tinted blue wherever it appears. “Forget this lookup” clears it.`;
  return `Common word (${threshold(w.l)}× or more), so it isn’t tinted. “Remember this lookup” tints it anyway.`;
}
function placePop(pop, el) {
  const r = el.getBoundingClientRect();
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  const vw = window.innerWidth, vh = window.innerHeight;
  let left = Math.min(Math.max(8, r.left + r.width / 2 - pw / 2), vw - pw - 8);
  let top = r.bottom + 8;
  if (top + ph > vh - 8) top = Math.max(8, r.top - ph - 8);
  pop.style.left = left + 'px'; pop.style.top = top + 'px';
}
function closePop() { $('#pop').hidden = true; }

/* ------------------------------------------------------------ side panel (parallel / lexicon / lists) */
function openSide(title, html) {
  $('#sideTitle').textContent = title;
  $('#sideBody').innerHTML = html;
  $('#side').hidden = false;
  $('#sideBody').scrollTop = 0;
}
function closeSide() { $('#side').hidden = true; $$('.vn.active').forEach(x => x.classList.remove('active')); }

function openParallel(vi) {
  const v = CUR.verses[vi];
  $$('.vn.active').forEach(x => x.classList.remove('active'));
  $(`.vn[data-v="${vi}"]`)?.classList.add('active');
  const refs = v.e || [`${v.c}:${v.v}`];
  const note = v.e ? `<p class="muted">English versification: ${esc(CUR.name)} ${refs.join(', ')}</p>` : '';
  let html = `<div class="par">${note}`;
  if (S.parBSB) html += '<h4>BSB</h4>' + refs.map(r => `<p><span class="eref">${r}</span>${esc((CUR.eng[r] || [''])[0])}</p>`).join('');
  if (S.parKJV) html += '<h4>KJV</h4>' + refs.map(r => `<p><span class="eref">${r}</span>${(CUR.eng[r] || ['', ''])[1]}</p>`).join('');
  if (!S.parBSB && !S.parKJV) html += '<p class="muted">Turn on BSB or KJV in Settings.</p>';
  openSide(`${CUR.name} ${v.c}:${v.v}`, html + '</div>');
}

async function openLexicon(key, tab) {
  closePop();
  const L = lemmaOf(key);
  const lang = langOfKey(key);
  openSide(`${L.w} · ${key}`, '<p class="loading">Loading lexicon…</p>');
  let body = '';
  let tabs = '';
  if (lang === 'he') {
    const bdb = await loadLex('bdb');
    const ids = L.bdb || [];
    body = ids.length ? ids.map(id => `<div>${bdb[id] || ''}</div>`).join('<hr>') : '<p class="muted">No BDB entry is linked to this lemma.</p>';
    tabs = '<span class="muted">Brown–Driver–Briggs</span>';
  } else {
    tab = tab || 'abbott';
    const lex = await loadLex(tab);
    body = lex[key] || `<p class="muted">No ${tab === 'abbott' ? 'Abbott-Smith' : "Thayer's"} entry for ${esc(key)}.</p>`;
    const b = (t, label) => `<button class="btn" data-tab="${t}" aria-pressed="${tab === t}">${label}</button>`;
    tabs = b('abbott', 'Abbott-Smith') + b('thayer', "Thayer's") +
      `<a class="btn" href="https://logeion.uchicago.edu/${encodeURIComponent(L.w)}" target="_blank" rel="noopener">LSJ ↗</a>`;
  }
  openSide(`${L.w} · ${key}`, `<div class="lex" data-key="${key}"><div class="tabs">${tabs}</div>
    <p><b class="${lang === 'he' ? 'he' : ''}">${esc(L.w)}</b> — ${esc(L.g)} · ${L.f}× in ${corpusName(key)}</p>${body}</div>`);
}

function openKnownList() {
  const items = [...DB.known].sort().map(k => {
    const L = lemmaOf(k);
    return `<li><span class="${langOfKey(k) === 'he' ? 'he' : ''}">${esc(L.w)}</span> ${esc(L.g)} <a href="#" data-unknow="${k}">unmark</a></li>`;
  });
  openSide('Known words', items.length ? `<ul class="known-list lex">${items.join('')}</ul>` : '<p class="muted">No words marked as known yet. Tap a word and choose “Mark as known”.</p>');
  $('#settings').hidden = true;
  closeMenus();
}

/* ------------------------------------------------------------ export / import */
function exportData() {
  const data = {
    app: 'reading-companion', version: 1, exported: new Date().toISOString(),
    history: [...DB.history.values()], known: [...DB.known],
  };
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `reading-companion-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
async function importData(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'reading-companion') throw new Error('Not a Reading Companion export');
    let n = 0;
    for (const h of data.history || []) {
      if (!h.lemma) continue;
      const cur = DB.history.get(h.lemma);
      const merged = cur ? { ...cur, count: Math.max(cur.count, h.count || 0),
        ...(h.lastAt > cur.lastAt ? { last: h.last, lastAt: h.lastAt } : {}) } : h;
      DB.history.set(h.lemma, merged); DB.put('history', merged); n++;
    }
    for (const k of data.known || []) DB.setKnown(k, true);
    alert(`Imported ${n} history entries and ${(data.known || []).length} known words.`);
    rerenderKeepScroll(); updateStats();
  } catch (e) { alert('Import failed: ' + e.message); }
}
function updateStats() {
  $('#historyStats').textContent = `${DB.history.size} lemmas looked up · ${DB.known.size} marked as known`;
}

/* ------------------------------------------------------------ settings UI */
const TH_OPTS = [10, 25, 50, 100, 200];
function bindSettings() {
  const fs = $('#fontSize');
  fs.value = S.fontSize; $('#fontSizeOut').textContent = S.fontSize + 'px';
  fs.oninput = () => { S.fontSize = +fs.value; $('#fontSizeOut').textContent = fs.value + 'px'; applyVisual(); saveSettings(); };

  $$('input[name="layout"]').forEach(r => { r.checked = r.value === S.layout; r.onchange = () => { S.layout = r.value; saveSettings(); rerenderKeepScroll(); }; });
  $$('input[name="hebPar"]').forEach(r => { r.checked = r.value === S.hebPar; r.onchange = () => { S.hebPar = r.value; saveSettings(); rerenderKeepScroll(); }; });
  $$('input[name="glossMode"]').forEach(r => { r.checked = r.value === S.glossMode; r.onchange = () => { S.glossMode = r.value; saveSettings(); rerenderKeepScroll(); }; });
  const setFont = n => {
    S.fontSize = Math.max(16, Math.min(48, n)); fs.value = S.fontSize;
    $('#fontSizeOut').textContent = S.fontSize + 'px'; applyVisual(); saveSettings();
  };
  $('#fontDown').onclick = () => setFont(S.fontSize - 2);
  $('#fontUp').onclick = () => setFont(S.fontSize + 2);
  $('#closeAll').onclick = () => { OPEN.clear(); saveOpen(); rerenderKeepScroll(); closeMenus(); };

  const chk = (id, key, after) => { const el = $('#' + id); el.checked = !!S[key]; el.onchange = () => { S[key] = el.checked; saveSettings(); (after || rerenderKeepScroll)(); }; };
  chk('hideAccents', 'hideAccents');
  chk('skipProper', 'skipProper');
  chk('parBSB', 'parBSB', () => {});
  chk('parKJV', 'parKJV', () => {});

  $('#theme').value = S.theme;
  $('#theme').onchange = () => { S.theme = $('#theme').value; saveSettings(); applyVisual(); };

  for (const [sel, inp, key] of [['#thHeb', '#thHebCustom', 'thHeb'], ['#thGrk', '#thGrkCustom', 'thGrk']]) {
    const s = $(sel), c = $(inp);
    s.innerHTML = TH_OPTS.map(n => `<option value="${n}">${n}×</option>`).join('') + '<option value="custom">Custom…</option>';
    const isPreset = TH_OPTS.includes(S[key]);
    s.value = isPreset ? String(S[key]) : 'custom';
    c.hidden = isPreset; c.value = S[key];
    s.onchange = () => {
      if (s.value === 'custom') { c.hidden = false; c.focus(); return; }
      c.hidden = true; S[key] = +s.value; saveSettings(); rerenderKeepScroll();
    };
    c.onchange = () => { const n = Math.max(1, parseInt(c.value, 10) || 1); S[key] = n; c.value = n; saveSettings(); rerenderKeepScroll(); };
  }

  $('#ilRows').innerHTML = Object.keys(IL_LABELS).map(k =>
    `<label><input type="checkbox" data-row="${k}" ${S.ilRows[k] ? 'checked' : ''}> ${IL_LABELS[k]}</label>`).join('');
  $$('#ilRows input').forEach(el => el.onchange = () => { S.ilRows[el.dataset.row] = el.checked; saveSettings(); rerenderKeepScroll(); });

  $('#exportBtn').onclick = exportData;
  $('#importFile').onchange = e => { if (e.target.files[0]) importData(e.target.files[0]); e.target.value = ''; };
  $('#clearHistory').onclick = () => {
    if (!confirm('Clear the whole lookup history? (Known words are kept.) Consider exporting first.')) return;
    DB.history.clear(); DB.clear('history'); updateStats(); rerenderKeepScroll();
  };
  $('#knownList').onclick = openKnownList;
}
function applyVisual() {
  document.documentElement.style.setProperty('--fs', S.fontSize + 'px');
  if (S.theme === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.dataset.theme = S.theme;
  $('#readerToggle').setAttribute('aria-pressed', S.reader);
  $('#ilToggle').setAttribute('aria-pressed', S.interlinear);
}

/* ------------------------------------------------------------ events */
function bindEvents() {
  $('#book').onchange = () => go($('#book').value, 1);
  $('#chapter').onchange = () => go(S.book, +$('#chapter').value);
  $('#prev').onclick = () => step(-1);
  $('#next').onclick = () => step(1);
  $('#readerToggle').onclick = () => { S.reader = !S.reader; saveSettings(); applyVisual(); rerenderKeepScroll(); };
  $('#ilToggle').onclick = () => { S.interlinear = !S.interlinear; tappedIdx = null; saveSettings(); applyVisual(); rerenderKeepScroll(); };
  $('#settingsBtn').onclick = () => { updateStats(); updateOffline(); $('#settings').hidden = false; };
  $('#settings').onclick = e => { if (e.target.id === 'settings') $('#settings').hidden = true; };
  $$('[data-close]').forEach(b => b.onclick = () => b.dataset.close === 'side' ? closeSide() : ($('#' + b.dataset.close).hidden = true));

  // Tap a word: toggle its lemma's interlinear rows (or, when every word already
  // shows them, open details). Press and hold: open the details popup.
  let holdTimer = null, held = false, downAt = null;
  const text = $('#text');
  text.addEventListener('pointerdown', e => {
    const w = e.target.closest('.w');
    held = false;
    if (!w) return;
    downAt = [e.clientX, e.clientY];
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => { held = true; openWord(w); }, 480);
  });
  const cancelHold = e => {
    if (e && e.type === 'pointermove' && downAt &&
        Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) < 10) return;
    clearTimeout(holdTimer);
  };
  ['pointerup', 'pointercancel', 'pointermove'].forEach(t => text.addEventListener(t, cancelHold));
  text.addEventListener('contextmenu', e => { if (e.target.closest('.w')) e.preventDefault(); });
  text.addEventListener('click', e => {
    const w = e.target.closest('.w');
    if (w) {
      if (held) { held = false; return; }   // the hold already opened details
      if (S.interlinear) openWord(w); else toggleLemma(w);
      return;
    }
    const vn = e.target.closest('.vn');
    if (vn) { closePop(); openParallel(+vn.dataset.v); return; }
    closePop();
  });

  // ▾ menus next to Reader / Interlinear
  $$('[data-menu]').forEach(b => b.onclick = e => {
    e.stopPropagation();
    const m = $('#' + b.dataset.menu);
    const wasOpen = !m.hidden;
    closeMenus();
    if (wasOpen) return;
    m.hidden = false; b.setAttribute('aria-expanded', 'true');
    const r = b.getBoundingClientRect();
    m.style.top = (r.bottom + 6) + 'px';
    m.style.left = Math.max(8, Math.min(r.right - m.offsetWidth, window.innerWidth - m.offsetWidth - 8)) + 'px';
  });
  document.addEventListener('click', e => { if (!e.target.closest('.menu, [data-menu]')) closeMenus(); });
  $('#text').addEventListener('scroll', () => { closePop(); rememberScroll(); }, { passive: true });

  $('#pop').addEventListener('click', e => {
    const key = $('#pop').dataset.l;
    const lexA = e.target.closest('[data-lex]');
    if (lexA) { e.preventDefault(); openLexicon(lexA.dataset.lex); return; }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'close') closePop();
    if (act === 'lex') openLexicon(key);
    if (act === 'known') {
      DB.setKnown(key, !DB.known.has(key));
      closePop(); rerenderKeepScroll();
    }
    if (act === 'remember') { DB.setPinned(key, true); refreshTint(key); closePop(); }
    if (act === 'forget') {
      DB.forget(key); prevLookup.delete(key);
      for (const k of [...counted]) if (k.startsWith(CUR.id + ':')) counted.delete(k);
      refreshTint(key); closePop();
    }
  });

  $('#sideBody').addEventListener('click', e => {
    const t = e.target.closest('[data-tab]');
    if (t) { openLexicon(t.closest('.lex').dataset.key, t.dataset.tab); return; }
    const u = e.target.closest('[data-unknow]');
    if (u) { e.preventDefault(); DB.setKnown(u.dataset.unknow, false); openKnownList(); rerenderKeepScroll(); return; }
    const ref = e.target.closest('a.ref[data-r]');
    if (ref) { e.preventDefault(); jumpOsis(ref.dataset.r); }
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') { closePop(); closeSide(); closeMenus(); $('#settings').hidden = true; }
    if (e.target.matches('input, select')) return;
    if (e.key === 'ArrowLeft') step(CUR.lang === 'he' ? 1 : -1);
    if (e.key === 'ArrowRight') step(CUR.lang === 'he' ? -1 : 1);
  });
  window.addEventListener('resize', closePop);
}

function closeMenus() {
  $$('.menu').forEach(m => m.hidden = true);
  $$('[data-menu]').forEach(b => b.setAttribute('aria-expanded', 'false'));
}

const OSIS2ID = { Gen: 'GEN', Exod: 'EXO', Lev: 'LEV', Num: 'NUM', Deut: 'DEU', Josh: 'JOS', Judg: 'JDG', Ruth: 'RUT', '1Sam': '1SA', '2Sam': '2SA', '1Kgs': '1KI', '2Kgs': '2KI', '1Chr': '1CH', '2Chr': '2CH', Ezra: 'EZR', Neh: 'NEH', Esth: 'EST', Job: 'JOB', Ps: 'PSA', Prov: 'PRO', Eccl: 'ECC', Song: 'SNG', Isa: 'ISA', Jer: 'JER', Lam: 'LAM', Ezek: 'EZK', Dan: 'DAN', Hos: 'HOS', Joel: 'JOL', Amos: 'AMO', Obad: 'OBA', Jonah: 'JON', Mic: 'MIC', Nah: 'NAM', Hab: 'HAB', Zeph: 'ZEP', Hag: 'HAG', Zech: 'ZEC', Mal: 'MAL', Matt: 'MAT', Mark: 'MRK', Luke: 'LUK', John: 'JHN', Acts: 'ACT', Rom: 'ROM', '1Cor': '1CO', '2Cor': '2CO', Gal: 'GAL', Eph: 'EPH', Phil: 'PHP', Col: 'COL', '1Thess': '1TH', '2Thess': '2TH', '1Tim': '1TI', '2Tim': '2TI', Titus: 'TIT', Phlm: 'PHM', Heb: 'HEB', Jas: 'JAS', '1Pet': '1PE', '2Pet': '2PE', '1John': '1JN', '2John': '2JN', '3John': '3JN', Jude: 'JUD', Rev: 'REV' };
async function jumpOsis(r) {
  const [b, c, v] = r.split('.');
  const id = OSIS2ID[b];
  if (!id || !D.index.books.some(x => x.id === id)) { alert(`${r.replace(/\./g, ' ')} is not in this build yet.`); return; }
  await go(id, +c || 1);
  const vi = CUR.verses.findIndex(x => x.c === +c && x.v === +v);
  const el = $(`.vn[data-v="${vi}"]`);
  if (el) { el.scrollIntoView({ block: 'center' }); el.classList.add('active'); }
}

let scrollTimer = null;
function rememberScroll() {
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => { S.scroll = { [`${S.book}.${S.chapter}`]: $('#text').scrollTop }; saveSettings(); }, 400);
}

/* ------------------------------------------------------------ offline */
let OFFLINE = null;   // {done, failed, total} from the service worker
function showOffline() {
  const el = $('#offlineStatus');
  if (!OFFLINE) return;
  const { done, failed, total } = OFFLINE;
  if (done < total) el.textContent = `Downloading for offline use: ${done} of ${total} files…`;
  else if (failed) el.textContent = `Offline copy incomplete (${failed} files failed). It will retry next time you open the app online.`;
  else el.textContent = `Offline copy ready: every book and lexicon (${total} files) is on this device.`;
}
async function updateOffline() {
  const el = $('#offlineStatus');
  if (!('serviceWorker' in navigator) || !window.caches) { el.textContent = 'This browser does not support offline use.'; return; }
  try {
    let have = 0;
    for (const k of await caches.keys()) {
      const c = await caches.open(k);
      for (const f of D.index.files) if (await c.match('data/' + f)) have++;
    }
    OFFLINE = { done: Math.min(have, D.index.files.length), failed: 0, total: D.index.files.length };
    showOffline();
  } catch (e) { el.textContent = 'Offline status unavailable.'; }
}

/* ------------------------------------------------------------ start */
async function start() {
  applyVisual();
  $('#text').innerHTML = '<p class="loading">Loading…</p>';
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW', e));
    navigator.serviceWorker.addEventListener('message', e => {
      if (e.data?.type === 'progress') { OFFLINE = e.data; showOffline(); }
    });
    // download (or finish downloading) every book and lexicon for offline use
    navigator.serviceWorker.ready.then(reg => reg.active && reg.active.postMessage('download')).catch(() => {});
  }
  await DB.open();
  [D.index, D.lemmas] = await Promise.all([getJSON('data/index.json'), getJSON('data/lemmas.json')]);
  fillBookSelect();
  bindSettings();
  bindEvents();
  const first = D.index.books.some(b => b.id === S.book) ? S.book : D.index.books[0].id;
  await go(first, S.chapter || 1, { scrollTop: (S.scroll || {})[`${first}.${S.chapter}`] || 0 });
}
start().catch(e => { $('#text').innerHTML = `<p class="loading">Could not load: ${esc(e.message)}</p>`; console.error(e); });
