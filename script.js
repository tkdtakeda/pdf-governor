'use strict';

// ============================================================
// LIBRARY CHECK — graceful degradation
// ============================================================
(function checkLibs() {
  const miss = [];
  if (typeof pdfjsLib === 'undefined')  miss.push('PDF.js');
  if (typeof PDFLib   === 'undefined')  miss.push('PDF-lib');
  if (typeof Sortable === 'undefined')  miss.push('SortableJS');
  if (typeof Tesseract === 'undefined') miss.push('Tesseract.js');
  if (!miss.length) return;
  document.body.innerHTML = `
    <div class="lib-err">
      <i class="fa-solid fa-triangle-exclamation"></i>
      <h2>ライブラリの読み込みに失敗</h2>
      <p>以下のライブラリを読み込めませんでした：<br>
         <strong>${miss.join(' / ')}</strong><br><br>
         インターネット接続を確認してページを再読み込みしてください。</p>
    </div>`;
  throw new Error('Library missing: ' + miss.join(', '));
})();

// ============================================================
// PDF.JS SETUP
// ============================================================
pdfjsLib.GlobalWorkerOptions.workerSrc =
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

// cdnjsはディレクトリ内の動的ファイル取得(bcmap等)に非対応なため、jsdelivrを使用
const CMAP_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/cmaps/';
const CMAP_PACKED = true;
const STANDARD_FONT_DATA_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/standard_fonts/';

const { PDFDocument, degrees } = PDFLib;

// ============================================================
// CONSTANTS
// ============================================================
const FILE_COLORS = [
  '#3b82f6','#10b981','#f59e0b','#8b5cf6',
  '#ef4444','#06b6d4','#f97316','#84cc16',
  '#ec4899','#14b8a6','#6366f1','#a16207',
];
const THUMB_W       = 148;
const CARD_SIZE_MIN = 120;
const CARD_SIZE_MAX = 300;
const CARD_SIZE_DEF = 148;
const AREA_RATIO    = 1.35;

// テキスト層に有意なテキストが存在するとみなす最小文字数（空白除き）
const TEXT_LAYER_THRESHOLD = 10;

// ============================================================
// STATE
// ============================================================
const S = {
  files:    new Map(),  // fileId → {id,name,data,pageCount,color}
  jsDocs:   new Map(),  // fileId → pdfjsDocument (for rendering)
  ws:       [],         // [{id,fileId,pageIndex,rotation,thumbnail,pw,ph}]
  sel:      new Set(),  // selected item ids
  view:     'th',       // 'th' | 'li'
  cardSize: CARD_SIZE_DEF,
  sortable: null,
  colorIdx: 0,
  history:  [],
  histIdx:  -1,
};

let _uid = 0;
const uid = () => `i${++_uid}`;
const fid = () => `f${++_uid}`;
const g   = id => document.getElementById(id);

// ============================================================
// UNDO / REDO
// ============================================================
function saveState() {
  if (S.histIdx < S.history.length - 1) {
    S.history = S.history.slice(0, S.histIdx + 1);
  }
  S.history.push(S.ws.map(w => ({ ...w })));
  S.histIdx++;
  if (S.history.length > 50) {
    S.history.shift();
    S.histIdx--;
  }
  syncUI();
}

function undo() {
  if (S.histIdx > 0) {
    S.histIdx--;
    restoreState();
  }
}

function redo() {
  if (S.histIdx < S.history.length - 1) {
    S.histIdx++;
    restoreState();
  }
}

function restoreState() {
  S.ws = S.history[S.histIdx].map(w => ({ ...w }));
  const validIds = new Set(S.ws.map(w => w.id));
  S.sel = new Set([...S.sel].filter(id => validIds.has(id)));
  renderWorkspace();
  syncUI();
  updateStat();
  checkEmpty();
}

// ============================================================
// THUMBNAIL QUEUE — max 3 concurrent renders
// ============================================================
const thumbQ = (() => {
  const q = [];
  let run = 0;
  const MAX = 3;
  const next = () => {
    while (run < MAX && q.length) {
      const {fn, res, rej} = q.shift();
      run++;
      fn().then(v => { run--; res(v); next(); })
          .catch(e => { run--; rej(e); next(); });
    }
  };
  return fn => new Promise((res, rej) => { q.push({fn, res, rej}); next(); });
})();

// ============================================================
// FILE LOADING
// ============================================================
async function loadFiles(fileList) {
  const files = [...fileList].filter(f => {
    const ext = f.name.toLowerCase();
    return ext.endsWith('.pdf') || ext.endsWith('.jpg') || ext.endsWith('.jpeg') || ext.endsWith('.png');
  });
  if (!files.length) return;

  showProg(0, files.length);
  for (let i = 0; i < files.length; i++) {
    await loadOne(files[i]);
    showProg(i + 1, files.length);
  }
  hideProg();
  saveState();
  renderAll();
}

async function loadOne(file) {
  try {
    const ext = file.name.split('.').pop().toLowerCase();
    let data;
    let fileName = file.name;

    if (ext === 'jpg' || ext === 'jpeg' || ext === 'png') {
      const imgBuf = await file.arrayBuffer();
      const pdfDoc = await PDFDocument.create();
      let img;
      try {
        img = ext === 'png' ? await pdfDoc.embedPng(imgBuf) : await pdfDoc.embedJpg(imgBuf);
      } catch (e) {
        throw new Error('画像の解析に失敗しました');
      }
      const page = pdfDoc.addPage([img.width, img.height]);
      page.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
      const pdfBytes = await pdfDoc.save();
      data = new Uint8Array(pdfBytes);
      fileName = fileName.replace(/\.[^/.]+$/, "") + ".pdf";
    } else {
      const buf = await file.arrayBuffer();
      data = new Uint8Array(buf);
    }

    const jsDoc = await pdfjsLib.getDocument({
      data: data.slice(0),
      cMapUrl: CMAP_URL,
      cMapPacked: CMAP_PACKED,
      standardFontDataUrl: STANDARD_FONT_DATA_URL,
      useSystemFonts: true,
      fontExtraProperties: true
    }).promise;
    const n     = jsDoc.numPages;
    const id    = fid();
    const color = FILE_COLORS[S.colorIdx++ % FILE_COLORS.length];

    S.files.set(id,  { id, name: fileName, data, pageCount: n, color });
    S.jsDocs.set(id, jsDoc);

    for (let i = 0; i < n; i++) {
      const item = { id: uid(), fileId: id, pageIndex: i, rotation: 0, thumbnail: null, pw: 0, ph: 0, naturalPw: 0, naturalPh: 0 };
      S.ws.push(item);
      thumbQ(() => genThumb(item));
    }
  } catch (err) {
    console.error(err);
    alert(`「${file.name}」を読み込めませんでした。\n暗号化されたファイルや未対応の形式の可能性があります。`);
  }
}

async function removeFile(fileId) {
  S.ws = S.ws.filter(w => w.fileId !== fileId);
  S.sel.forEach(id => { if (!S.ws.find(w => w.id === id)) S.sel.delete(id); });
  saveState();
  renderAll();
}

// ============================================================
// THUMBNAIL GENERATION
// ============================================================
async function genThumb(item) {
  const jsDoc = S.jsDocs.get(item.fileId);
  if (!jsDoc) return;
  try {
    const page     = await jsDoc.getPage(item.pageIndex + 1);

    if (!item.naturalPw) {
      const naturalVp   = page.getViewport({ scale: 1 });
      item.naturalPw    = Math.round(naturalVp.width);
      item.naturalPh    = Math.round(naturalVp.height);
    }

    const totalRot = (page.rotate + item.rotation) % 360;
    const vp0      = page.getViewport({ scale: 1, rotation: totalRot });
    const dpr      = Math.min(window.devicePixelRatio || 1, 2);
    const targetW  = Math.round(S.cardSize * dpr);
    const sc       = targetW / vp0.width;
    const vp       = page.getViewport({ scale: sc, rotation: totalRot });
    item.pw = Math.round(vp0.width);
    item.ph = Math.round(vp0.height);

    const canvas   = document.createElement('canvas');
    canvas.width   = Math.round(vp.width);
    canvas.height  = Math.round(vp.height);
    await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
    item.thumbnail = canvas.toDataURL('image/jpeg', 0.88);
    patchThumbDOM(item);
  } catch { /* silent */ }
}

function patchThumbDOM(item) {
  const wrap = document.querySelector(`[data-id="${item.id}"]`);
  if (!wrap) return;
  const area = wrap.querySelector('.pc-area');
  if (!area) return;
  area.innerHTML = `<img class="ti" src="${item.thumbnail}" alt="">`;
  applyRot(area, item);
}

function applyRot(area, item) {
  if (!area) return;
  const w = item.naturalPw || item.pw || 210;
  const h = item.naturalPh || item.ph || 297;
  area.style.setProperty('--ar', `${w} / ${h}`);
}

// ============================================================
// CARD SIZE (thumbnail view)
// ============================================================
let _thumbResizeTimer = null;
let _lastThumbCardW   = CARD_SIZE_DEF;

function setCardSize(val) {
  S.cardSize = val;
  g('page-container').style.setProperty('--card-w', val + 'px');
  const sl = g('size-slider');
  if (sl && Number(sl.value) !== val) sl.value = val;

  clearTimeout(_thumbResizeTimer);
  _thumbResizeTimer = setTimeout(() => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (val * dpr > _lastThumbCardW * dpr * 1.25 && S.ws.length && S.view === 'th') {
      _lastThumbCardW = val;
      S.ws.forEach(item => thumbQ(() => genThumb(item)));
    }
  }, 500);
}

// ============================================================
// PAGE OPERATIONS
// ============================================================
function rotatePage(itemId, delta, save = true) {
  const item = S.ws.find(w => w.id === itemId);
  if (!item) return;
  item.rotation = ((item.rotation + delta) + 360) % 360;

  const wrap = document.querySelector(`[data-id="${itemId}"]`);
  if (wrap) {
    const rotEl = wrap.querySelector('.pr-rot');
    if (rotEl) rotEl.textContent = item.rotation ? `${item.rotation}°` : '−';

    const badge = wrap.querySelector('.pc-rot-badge');
    if (badge) {
      if (item.rotation !== 0) {
        badge.classList.add('visible');
        badge.innerHTML = `<i class="fa-solid fa-rotate"></i> ${item.rotation}°`;
      } else {
        badge.classList.remove('visible');
      }
    }

    const area = wrap.querySelector('.pc-area');
    if (area) {
      area.innerHTML = `<div class="ld"><i class="fa-solid fa-spinner"></i><span>読込中</span></div>`;
    }
  }

  item.thumbnail = null;
  thumbQ(() => genThumb(item));

  if (Viewer.isOpen && Viewer.currentId === itemId) Viewer.rerender();

  if (save) saveState();
}

function rotateSel(delta) { S.sel.forEach(id => rotatePage(id, delta, false)); saveState(); }

function delPage(itemId) {
  S.ws = S.ws.filter(w => w.id !== itemId);
  S.sel.delete(itemId);
  document.querySelector(`[data-id="${itemId}"]`)?.remove();
  reindex();
  saveState();
  syncUI();
}

function delSel() {
  [...S.sel].forEach(id => {
    S.ws = S.ws.filter(w => w.id !== id);
    document.querySelector(`[data-id="${id}"]`)?.remove();
  });
  S.sel.clear();
  reindex();
  saveState();
  syncUI();
}

function clearAll() {
  if (S.ws.length === 0) return;
  if (!confirm('読み込んだすべてのファイルとページを削除します。\nよろしいですか？')) return;
  
  S.files.clear();
  S.jsDocs.clear();
  S.ws = [];
  S.sel.clear();
  S.history = [];
  S.histIdx = -1;
  
  renderAll();
  updateStat();
}

function reindex() {
  document.querySelectorAll('[data-id]').forEach((el, i) => {
    const n = el.querySelector('.pc-num, .pr-num');
    if (n) n.textContent = i + 1;
  });
  checkEmpty();
  updateStat();
}

// ============================================================
// SELECTION
// ============================================================
function selPage(itemId, e) {
  if (e.ctrlKey || e.metaKey) {
    S.sel.has(itemId) ? S.sel.delete(itemId) : S.sel.add(itemId);
  } else if (e.shiftKey && S.sel.size > 0) {
    const ids = S.ws.map(w => w.id);
    const ci  = ids.indexOf(itemId);
    const li  = ids.indexOf([...S.sel].at(-1) ?? itemId);
    const [a, b] = [Math.min(ci, li), Math.max(ci, li)];
    ids.slice(a, b + 1).forEach(id => S.sel.add(id));
  } else {
    S.sel.clear();
    S.sel.add(itemId);
  }
  syncSelDOM();
  syncUI();
}

function selAll()  { S.ws.forEach(w => S.sel.add(w.id)); syncSelDOM(); syncUI(); }
function deselAll(){ S.sel.clear(); syncSelDOM(); syncUI(); }
function invSel()  {
  S.ws.forEach(w => S.sel.has(w.id) ? S.sel.delete(w.id) : S.sel.add(w.id));
  syncSelDOM(); syncUI();
}
function selFile(fileId) {
  S.ws.filter(w => w.fileId === fileId).forEach(w => S.sel.add(w.id));
  syncSelDOM(); syncUI();
}

function syncSelDOM() {
  document.querySelectorAll('[data-id]').forEach(el =>
    el.classList.toggle('sel', S.sel.has(el.dataset.id)));
  updateStat();
}

// ============================================================
// EXPORT (PDF-lib)
// ============================================================
async function exportItems(items, name) {
  if (!items.length) return;
  try {
    showProg(0, items.length, 'エクスポート準備中');
    const newDoc = await PDFDocument.create();

    const mTitle = g('meta-title')?.value.trim();
    const mAuthor = g('meta-author')?.value.trim();
    const mKeywords = g('meta-keywords')?.value.trim();
    if (mTitle) newDoc.setTitle(mTitle);
    if (mAuthor) newDoc.setAuthor(mAuthor);
    if (mKeywords) newDoc.setKeywords(mKeywords.split(',').map(k => k.trim()));

    const isEncrypted = g('meta-encrypt')?.checked;
    const pw = g('meta-pw')?.value;
    if (isEncrypted && pw) {
      alert("【お知らせ】現在使用しているライブラリ (pdf-lib) は、パスワード保護付きの保存に対応していません。エクスポートは続行されますがパスワードは付与されません。");
    }

    const isCompress = g('meta-compress')?.checked;
    const compQuality = parseFloat(g('compress-slider')?.value || "0.6");

    if (isCompress) {
      for (let i = 0; i < items.length; i++) {
        showProg(i + 1, items.length, '画像化・圧縮中');
        const item = items[i];
        const jsDoc = S.jsDocs.get(item.fileId);
        if (!jsDoc) continue;

        const page = await jsDoc.getPage(item.pageIndex + 1);
        const totalRot = (page.rotate + item.rotation) % 360;
        const vp = page.getViewport({ scale: 1.5, rotation: totalRot });

        const canvas = document.createElement('canvas');
        canvas.width = Math.round(vp.width);
        canvas.height = Math.round(vp.height);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;

        const imgDataUrl = canvas.toDataURL('image/jpeg', compQuality);
        const imgBytes = await fetch(imgDataUrl).then(res => res.arrayBuffer());
        const pdfImage = await newDoc.embedJpg(imgBytes);

        const origVp = page.getViewport({ scale: 1.0, rotation: totalRot });
        const pdfPage = newDoc.addPage([origVp.width, origVp.height]);
        pdfPage.drawImage(pdfImage, { x: 0, y: 0, width: origVp.width, height: origVp.height });
      }
    } else {
      const groups = new Map();
      items.forEach((item, i) => {
        if (!groups.has(item.fileId)) groups.set(item.fileId, []);
        groups.get(item.fileId).push({ item, i });
      });

      const slots = new Array(items.length);
      let done = 0;

      for (const [fid, group] of groups) {
        const f = S.files.get(fid);
        if (!f) continue;
        const srcDoc = await PDFDocument.load(f.data.slice(0));
        const idxs   = group.map(g => g.item.pageIndex);
        const copied = await newDoc.copyPages(srcDoc, idxs);
        group.forEach((g, k) => {
          slots[g.i] = { page: copied[k], rot: g.item.rotation };
          showProg(++done, items.length, 'エクスポート中');
        });
      }

      slots.forEach(({ page, rot }) => {
        if (rot) page.setRotation(degrees((page.getRotation().angle + rot) % 360));
        newDoc.addPage(page);
      });
    }

    showProg(items.length, items.length, 'ファイル構築中');
    const bytes = await newDoc.save();
    const a = document.createElement('a');
    a.href     = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  } catch (err) {
    alert('エクスポートエラー: ' + err.message);
  } finally {
    hideProg();
  }
}

function getExportName(items, isAll) {
  let defaultName = 'merged.pdf';
  if (items.length > 0) {
    const fileNames = [...new Set(items.map(w => {
      const f = S.files.get(w.fileId);
      return f ? f.name.replace(/\.pdf$/i, '') : null;
    }).filter(Boolean))];

    if (fileNames.length === 1) {
      defaultName = fileNames[0] + (isAll ? '_ALL.pdf' : '_selected.pdf');
    } else if (fileNames.length > 1) {
      let prefix = fileNames[0];
      for (let i = 1; i < fileNames.length; i++) {
        while (fileNames[i].indexOf(prefix) !== 0) {
          prefix = prefix.substring(0, prefix.length - 1);
          if (!prefix) break;
        }
      }
      if (prefix.length >= 2) {
        prefix = prefix.replace(/[_\-\s]+$/, '');
        defaultName = prefix + (isAll ? '_ALL.pdf' : '_selected.pdf');
      } else {
        defaultName = fileNames[0] + '_etc' + (isAll ? '_ALL.pdf' : '_selected.pdf');
      }
    }
  }
  const name = prompt('保存するファイル名を入力してください:', defaultName);
  return name ? (name.toLowerCase().endsWith('.pdf') ? name : name + '.pdf') : null;
}

const expSel = () => {
  const items = S.ws.filter(w => S.sel.has(w.id));
  const name = getExportName(items, false);
  if (name) exportItems(items, name);
};
const expAll = () => {
  const items = [...S.ws];
  const name = getExportName(items, true);
  if (name) exportItems(items, name);
};

// ============================================================
// HELPERS — テキスト層の有意性チェック
// ============================================================
/**
 * PDF.js getTextContent() の結果から有意なテキストがあるか判定する。
 * 空白・改行のみのページや画像化されたページは false を返す。
 */
async function pageHasText(page) {
  try {
    const tc = await page.getTextContent();
    const raw = tc.items.map(it => it.str).join('');
    return raw.replace(/\s+/g, '').length >= TEXT_LAYER_THRESHOLD;
  } catch {
    return false;
  }
}

/**
 * PDF.js getTextContent() の結果から読みやすいテキストを取得する。
 * 改行と空白を保持しながら連結する。
 */
async function extractPageText(page) {
  try {
    const tc = await page.getTextContent();
    const lines = [];
    let lastY = null;
    for (const item of tc.items) {
      if (!item.str) continue;
      const y = item.transform ? item.transform[5] : null;
      if (lastY !== null && Math.abs(y - lastY) > 2) {
        lines.push('\n');
      }
      lines.push(item.str);
      lastY = y;
    }
    return lines.join('').replace(/\n{3,}/g, '\n\n').trim();
  } catch {
    return '';
  }
}

// ============================================================
// SHARED OCR WORKER (Tesseract.js) — 遅延初期化・再利用
// ============================================================
const OCRWorker = (() => {
  let _w = null;
  async function get() {
    if (!_w) {
      _w = await Tesseract.createWorker('jpn+eng');
      // 日本語メイン・英数字サブの認識精度向上設定
      await _w.setParameters({
        preserve_interword_spaces: '1',   // 単語間スペースを保持
        tessedit_pageseg_mode: '3',       // PSM_AUTO: 全自動レイアウト解析
      });
    }
    return _w;
  }
  return { get };
})();

// ============================================================
// PAGE VIEWER (lightbox)
// ============================================================
const Viewer = (() => {
  let _open           = false;
  let _items          = [];
  let _idx            = 0;
  let _token          = 0;
  let _currentId      = null;
  let _currentTab     = 'render';   // 'render' | 'text'
  let _textCache      = new Map();  // itemId → { text, source:'text' }
  let _resizeObs      = null;
  let _resizeTimer    = null;

  // ── DOM wiring ──────────────────────────────────────────
  function buildDOM() {
    g('viewer-overlay').addEventListener('click', e => {
      if (e.target === g('viewer-overlay')) close();
    });
    g('vhd-close').addEventListener('click', close);
    g('vnav-prev').addEventListener('click', () => navigate(-1));
    g('vnav-next').addEventListener('click', () => navigate(1));
    g('vhd-rot-l').addEventListener('click', () => {
      if (_items[_idx]) rotatePage(_items[_idx].id, -90);
    });
    g('vhd-rot-r').addEventListener('click', () => {
      if (_items[_idx]) rotatePage(_items[_idx].id, 90);
    });
    g('vhd-props').addEventListener('click', () => {
      if (_items[_idx]) DocProps.open(_items[_idx].fileId);
    });
    // ヘッダーOCRボタン → OCRモーダルを起動（選択ページ全体向け）
    g('vhd-ocr').addEventListener('click', () => {
      if (_items[_idx]) OCR.runForItem(_items[_idx]);
    });

    // タブ切り替え
    g('vtab-render').addEventListener('click', () => switchTab('render'));
    g('vtab-text').addEventListener('click',   () => switchTab('text'));

    // コピーボタン
    g('viewer-text-copy-btn').addEventListener('click', async () => {
      const ta = g('viewer-text-area');
      if (!ta?.value) return;
      try {
        await navigator.clipboard.writeText(ta.value);
      } catch {
        ta.select();
        document.execCommand('copy');
      }
      const btn = g('viewer-text-copy-btn');
      const orig = btn.innerHTML;
      btn.innerHTML = '<i class="fa-solid fa-check"></i>コピー完了';
      setTimeout(() => { btn.innerHTML = orig; }, 2000);
    });

    // ResizeObserver — ウィンドウリサイズ時のキャンバス追従
    const wrap = g('viewer-canvas-wrap');
    if (wrap && typeof ResizeObserver !== 'undefined') {
      _resizeObs = new ResizeObserver(() => {
        if (!_open) return;
        clearTimeout(_resizeTimer);
        _resizeTimer = setTimeout(() => {
          if (_open && _items[_idx]) render(_items[_idx]);
        }, 180);
      });
      _resizeObs.observe(wrap);
    }
  }

  // ── Rendering ────────────────────────────────────────────
  async function render(item) {
    const token  = ++_token;
    const canvas = g('viewer-canvas');
    const ld     = g('viewer-ld');

    canvas.style.display = 'none';
    ld.style.display     = 'flex';

    const jsDoc = S.jsDocs.get(item.fileId);
    if (!jsDoc) { ld.style.display = 'none'; return; }

    try {
      const page = await jsDoc.getPage(item.pageIndex + 1);
      if (token !== _token) return;

      const dpr      = Math.min(window.devicePixelRatio || 1, 2);
      const totalRot = (page.rotate + item.rotation) % 360;
      const vp0      = page.getViewport({ scale: 1, rotation: totalRot });

      const panel = g('viewer-render-panel');
      const maxW  = (panel?.clientWidth  || 800) - 32;
      const maxH  = (panel?.clientHeight || 600) - 32;

      const scaleBase  = Math.min(maxW / vp0.width, maxH / vp0.height);
      const finalScale = Math.max(0.1, scaleBase);

      const vpCSS = page.getViewport({ scale: finalScale,       rotation: totalRot });
      const vpHD  = page.getViewport({ scale: finalScale * dpr, rotation: totalRot });

      canvas.width        = Math.round(vpHD.width);
      canvas.height       = Math.round(vpHD.height);
      canvas.style.width  = vpCSS.width  + 'px';
      canvas.style.height = vpCSS.height + 'px';

      const pageWrap = g('viewer-page-wrap');
      if (pageWrap) {
        pageWrap.style.width  = vpCSS.width  + 'px';
        pageWrap.style.height = vpCSS.height + 'px';
      }

      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vpHD }).promise;

      if (token !== _token) return;
      ld.style.display     = 'none';
      canvas.style.display = 'block';

    } catch {
      if (token !== _token) return;
      ld.style.display = 'none';
    }
  }

  // ── タブ切り替え ─────────────────────────────────────────
  function switchTab(tab) {
    _currentTab = tab;
    const renderPanel = g('viewer-render-panel');
    const textPanel   = g('viewer-text-panel');
    const tabRender   = g('vtab-render');
    const tabText     = g('vtab-text');

    if (tab === 'render') {
      renderPanel?.classList.remove('hidden');
      textPanel?.classList.add('hidden');
      tabRender?.classList.add('active');
      tabText?.classList.remove('active');
    } else {
      renderPanel?.classList.add('hidden');
      textPanel?.classList.remove('hidden');
      tabRender?.classList.remove('active');
      tabText?.classList.add('active');
      if (_items[_idx]) loadText(_items[_idx]);
    }
  }

  // ── テキスト読み込み（テキスト層抽出専用）──────────────────
  async function loadText(item) {
    const ta    = g('viewer-text-area');
    const badge = g('viewer-text-src-badge');
    if (!ta) return;

    // リセット
    ta.value = '';
    if (badge) { badge.className = 'vt-src-badge'; badge.innerHTML = ''; }

    // キャッシュ確認（テキスト抽出結果のみ表示）
    if (_textCache.has(item.id)) {
      const cached = _textCache.get(item.id);
      ta.value = cached.text;
      ta.placeholder = '';
      _showTextBadge(badge, 'text');
      return;
    }

    // PDF.js テキスト抽出を試みる
    ta.placeholder = 'テキストを読み込んでいます...';
    const jsDoc = S.jsDocs.get(item.fileId);
    if (jsDoc) {
      try {
        const page = await jsDoc.getPage(item.pageIndex + 1);
        const has  = await pageHasText(page);
        if (has) {
          const text = await extractPageText(page);
          if (text) {
            _textCache.set(item.id, { text, source: 'text' });
            ta.value = text;
            ta.placeholder = '';
            _showTextBadge(badge, 'text');
            return;
          }
        }
      } catch { /* silent */ }
    }

    // テキスト層なし → OCRモーダルへ誘導
    ta.placeholder = 'テキスト層がありません。\nOCR機能をご利用ください：上部のOCRボタン（ ) または\nツールバーの OCR ボタンから実行できます。';
    _showTextBadge(badge, 'none');
  }

  function _showTextBadge(el, source) {
    if (!el) return;
    el.className = 'vt-src-badge';
    if (source === 'text') {
      el.classList.add('src-text');
      el.innerHTML = '<i class="fa-solid fa-font"></i>テキスト抽出';
    } else if (source === 'ocr') {
      el.classList.add('src-ocr');
      el.innerHTML = '<i class="fa-solid fa-language"></i>OCR認識';
    } else if (source === 'none') {
      el.classList.add('src-none');
      el.innerHTML = '<i class="fa-solid fa-image"></i>画像ページ';
    }
  }

  // ── Header / nav state ───────────────────────────────────
  function updateHeader() {
    const item = _items[_idx];
    const f    = item ? S.files.get(item.fileId) : null;
    g('vhd-pnum').textContent  = `ページ ${_idx + 1} / ${_items.length}`;
    g('vhd-fname').textContent = f ? f.name : '';
    g('vnav-prev').disabled    = _idx <= 0;
    g('vnav-next').disabled    = _idx >= _items.length - 1;
  }

  // ── Public API ───────────────────────────────────────────
  function open(itemId) {
    _items     = [...S.ws];
    _idx       = _items.findIndex(w => w.id === itemId);
    _currentId = itemId;
    if (_idx < 0 || !_items.length) return;
    _open = true;

    // 常に「表示」タブからスタート
    _currentTab = 'render';
    const renderPanel = g('viewer-render-panel');
    const textPanel   = g('viewer-text-panel');
    renderPanel?.classList.remove('hidden');
    textPanel?.classList.add('hidden');
    g('vtab-render')?.classList.add('active');
    g('vtab-text')?.classList.remove('active');

    g('viewer-overlay').classList.remove('hidden');
    updateHeader();
    requestAnimationFrame(() => render(_items[_idx]));
  }

  function close() {
    _open      = false;
    _currentId = null;
    _token++;
    g('viewer-overlay').classList.add('hidden');
  }

  function navigate(delta) {
    const ni = _idx + delta;
    if (ni < 0 || ni >= _items.length) return;
    _idx       = ni;
    _currentId = _items[_idx].id;
    updateHeader();
    render(_items[_idx]);
    // テキストタブを表示中なら新ページのテキストも読み込む
    if (_currentTab === 'text') loadText(_items[_idx]);
  }

  function rerender() {
    if (!_open || !_items[_idx]) return;
    const live = S.ws.find(w => w.id === _items[_idx].id);
    if (live) _items[_idx].rotation = live.rotation;
    // 回転変更時はテキストキャッシュを無効化（OCR結果は回転依存）
    const cached = _textCache.get(_items[_idx].id);
    if (cached?.source === 'ocr') _textCache.delete(_items[_idx].id);
    render(_items[_idx]);
    if (_currentTab === 'text') loadText(_items[_idx]);
  }

  return {
    buildDOM,
    open,
    close,
    navigate,
    rerender,
    get isOpen()     { return _open; },
    get currentId()  { return _currentId; },
  };
})();

// ============================================================
// RENDER
// ============================================================
function renderAll() {
  renderSidebar();
  renderWorkspace();
  syncUI();
  checkEmpty();
}

function renderSidebar() {
  const fl = g('file-list');
  g('sb-cnt').textContent = `${S.files.size}件`;

  if (!S.files.size) {
    fl.innerHTML = `<div class="sb-empty">
      <i class="fa-regular fa-folder-open"></i>
      <p>PDFを追加するとここに表示されます</p></div>`;
    return;
  }
  fl.innerHTML = '';
  S.files.forEach(f => {
    const d = document.createElement('div');
    d.className = 'fc';
    d.innerHTML = `
      <div class="fc-dot" style="background:${f.color}"></div>
      <div class="fc-info">
        <div class="fc-name" title="${f.name}">${f.name}</div>
        <div class="fc-meta"><i class="fa-regular fa-file-pdf"></i>${f.pageCount}ページ</div>
      </div>
      <div class="fc-acts">
        <button class="fc-btn info" title="文書プロパティを表示"
          onclick="event.stopPropagation();DocProps.open('${f.id}')">
          <i class="fa-solid fa-circle-info"></i></button>
        <button class="fc-btn" title="このファイルのページをすべて選択"
          onclick="event.stopPropagation();selFile('${f.id}')">
          <i class="fa-solid fa-check-square"></i></button>
        <button class="fc-btn dng" title="このファイルを削除"
          onclick="event.stopPropagation();removeFile('${f.id}')">
          <i class="fa-solid fa-trash"></i></button>
      </div>`;
    d.addEventListener('click', () => selFile(f.id));
    fl.appendChild(d);
  });
}

function renderWorkspace() {
  const pc = g('page-container');
  pc.className = S.view === 'th' ? 'vt' : 'vl';
  pc.innerHTML = '';

  let target = pc;
  if (S.view === 'li') {
    const hd = document.createElement('div');
    hd.className = 'lv-hd lv-cols';
    hd.innerHTML =
      '<span></span>' +
      '<span style="text-align:center">ページ</span>' +
      '<span>ファイル名</span>' +
      '<span style="text-align:center">サイズ</span>' +
      '<span style="text-align:center">回転</span>' +
      '<span></span>';
    pc.appendChild(hd);
    const wrap = document.createElement('div');
    wrap.id = 'sort-wrap';
    pc.appendChild(wrap);
    target = wrap;
  }

  S.ws.forEach((item, idx) => {
    const f = S.files.get(item.fileId);
    if (!f) return;
    const el = S.view === 'th' ? makeCard(item, f, idx) : makeRow(item, f, idx);
    el.style.animationDelay = `${Math.min(idx * 0.012, 0.24)}s`;
    target.appendChild(el);
  });

  setCardSize(S.cardSize);
  initSort(target);
}

// ============================================================
// CARD FACTORIES
// ============================================================
function makeCard(item, f, idx) {
  const d = document.createElement('div');
  d.className = 'pc' + (S.sel.has(item.id) ? ' sel' : '');
  d.dataset.id = item.id;

  const thumb = item.thumbnail
    ? `<img class="ti" src="${item.thumbnail}" alt="">`
    : `<div class="ld"><i class="fa-solid fa-spinner"></i><span>読込中</span></div>`;

  const rotBadgeVisible = item.rotation !== 0 ? 'visible' : '';
  d.innerHTML = `
    <div class="pc-grip"><i class="fa-solid fa-grip-dots-vertical"></i></div>
    <div class="pc-rot-badge ${rotBadgeVisible}"><i class="fa-solid fa-rotate"></i> ${item.rotation}°</div>
    <div class="pc-acts">
      <button class="ic-btn rot" title="左90度回転"
        onclick="event.stopPropagation();rotatePage('${item.id}',-90)">
        <i class="fa-solid fa-rotate-left"></i></button>
      <button class="ic-btn rot" title="右90度回転"
        onclick="event.stopPropagation();rotatePage('${item.id}',90)">
        <i class="fa-solid fa-rotate-right"></i></button>
      <button class="ic-btn del" title="削除"
        onclick="event.stopPropagation();delPage('${item.id}')">
        <i class="fa-solid fa-xmark"></i></button>
    </div>
    <div class="pc-area" title="ダブルクリックで拡大プレビュー">${thumb}</div>
    <div class="pc-foot">
      <span class="pc-num">${idx + 1}</span>
      <span class="fb" style="background:${f.color}" title="${f.name}">${truncName(f.name)}</span>
    </div>`;

  applyRot(d.querySelector('.pc-area'), item);

  d.addEventListener('click', e => selPage(item.id, e));
  d.addEventListener('dblclick', e => {
    if (!e.target.closest('button')) Viewer.open(item.id);
  });
  return d;
}

function makeRow(item, f, idx) {
  const d = document.createElement('div');
  d.className = 'pr lv-cols' + (S.sel.has(item.id) ? ' sel' : '');
  d.dataset.id = item.id;

  const sz = item.pw ? `${Math.round(item.pw / 2.835)}×${Math.round(item.ph / 2.835)}mm` : '−';

  d.innerHTML = `
    <span class="pr-grip"><i class="fa-solid fa-grip-dots-vertical"></i></span>
    <span class="pr-num">${idx + 1}</span>
    <span class="pr-name" title="${f.name}">${f.name}</span>
    <span class="pr-sz">${sz}</span>
    <span class="pr-rot">${item.rotation ? item.rotation + '°' : '−'}</span>
    <div class="pr-acts">
      <button class="pr-act rot" title="左回転"
        onclick="event.stopPropagation();rotatePage('${item.id}',-90)">
        <i class="fa-solid fa-rotate-left"></i></button>
      <button class="pr-act rot" title="右回転"
        onclick="event.stopPropagation();rotatePage('${item.id}',90)">
        <i class="fa-solid fa-rotate-right"></i></button>
      <button class="pr-act del" title="削除"
        onclick="event.stopPropagation();delPage('${item.id}')">
        <i class="fa-solid fa-xmark"></i></button>
      <button class="pr-act eye" title="拡大プレビュー [ダブルクリックも可]">
        <i class="fa-solid fa-eye"></i></button>
    </div>`;

  d.querySelector('.pr-act.eye').addEventListener('click', e => {
    e.stopPropagation();
    Viewer.open(item.id);
  });

  d.addEventListener('click', e => selPage(item.id, e));
  d.addEventListener('dblclick', e => {
    if (!e.target.closest('button')) Viewer.open(item.id);
  });
  return d;
}

const truncName = name => name.replace(/\.pdf$/i, '');

// ============================================================
// SORTABLE (SortableJS)
// ============================================================
function initSort(container) {
  S.sortable?.destroy();
  const isLi = S.view === 'li';
  let _originMarker = null;
  let _multiBadge   = null;

  S.sortable = new Sortable(container, {
    animation: 150,
    ghostClass:  'sortable-ghost',
    chosenClass: 'sortable-chosen',
    dragClass:   'sortable-drag',
    handle: isLi ? '.pr-grip' : undefined,
    filter: 'button, .pc-acts, .pr-acts',
    preventOnFilter: false,

    onStart: evt => {
      const el     = evt.item;
      const itemId = el.dataset.id;
      const rect   = el.getBoundingClientRect();

      _originMarker = document.createElement('div');
      _originMarker.className = 'origin-marker-fixed';
      Object.assign(_originMarker.style, {
        position:     'fixed',
        top:          rect.top    + 'px',
        left:         rect.left   + 'px',
        width:        rect.width  + 'px',
        height:       rect.height + 'px',
        zIndex:       '50',
        pointerEvents:'none',
        borderRadius: getComputedStyle(el).borderRadius,
      });
      document.body.appendChild(_originMarker);

      if (S.sel.has(itemId) && S.sel.size > 1) {
        S.sel.forEach(id => {
          if (id === itemId) return;
          const oe = container.querySelector(`[data-id="${id}"]`);
          if (oe) oe.classList.add('sortable-multi-pending');
        });
        _multiBadge = document.createElement('div');
        _multiBadge.className = 'multi-drag-badge';
        _multiBadge.innerHTML = `<i class="fa-solid fa-layer-group"></i>${S.sel.size}件`;
        el.style.position = 'relative';
        el.appendChild(_multiBadge);
      }
    },

    onEnd: evt => {
      _originMarker?.remove();
      _originMarker = null;
      _multiBadge?.remove();
      _multiBadge = null;
      container.querySelectorAll('.sortable-multi-pending')
               .forEach(e => e.classList.remove('sortable-multi-pending'));

      const el     = evt.item;
      const itemId = el.dataset.id;

      if (S.sel.has(itemId) && S.sel.size > 1) {
        const domOrder = [...container.querySelectorAll('[data-id]')].map(e => e.dataset.id);
        const dropPos  = domOrder.indexOf(itemId);

        const selItems    = S.ws.filter(w =>  S.sel.has(w.id));
        const nonSelItems = S.ws.filter(w => !S.sel.has(w.id));

        let insertAt = 0;
        for (let i = 0; i < dropPos; i++) {
          if (!S.sel.has(domOrder[i])) insertAt++;
        }
        nonSelItems.splice(insertAt, 0, ...selItems);
        S.ws = nonSelItems;

        requestAnimationFrame(() => { renderWorkspace(); saveState(); });

      } else {
        const oi = evt.oldIndex;
        const ni = evt.newIndex;
        if (oi === ni) return;
        const [moved] = S.ws.splice(oi, 1);
        S.ws.splice(ni, 0, moved);
        container.querySelectorAll('[data-id]').forEach((e, i) => {
          const n = e.querySelector('.pc-num, .pr-num');
          if (n) n.textContent = i + 1;
        });
        saveState();
      }
    },
  });
}

// ============================================================
// UI STATE SYNC
// ============================================================
function syncUI() {
  const hp = S.ws.length > 0;
  const hs = S.sel.size  > 0;
  const setD = (id, v) => { const el = g(id); if (el) el.disabled = v; };

  setD('btn-clear-all', !hp);
  setD('btn-sel-all', !hp);
  setD('btn-desel',   !hs);
  setD('btn-inv',     !hp);
  setD('btn-undo',    S.histIdx <= 0);
  setD('btn-redo',    S.histIdx >= S.history.length - 1);
  setD('btn-rl',      !hs);
  setD('btn-rr',      !hs);
  setD('btn-del',     !hs);
  setD('btn-ocr',     !hs);
  setD('btn-exp-sel', !hs);
  setD('btn-exp-all', !hp);
  updateStat();
}

function updateStat() {
  g('st-pages').innerHTML = `<i class="fa-solid fa-file"></i>${S.ws.length} ページ`;
  g('st-files').innerHTML = `<i class="fa-solid fa-folder"></i>${S.files.size} ファイル`;
  g('st-sel').innerHTML   = `<i class="fa-regular fa-square-check"></i>${S.sel.size} 選択中`;
}

function checkEmpty() {
  g('drop-zone').classList.toggle('hidden', S.ws.length > 0);
}

function showProg(cur, tot, txt = '読み込み中') {
  const el = g('st-prog');
  el.style.display = 'flex';
  g('prog-fill').style.width = tot ? (cur / tot * 100) + '%' : '0%';
  g('prog-txt').textContent  = `${txt} (${cur} / ${tot})`;
}
function hideProg() { g('st-prog').style.display = 'none'; }

function setView(mode) {
  if (S.view === mode) return;
  S.view = mode;
  g('vbtn-th').classList.toggle('on', mode === 'th');
  g('vbtn-li').classList.toggle('on', mode === 'li');
  g('size-ctrl').classList.toggle('hidden', mode !== 'th');
  g('size-sep').classList.toggle('hidden', mode !== 'th');
  renderWorkspace();
}

// ============================================================
// EVENT HANDLERS
// ============================================================
function initEvents() {
  const fi = g('file-input');

  fi.addEventListener('change', e => { loadFiles(e.target.files); fi.value = ''; });
  g('btn-add').addEventListener('click', () => fi.click());

  g('vbtn-th').addEventListener('click', () => setView('th'));
  g('vbtn-li').addEventListener('click', () => setView('li'));

  const tEnc = g('meta-encrypt');
  const pwF  = g('pw-fields');
  if (tEnc && pwF) {
    tEnc.addEventListener('change', e => {
      pwF.classList.toggle('hidden', !e.target.checked);
    });
  }

  const tComp = g('meta-compress');
  const compF = g('compress-fields');
  if (tComp && compF) {
    tComp.addEventListener('change', e => {
      compF.classList.toggle('hidden', !e.target.checked);
    });
  }

  const cSlider = g('compress-slider');
  const cVal    = g('compress-val');
  if (cSlider && cVal) {
    cSlider.addEventListener('input', e => {
      cVal.textContent = parseFloat(e.target.value).toFixed(1);
    });
  }

  g('size-slider').addEventListener('input', e => setCardSize(Number(e.target.value)));

  g('btn-sel-all').addEventListener('click', selAll);
  g('btn-desel').addEventListener('click', deselAll);
  g('btn-inv').addEventListener('click', invSel);

  g('btn-undo').addEventListener('click', undo);
  g('btn-redo').addEventListener('click', redo);

  g('btn-rl').addEventListener('click', () => rotateSel(-90));
  g('btn-rr').addEventListener('click', () => rotateSel(90));
  g('btn-del').addEventListener('click', delSel);
  
  const btnClearAll = g('btn-clear-all');
  if (btnClearAll) btnClearAll.addEventListener('click', clearAll);

  g('btn-exp-sel').addEventListener('click', expSel);
  g('btn-exp-all').addEventListener('click', expAll);

  g('page-container').addEventListener('click', e => {
    if (e.target === g('page-container') ||
        e.target === document.getElementById('sort-wrap')) deselAll();
  });

  document.addEventListener('keydown', e => {
    const ocrOverlay = g('ocr-overlay');
    if (ocrOverlay && !ocrOverlay.classList.contains('hidden')) {
      if (e.key === 'Escape') ocrOverlay.classList.add('hidden');
      return;
    }

    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;

    if (Viewer.isOpen) {
      if (e.key === 'ArrowLeft')  { e.preventDefault(); Viewer.navigate(-1); }
      if (e.key === 'ArrowRight') { e.preventDefault(); Viewer.navigate(1); }
      if (e.key === 'Escape')     { Viewer.close(); }
      return;
    }

    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
      e.preventDefault(); undo(); return;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y' || (e.shiftKey && (e.key === 'z' || e.key === 'Z')))) {
      e.preventDefault(); redo(); return;
    }

    if (e.key === 'Delete' || e.key === 'Backspace') { if (S.sel.size) { e.preventDefault(); delSel(); } }
    if ((e.ctrlKey || e.metaKey) && e.key === 'a')  { e.preventDefault(); selAll(); }
    if (e.key === 'Escape')      deselAll();
    if (e.key === 'ArrowLeft'  && S.sel.size) { e.preventDefault(); rotateSel(-90); }
    if (e.key === 'ArrowRight' && S.sel.size) { e.preventDefault(); rotateSel(90); }
    if (e.key === 't' || e.key === 'T') setView('th');
    if (e.key === 'l' || e.key === 'L') setView('li');
  });

  const ws = g('workspace');
  const dz = g('drop-zone');
  ws.addEventListener('dragover', e => {
    if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); dz.classList.add('dov'); }
  });
  ws.addEventListener('dragleave', e => {
    if (!ws.contains(e.relatedTarget)) dz.classList.remove('dov');
  });
  ws.addEventListener('drop', e => {
    e.preventDefault(); dz.classList.remove('dov');
    if (e.dataTransfer.files.length) loadFiles(e.dataTransfer.files);
  });

  const sd = g('sb-drop');
  sd.addEventListener('click', () => fi.click());
  sd.addEventListener('dragover',  e => { e.preventDefault(); sd.classList.add('dov'); });
  sd.addEventListener('dragleave', () => sd.classList.remove('dov'));
  sd.addEventListener('drop', e => {
    e.preventDefault(); sd.classList.remove('dov');
    if (e.dataTransfer.files.length) loadFiles(e.dataTransfer.files);
  });
}

// ============================================================
// DOCUMENT PROPERTIES
// ============================================================
const DocProps = (() => {

  function open(fileId) {
    const overlay = g('props-overlay');
    const body    = g('props-body');
    if (!overlay || !body) return;

    body.innerHTML = `<div class="props-loading"><i class="fa-solid fa-spinner"></i><span>読み込み中...</span></div>`;
    overlay.classList.remove('hidden');

    const f     = S.files.get(fileId);
    const jsDoc = S.jsDocs.get(fileId);
    if (!f || !jsDoc) return;

    jsDoc.getMetadata().then(({ info }) => {
      const rows = [
        { label: 'ファイル名',       icon: 'fa-file-pdf',    value: f.name },
        { label: 'ファイルサイズ',   icon: 'fa-weight-scale', value: formatBytes(f.data.byteLength) },
        { label: 'ページ数',         icon: 'fa-book-open',   value: `${f.pageCount} ページ` },
        { label: 'PDFバージョン',    icon: 'fa-tag',         value: info.PDFFormatVersion || '−' },
        null,
        { label: 'タイトル',         icon: 'fa-heading',     value: info.Title    || '−' },
        { label: '作成者',           icon: 'fa-user',        value: info.Author   || '−' },
        { label: 'サブジェクト',     icon: 'fa-layer-group', value: info.Subject  || '−' },
        { label: 'キーワード',       icon: 'fa-tags',        value: info.Keywords || '−' },
        null,
        { label: 'アプリケーション', icon: 'fa-pen-nib',     value: info.Creator  || '−' },
        { label: 'PDFプロデューサ',  icon: 'fa-industry',    value: info.Producer || '−' },
        null,
        { label: '作成日時',         icon: 'fa-calendar-plus',  value: formatDate(info.CreationDate) },
        { label: '更新日時',         icon: 'fa-calendar-check', value: formatDate(info.ModDate) },
      ];

      body.innerHTML = `<table class="props-table"><tbody>
        ${rows.map(r => r === null
          ? `<tr class="props-sep-row"><td colspan="2"></td></tr>`
          : `<tr>
               <th><i class="fa-solid ${r.icon}"></i>${r.label}</th>
               <td>${escHtml(String(r.value))}</td>
             </tr>`
        ).join('')}
      </tbody></table>`;
    }).catch(() => {
      body.innerHTML = `<div class="props-loading err">
        <i class="fa-solid fa-triangle-exclamation"></i>
        <span>プロパティを取得できませんでした</span></div>`;
    });
  }

  function formatBytes(bytes) {
    if (bytes < 1024)        return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function formatDate(raw) {
    if (!raw) return '−';
    try {
      const m = raw.match(/^D:(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/);
      if (m) {
        const [, y, mo, d, h, mi, s] = m;
        return `${y}/${mo}/${d}  ${h}:${mi}:${s}`;
      }
      return raw;
    } catch { return raw; }
  }

  function escHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function setupEvents() {
    g('props-close')?.addEventListener('click', () => g('props-overlay').classList.add('hidden'));
    g('props-overlay')?.addEventListener('click', e => {
      if (e.target === g('props-overlay')) g('props-overlay').classList.add('hidden');
    });
  }

  return { open, setupEvents };
})();

// ============================================================
// OCR (Tesseract.js) — テキスト層優先 / 画像ページのみOCR
// ============================================================
const OCR = (() => {
  let worker   = null;
  let _items   = [];    // 処理対象ページ一覧
  let _results = [];    // [{ item, text, source, pageNum }]
  let _viewIdx = 0;
  let _preferText = false;   // テキスト層優先モード（OFFが既定: 全ページTesseract実行）
  // プレビュー非同期レンダリングキャンセル用
  let _prevToken = 0;

  async function initWorker() {
    worker = await OCRWorker.get();
  }

  // ── ソースバッジ更新 ──────────────────────────────────────
  function updateSrcBadge(idx) {
    const badge = g('ocr-src-badge');
    if (!badge) return;
    const r = _results[idx];
    if (!r || r.source === 'pending') {
      badge.classList.add('hidden');
      return;
    }
    badge.classList.remove('hidden', 'src-text', 'src-ocr');
    if (r.source === 'text') {
      badge.classList.add('src-text');
      badge.innerHTML = '<i class="fa-solid fa-font"></i>テキスト抽出';
    } else if (r.source === 'ocr') {
      badge.classList.add('src-ocr');
      badge.innerHTML = '<i class="fa-solid fa-language"></i>OCR認識';
    }
  }

  // ── プレビューレンダリング ──────────────────────────────────
  async function renderPreview(item) {
    const token  = ++_prevToken;
    const canvas = g('ocr-prev-canvas');
    const ld     = g('ocr-prev-ld');
    if (!canvas || !ld) return;

    canvas.style.display = 'none';
    ld.style.display     = 'flex';

    const jsDoc = S.jsDocs.get(item.fileId);
    if (!jsDoc) { ld.style.display = 'none'; return; }

    try {
      const page     = await jsDoc.getPage(item.pageIndex + 1);
      if (token !== _prevToken) return;

      const dpr      = Math.min(window.devicePixelRatio || 1, 2);
      const totalRot = (page.rotate + item.rotation) % 360;
      const vp0      = page.getViewport({ scale: 1, rotation: totalRot });

      const wrap  = g('ocr-prev-wrap');
      const maxW  = (wrap.clientWidth  || 400) - 24;
      const maxH  = (wrap.clientHeight || 500) - 24;
      const scale = Math.min(maxW / vp0.width, maxH / vp0.height, 3) * dpr;
      const vp    = page.getViewport({ scale, rotation: totalRot });

      canvas.width        = Math.round(vp.width);
      canvas.height       = Math.round(vp.height);
      canvas.style.width  = Math.round(vp.width  / dpr) + 'px';
      canvas.style.height = Math.round(vp.height / dpr) + 'px';

      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;

      if (token !== _prevToken) return;
      ld.style.display     = 'none';
      canvas.style.display = 'block';
    } catch {
      if (token !== _prevToken) return;
      ld.style.display = 'none';
    }
  }

  // ── ページナビゲーション ──────────────────────────────────
  function updateNav() {
    const total = _items.length;
    const pager = g('ocr-pager');
    if (pager) pager.textContent = total > 0 ? `${_viewIdx + 1} / ${total}` : '−';
    const prev = g('ocr-nav-prev');
    const next = g('ocr-nav-next');
    if (prev) prev.disabled = _viewIdx <= 0;
    if (next) next.disabled = _viewIdx >= total - 1;
    updateSrcBadge(_viewIdx);
  }

  function navigateTo(idx) {
    if (idx < 0 || idx >= _items.length) return;
    _viewIdx = idx;
    updateNav();
    renderPreview(_items[idx]);
    const ta = g('ocr-textarea');
    if (ta && _results[idx]?.text) {
      const lines  = ta.value.split('\n');
      const marker = `--- ページ ${idx + 1}`;
      const lineIdx = lines.findIndex(l => l.startsWith(marker));
      if (lineIdx >= 0) {
        const charPos = lines.slice(0, lineIdx).join('\n').length;
        ta.setSelectionRange(charPos, charPos);
        ta.focus();
      }
    }
  }

  // ── OCR実行（選択ページ群） ──────────────────────────────
  async function runForSelected() {
    _items = S.ws.filter(w => S.sel.has(w.id));
    if (!_items.length) return;
    await _run(_items);
  }

  // ── OCR実行（ビューワーから単一ページ指定） ─────────────
  async function runForItem(item) {
    _items = [item];
    await _run(_items);
  }

  // ── OCR / テキスト抽出 共通コア ──────────────────────────
  // 2フェーズ処理:
  //   Phase 1: 全ページに対してテキスト層を検査し、有意テキストは即時抽出
  //   Phase 2: 画像のみのページに対してのみ Tesseract OCR を実行
  async function _run(items) {
    _items   = items;
    _results = _items.map((item, i) => ({
      item,
      text:    '',
      source:  'pending',  // 'text' | 'ocr' | 'pending'
      pageNum: i + 1,
    }));
    _viewIdx = 0;

    const ta = g('ocr-textarea');
    const st = g('ocr-status');
    if (ta) ta.value = '';
    if (st) st.textContent = '';

    // バッジを初期化
    const badge = g('ocr-src-badge');
    if (badge) badge.classList.add('hidden');

    g('ocr-overlay').classList.remove('hidden');
    updateNav();

    try {
      // ── Phase 1: テキスト層の検査・抽出 ─────────────────────
      showProg(0, _items.length, _preferText ? 'テキスト解析中' : 'OCR処理準備中');
      let needOCR = false;

      for (let i = 0; i < _items.length; i++) {
        showProg(i + 1, _items.length, _preferText ? 'テキスト解析中' : 'OCR処理準備中');

        // テキスト層優先モードでない場合（既定）: 全ページをOCR対象に
        if (!_preferText) {
          _results[i].source = 'ocr';
          needOCR = true;
          continue;
        }

        // テキスト層優先モード: テキスト層を検査して抽出
        const item  = _items[i];
        const jsDoc = S.jsDocs.get(item.fileId);
        if (!jsDoc) { _results[i].source = 'ocr'; needOCR = true; continue; }

        const page = await jsDoc.getPage(item.pageIndex + 1);
        const tc   = await page.getTextContent();
        const raw  = tc.items.map(it => it.str).join('');
        const isTextPage = raw.replace(/\s+/g, '').length >= TEXT_LAYER_THRESHOLD;

        if (isTextPage) {
          // テキスト層から整形して抽出
          _results[i].text   = await extractPageText(page);
          _results[i].source = 'text';
        } else {
          // 画像ページ → Phase 2 でOCR対象
          _results[i].source = 'ocr';
          needOCR = true;
        }
      }

      // Phase 1 完了時点でテキスト抽出済みページをテキストエリアに反映
      if (ta) ta.value = buildFullText();
      // 最初のページのバッジを更新
      updateSrcBadge(0);

      // ── Phase 2: 画像ページの OCR 処理 ──────────────────────
      if (needOCR) {
        await initWorker();

        for (let i = 0; i < _items.length; i++) {
          if (_results[i].source !== 'ocr') continue;  // テキスト抽出済みはスキップ

          const item  = _items[i];
          _viewIdx = i;
          updateNav();

          // renderPreview を await することで、同一 page オブジェクトへの
          // 並行 render() を防ぐ（PDF.js は同一ページの並行レンダリング不可）
          await renderPreview(item);

          showProg(i + 1, _items.length, 'OCR認識中');

          const jsDoc = S.jsDocs.get(item.fileId);
          if (!jsDoc) continue;

          const page     = await jsDoc.getPage(item.pageIndex + 1);
          const totalRot = (page.rotate + item.rotation) % 360;
          const vp       = page.getViewport({ scale: 3.0, rotation: totalRot });
          const cnv      = document.createElement('canvas');
          cnv.width  = Math.round(vp.width);
          cnv.height = Math.round(vp.height);
          await page.render({ canvasContext: cnv.getContext('2d'), viewport: vp }).promise;

          const { data: { text } } = await worker.recognize(cnv.toDataURL('image/png'));
          _results[i].text = text.trim();

          if (ta) ta.value = buildFullText();
          updateSrcBadge(i);
        }
      }

      // ── 完了サマリー ─────────────────────────────────────────
      const textCnt = _results.filter(r => r.source === 'text').length;
      const ocrCnt  = _results.filter(r => r.source === 'ocr').length;
      let summary;
      if (textCnt > 0 && ocrCnt > 0) {
        summary = `完了 — テキスト抽出: ${textCnt}p / OCR: ${ocrCnt}p`;
      } else if (ocrCnt > 0) {
        summary = `OCR完了 (${ocrCnt}ページ)`;
      } else {
        summary = `テキスト抽出完了 (${textCnt}ページ)`;
      }
      if (st) st.textContent = summary;

    } catch (err) {
      if (st) st.textContent = 'エラーが発生しました';
      alert('処理中にエラーが発生しました。\n' + err.message);
    } finally {
      hideProg();
    }
  }

  // ── テキスト結合 ─────────────────────────────────────────
  function buildFullText() {
    const multi = _items.length > 1;
    return _results
      .filter(r => r.text)
      .map(r => {
        if (!multi) return r.text;
        const srcLabel = r.source === 'text' ? '[テキスト]' : '[OCR]';
        return `--- ページ ${r.pageNum} ${srcLabel} ---\n${r.text}`;
      })
      .join('\n\n');
  }

  // ── イベント設定 ─────────────────────────────────────────
  function setupEvents() {
    g('btn-ocr').addEventListener('click', runForSelected);

    g('ocr-close').addEventListener('click', () => {
      g('ocr-overlay').classList.add('hidden');
      // テキスト層優先モードをリセット（次回起動時はOCR優先の既定モードに）
      _preferText = false;
      const ft = g('ocr-force-toggle');
      if (ft) ft.classList.remove('active');
    });
    g('ocr-nav-prev').addEventListener('click', () => navigateTo(_viewIdx - 1));
    g('ocr-nav-next').addEventListener('click', () => navigateTo(_viewIdx + 1));

    g('btn-ocr-copy').addEventListener('click', async () => {
      const text = g('ocr-textarea').value;
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const ta = g('ocr-textarea');
        ta.select();
        document.execCommand('copy');
      }
      const st = g('ocr-status');
      if (st) st.textContent = 'クリップボードにコピーしました';
      setTimeout(() => {
        if (g('ocr-status')?.textContent === 'クリップボードにコピーしました')
          g('ocr-status').textContent = '';
      }, 3000);
    });

    // 強制OCRトグル
    const forceToggle = g('ocr-force-toggle');
    if (forceToggle) {
      forceToggle.addEventListener('click', () => {
        _preferText = !_preferText;
        forceToggle.classList.toggle('active', _preferText);
        forceToggle.title = _preferText
          ? 'テキスト層優先モード ON — クリックで解除（OCRのみに戻す）'
          : 'テキスト層があるページはテキスト抽出を優先します（クリックでON）';
      });
    }

    // フォント設定（OCRテキストエリア）
    const fontSel     = g('ocr-font-sel');
    const fontSizeEl  = g('ocr-font-size');
    const fontSizeVal = g('ocr-font-size-val');
    const ta          = g('ocr-textarea');

    if (fontSel && ta) {
      fontSel.addEventListener('change', () => {
        ta.style.fontFamily = fontSel.value;
      });
    }
    if (fontSizeEl && ta && fontSizeVal) {
      fontSizeEl.addEventListener('input', () => {
        const v = fontSizeEl.value;
        ta.style.fontSize = v + 'px';
        fontSizeVal.textContent = v + 'px';
      });
    }
  }

  return { setupEvents, runForItem };
})();

// ============================================================
// INIT
// ============================================================
function init() {
  initEvents();
  Viewer.buildDOM();
  OCR.setupEvents();
  DocProps.setupEvents();
  setCardSize(CARD_SIZE_DEF);
  g('size-ctrl').classList.remove('hidden');
  g('size-sep').classList.remove('hidden');
  saveState();
  syncUI();
  checkEmpty();
  initWelcome();
}

// ============================================================
// WELCOME SCREEN
// ============================================================
function initWelcome() {
  const STORAGE_KEY = 'pdf_studio_welcome_seen';
  const overlay = g('welcome-overlay');
  if (!overlay) return;

  const seen = localStorage.getItem(STORAGE_KEY);
  if (seen) { overlay.classList.add('hidden'); return; }

  overlay.classList.remove('hidden');

  const startBtn  = g('wc-start');
  const noShowChk = g('wc-no-show');

  function close() {
    if (noShowChk?.checked) localStorage.setItem(STORAGE_KEY, '1');
    overlay.classList.add('hidden');
  }

  startBtn?.addEventListener('click', close);

  overlay.addEventListener('click', e => {
    if (e.target === overlay) close();
  });

  document.addEventListener('keydown', function escHandler(e) {
    if (e.key === 'Escape' && !overlay.classList.contains('hidden')) {
      close();
      document.removeEventListener('keydown', escHandler);
    }
  });
}

init();
