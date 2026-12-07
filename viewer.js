import * as pdfjsLib from './lib/pdf.min.mjs';
import { translateBlocks, clearTranslationCache } from './translator.js';

pdfjsLib.GlobalWorkerOptions.workerSrc =
  typeof chrome !== 'undefined' && chrome.runtime?.getURL
    ? chrome.runtime.getURL('lib/pdf.worker.min.mjs')
    : './lib/pdf.worker.min.mjs';

const hasChromeStorage = typeof chrome !== 'undefined' && !!chrome.storage?.local;

async function storageGet(keys) {
  if (hasChromeStorage) return chrome.storage.local.get(keys);
  const out = {};
  for (const k of keys) {
    try {
      const raw = localStorage.getItem(`lectorfr_${k}`);
      if (raw !== null) out[k] = JSON.parse(raw);
    } catch {}
  }
  return out;
}

async function storageSet(obj) {
  if (hasChromeStorage) return chrome.storage.local.set(obj);
  for (const [k, v] of Object.entries(obj)) {
    try {
      localStorage.setItem(`lectorfr_${k}`, JSON.stringify(v));
    } catch {}
  }
}

const mainContainer = document.getElementById('main-container');
const dropzone = document.getElementById('dropzone');
const pagesContainer = document.getElementById('pages-container');
const fileInput = document.getElementById('file-input');
const bookTitleEl = document.getElementById('book-title');
const pageInput = document.getElementById('page-input');
const pageTotalEl = document.getElementById('page-total');
const statusToast = document.getElementById('status-toast');

// Controls
const btnPickFile = document.getElementById('btn-pick-file');
const btnDropzonePick = document.getElementById('btn-dropzone-pick');
const btnAutoTranslate = document.getElementById('btn-auto-translate');
const btnFontDec = document.getElementById('btn-font-dec');
const btnFontInc = document.getElementById('btn-font-inc');
const themeSelect = document.getElementById('theme-select');
const btnDownload = document.getElementById('btn-download');
const modeButtons = document.querySelectorAll('.seg-btn');

// Download modal
const downloadModal = document.getElementById('download-modal');
const btnCloseDownload = document.getElementById('btn-close-download');
const btnCancelDownload = document.getElementById('btn-cancel-download');
const btnStartDownload = document.getElementById('btn-start-download');
const downloadSummary = document.getElementById('download-summary');
const dlScope = document.getElementById('dl-scope');
const dlFormat = document.getElementById('dl-format');
const dlProgressWrap = document.getElementById('dl-progress-wrap');
const dlProgressFill = document.getElementById('dl-progress-fill');
const dlProgressText = document.getElementById('dl-progress-text');

// Settings modal
const settingsModal = document.getElementById('settings-modal');
const btnSettings = document.getElementById('btn-settings');
const btnCloseSettings = document.getElementById('btn-close-settings');
const btnSaveSettings = document.getElementById('btn-save-settings');
const btnClearCache = document.getElementById('btn-clear-cache');
const setSourceLang = document.getElementById('set-source-lang');
const setTargetLang = document.getElementById('set-target-lang');
const setEngine = document.getElementById('set-engine');
const setGeminiKey = document.getElementById('set-gemini-key');
const geminiKeyField = document.getElementById('gemini-key-field');

let pdfDoc = null;
let currentBookTitle = 'livre';
let currentBookKey = '';
let pageStates = new Map(); // pageNum -> { row, canvasRendered, translated, translating, visible, translatedBlocks }
let observer = null;
let translationQueue = [];
let activeTranslations = 0;
let cancelExportRequested = false;
const MAX_CONCURRENT_TRANSLATIONS = 1;

let settings = {
  engine: 'auto',
  sourceLang: 'en',
  targetLang: 'fr',
  geminiApiKey: '',
  viewMode: window.innerWidth <= 768 ? 'translation' : 'split',
  theme: 'light',
  fontSize: 16,
  autoTranslate: true
};

// --- Initialization ---
async function init() {
  const stored = await storageGet(['settings']);
  if (stored.settings) {
    settings = { ...settings, ...stored.settings };
  }
  applySettingsToUI();

  // Check URL ?file=...
  const params = new URLSearchParams(window.location.search);
  const fileUrl = params.get('file');
  if (fileUrl) {
    const fileName = decodeURIComponent(fileUrl.split('/').pop().split('?')[0] || 'document.pdf');
    await loadPdfSource({ url: fileUrl }, fileName);
  }
}

function applySettingsToUI() {
  document.body.classList.remove('theme-light', 'theme-sepia', 'theme-dark');
  document.body.classList.add(`theme-${settings.theme}`);
  themeSelect.value = settings.theme;

  document.body.classList.remove('mode-split', 'mode-translation', 'mode-pdf');
  document.body.classList.add(`mode-${settings.viewMode}`);
  modeButtons.forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === settings.viewMode);
  });

  pagesContainer.setAttribute('dir', settings.targetLang === 'ar' ? 'rtl' : 'ltr');
  document.documentElement.style.setProperty('--font-size', `${settings.fontSize}px`);

  btnAutoTranslate.classList.toggle('active', settings.autoTranslate);
  const autoLabel = btnAutoTranslate.querySelector('.btn-label');
  if (autoLabel) {
    autoLabel.textContent = settings.autoTranslate ? 'Auto : ON' : 'Auto : OFF';
  }

  setSourceLang.value = settings.sourceLang;
  setTargetLang.value = settings.targetLang;
  setEngine.value = settings.engine;
  setGeminiKey.value = settings.geminiApiKey || '';
  geminiKeyField.classList.toggle('hidden', settings.engine !== 'gemini');
}

function saveSettings() {
  return storageSet({ settings });
}

function showToast(msg, duration = 2600) {
  statusToast.textContent = msg;
  statusToast.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    statusToast.classList.add('hidden');
  }, duration);
}

// --- File Loading ---
btnPickFile.addEventListener('click', () => fileInput.click());
btnDropzonePick.addEventListener('click', () => fileInput.click());

fileInput.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const buffer = await file.arrayBuffer();
  await loadPdfSource({ data: buffer }, file.name);
  fileInput.value = '';
});

// Drag & Drop
['dragenter', 'dragover'].forEach((evt) => {
  mainContainer.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.add('drag-over');
  });
});

['dragleave', 'drop'].forEach((evt) => {
  mainContainer.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag-over');
  });
});

mainContainer.addEventListener('drop', async (e) => {
  const file = e.dataTransfer?.files?.[0];
  if (file && (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf'))) {
    const buffer = await file.arrayBuffer();
    await loadPdfSource({ data: buffer }, file.name);
  }
});

async function loadPdfSource(source, title) {
  try {
    showToast('Chargement du PDF...');
    if (observer) observer.disconnect();
    translationQueue = [];
    pageStates.clear();
    pagesContainer.innerHTML = '';

    pdfDoc = await pdfjsLib.getDocument(source).promise;
    currentBookTitle = title.replace(/\.pdf$/i, '');
    currentBookKey = `progress_${title}_${pdfDoc.numPages}`;

    bookTitleEl.textContent = title;
    document.title = `${title} — LectorFR`;
    pageTotalEl.textContent = `/ ${pdfDoc.numPages}`;
    pageInput.max = pdfDoc.numPages;
    pageInput.disabled = false;
    btnDownload.disabled = false;

    dropzone.classList.add('hidden');
    pagesContainer.classList.remove('hidden');

    buildPagePlaceholders(pdfDoc.numPages);
    setupIntersectionObserver();

    // Restore last read page if saved
    const saved = await storageGet([currentBookKey]);
    const lastPage = saved[currentBookKey];
    if (lastPage && lastPage > 1 && lastPage <= pdfDoc.numPages) {
      jumpToPage(lastPage);
      showToast(`Reprise à la page ${lastPage}`);
    } else {
      showToast(`Livre chargé (${pdfDoc.numPages} pages)`);
    }
  } catch (err) {
    console.error(err);
    showToast(`Erreur : impossible d'ouvrir ce PDF (${err.message})`, 4500);
  }
}

function buildPagePlaceholders(numPages) {
  const frag = document.createDocumentFragment();

  for (let i = 1; i <= numPages; i++) {
    const row = document.createElement('section');
    row.className = 'page-row';
    row.dataset.page = String(i);

    const pdfPane = document.createElement('div');
    pdfPane.className = 'pdf-pane';
    pdfPane.innerHTML = `<div class="pane-header"><span>Page ${i} — Original</span></div>`;

    const trPane = document.createElement('div');
    trPane.className = 'translation-pane';
    trPane.innerHTML = `
      <div class="pane-header">
        <span>Page ${i} — Traduction</span>
        <span class="tr-status">En attente</span>
      </div>
      <div class="translation-content">
        <p class="empty-page-note">Faites défiler jusqu'à cette page pour lancer la traduction...</p>
      </div>
    `;

    row.appendChild(pdfPane);
    row.appendChild(trPane);
    frag.appendChild(row);

    pageStates.set(i, {
      row,
      pdfPane,
      trPane,
      canvasRendered: false,
      translated: false,
      translating: false,
      visible: false
    });
  }

  pagesContainer.appendChild(frag);
}

function setupIntersectionObserver() {
  observer = new IntersectionObserver(
    (entries) => {
      let topVisiblePage = null;

      for (const entry of entries) {
        const pageNum = parseInt(entry.target.dataset.page, 10);
        const state = pageStates.get(pageNum);
        if (!state) continue;

        state.visible = entry.isIntersecting;

        if (entry.isIntersecting) {
          if (!state.canvasRendered && settings.viewMode !== 'translation') {
            renderPdfPage(pageNum);
          }
          if (settings.autoTranslate && !state.translated && !state.translating) {
            enqueueTranslation(pageNum, true);
          }
          if (topVisiblePage === null || pageNum < topVisiblePage) {
            topVisiblePage = pageNum;
          }
        }
      }

      if (topVisiblePage !== null) {
        pageInput.value = topVisiblePage;
        pruneFarCanvases(topVisiblePage);
        if (currentBookKey) {
          storageSet({ [currentBookKey]: topVisiblePage });
        }
      }
    },
    {
      root: mainContainer,
      rootMargin: '250px 0px'
    }
  );

  for (const state of pageStates.values()) {
    observer.observe(state.row);
  }
}

function pruneFarCanvases(centerPage, keepRadius = 4) {
  for (const [pageNum, state] of pageStates.entries()) {
    if (state.canvasRendered && Math.abs(pageNum - centerPage) > keepRadius) {
      const canvas = state.pdfPane.querySelector('canvas');
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
        canvas.remove();
      }
      state.canvasRendered = false;
    }
  }
}

// --- PDF Rendering ---
async function renderPdfPage(pageNum) {
  const state = pageStates.get(pageNum);
  if (!state || state.canvasRendered || !pdfDoc || settings.viewMode === 'translation') return;
  state.canvasRendered = true;

  try {
    const page = await pdfDoc.getPage(pageNum);
    const scale = 1.4;
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);

    canvas.width = Math.floor(viewport.width * dpr);
    canvas.height = Math.floor(viewport.height * dpr);
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    await page.render({ canvasContext: ctx, viewport }).promise;

    state.pdfPane.appendChild(canvas);
  } catch (err) {
    state.canvasRendered = false;
    console.error(`Render error page ${pageNum}:`, err);
  }
}

// --- Structured Block Extraction (Headings, Lists, Code, Paragraphs) ---
async function extractStructuredBlocksFromPage(pageNum) {
  const page = await pdfDoc.getPage(pageNum);
  const textContent = await page.getTextContent();
  const styles = textContent.styles || {};
  const items = textContent.items.filter((item) => item.str && item.str.trim().length > 0);
  if (!items.length) {
    const vp1 = page.getViewport({ scale: 1 });
    return await resolveFigureGaps(page, [
      { type: 'figure_gap', pdfYTop: vp1.height - 10, pdfYBottom: 10 }
    ], true);
  }

  // Sort top-to-bottom, then left-to-right
  items.sort((a, b) => {
    const dy = b.transform[5] - a.transform[5];
    if (Math.abs(dy) > 3) return dy;
    return a.transform[4] - b.transform[4];
  });

  // Group into visual lines
  const lines = [];
  let currentLine = [];
  let currentY = null;

  for (const item of items) {
    const y = item.transform[5];
    const h = Math.abs(item.transform[3]) || Math.abs(item.transform[0]) || 12;
    if (currentY === null || Math.abs(y - currentY) <= Math.max(3, h * 0.45)) {
      currentLine.push(item);
      if (currentY === null) currentY = y;
    } else {
      lines.push({ y: currentY, items: currentLine });
      currentLine = [item];
      currentY = y;
    }
  }
  if (currentLine.length) {
    lines.push({ y: currentY, items: currentLine });
  }

  function getItemStyle(item) {
    const fontFamily = (styles[item.fontName]?.fontFamily || item.fontName || '').toLowerCase();
    const isMono = /mono|courier|consolas|menlo|code|fixed/.test(fontFamily);
    const isBold = !isMono && /bold|heavy|black|semibold|demi/.test(fontFamily);
    const isItalic = !isMono && /italic|oblique|slant/.test(fontFamily);
    return { isMono, isBold, isItalic };
  }

  function buildStyledText(itemsList) {
    let out = '';
    let prevEnd = null;
    let activeBold = false;
    let activeItalic = false;

    const closeTags = () => {
      if (activeItalic) {
        out += '</i>';
        activeItalic = false;
      }
      if (activeBold) {
        out += '</b>';
        activeBold = false;
      }
    };

    for (const item of itemsList) {
      const x = item.transform[4];
      const needsSpace =
        prevEnd !== null &&
        x - prevEnd > 2 &&
        !out.endsWith(' ') &&
        !item.str.startsWith(' ');

      const { isBold, isItalic } = getItemStyle(item);
      if (needsSpace) {
        if (activeBold !== isBold || activeItalic !== isItalic) {
          closeTags();
        }
        out += ' ';
      } else if (activeBold !== isBold || activeItalic !== isItalic) {
        closeTags();
      }

      if (isBold && !activeBold) {
        out += '<b>';
        activeBold = true;
      }
      if (isItalic && !activeItalic) {
        out += '<i>';
        activeItalic = true;
      }

      out += item.str;
      prevEnd = x + (item.width || 0);
    }
    closeTags();
    return out.replace(/\s+/g, ' ').trim();
  }

  // Convert lines to structured line metadata + potential table cells
  const textLines = lines
    .map((line) => {
      line.items.sort((a, b) => a.transform[4] - b.transform[4]);
      let fontSizeSum = 0;
      let monoChars = 0;
      let totalChars = 0;

      for (const item of line.items) {
        const len = item.str.trim().length;
        const h = Math.abs(item.transform[3]) || Math.abs(item.transform[0]) || 12;
        fontSizeSum += h * len;
        totalChars += len;
        if (getItemStyle(item).isMono) monoChars += len;
      }

      const avgFontSize = totalChars > 0 ? fontSizeSum / totalChars : 12;
      const isMono = totalChars > 0 && monoChars / totalChars > 0.65;
      const minX = line.items[0].transform[4];
      const lastItem = line.items[line.items.length - 1];
      const maxX = lastItem.transform[4] + (lastItem.width || 0);

      // Split into table cells if there are wide horizontal column gaps
      const cellGapThreshold = Math.max(20, avgFontSize * 1.75);
      const cellGroups = [];
      let curGroup = [line.items[0]];
      let prevItemEnd = line.items[0].transform[4] + (line.items[0].width || 0);

      for (let k = 1; k < line.items.length; k++) {
        const it = line.items[k];
        if (it.transform[4] - prevItemEnd > cellGapThreshold) {
          cellGroups.push(curGroup);
          curGroup = [it];
        } else {
          curGroup.push(it);
        }
        prevItemEnd = it.transform[4] + (it.width || 0);
      }
      cellGroups.push(curGroup);

      const cells = cellGroups.map((g) => buildStyledText(g)).filter(Boolean);
      const styledText = buildStyledText(line.items);
      const plainText = styledText.replace(/<\/?[bi]>/g, '').trim();

      return {
        y: line.y,
        minX,
        maxX,
        fontSize: avgFontSize,
        isMono,
        cells,
        styledText,
        plainText
      };
    })
    .filter((l) => l.plainText.length > 0);

  if (!textLines.length) return [];

  // Estimate median body font size, line spacing, and max line width
  const fontSizes = textLines.map((l) => l.fontSize).sort((a, b) => a - b);
  const medianFont = fontSizes[Math.floor(fontSizes.length / 2)] || 12;

  const gaps = [];
  for (let i = 1; i < textLines.length; i++) {
    const gap = textLines[i - 1].y - textLines[i].y;
    if (gap > 2 && gap < 60) gaps.push(gap);
  }
  gaps.sort((a, b) => a - b);
  const medianGap = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 16;

  const maxLineRight = Math.max(...textLines.map((l) => l.maxX));
  const minPageLeft = Math.min(...textLines.map((l) => l.minX));

  function isTocLike(line, idx) {
    const t = line.plainText;
    if (/^\d+(\.\d+)+\s+/.test(t) && t.length < 130) return true;
    if (/^\d+(\.\d+)*\s+/.test(t) && /\s+\d{1,4}$/.test(t) && t.length < 130) return true;
    const endsPageNum = /\s+\d{1,4}$/.test(t) && t.length < 110;
    if (endsPageNum) {
      const prevEnds = idx > 0 && /\s+\d{1,4}$/.test(textLines[idx - 1].plainText);
      const nextEnds = idx < textLines.length - 1 && /\s+\d{1,4}$/.test(textLines[idx + 1].plainText);
      if (prevEnds || nextEnds) return true;
    }
    return false;
  }

  // Check if page contains images or vector diagrams
  let hasImage = false;
  let drawOps = 0;
  try {
    const opList = await page.getOperatorList();
    const OPS = pdfjsLib.OPS;
    for (const fn of opList.fnArray) {
      if (
        fn === OPS.paintImageXObject ||
        fn === OPS.paintInlineImageXObject ||
        fn === OPS.paintImageMaskXObject ||
        fn === OPS.paintFormXObjectBegin
      ) {
        hasImage = true;
      } else if (
        fn === OPS.stroke ||
        fn === OPS.closeStroke ||
        fn === OPS.fill ||
        fn === OPS.eoFill ||
        fn === OPS.fillStroke ||
        fn === OPS.eoFillStroke ||
        fn === OPS.closeFillStroke ||
        fn === OPS.closeEOFillStroke ||
        fn === OPS.constructPath
      ) {
        drawOps++;
      }
    }
  } catch {}

  const pageHasGraphics = hasImage || drawOps >= 12;
  const pageViewport1 = page.getViewport({ scale: 1 });
  const pageHeight = pageViewport1.height;

  // On graphic pages, collapse contiguous bands of short/scattered diagram labels into figure_gap regions
  const filteredLines = [];
  if (pageHasGraphics) {
    const isDiagramLabel = (line, idx) => {
      const t = line.plainText;
      if (/^(Figure|Fig\.?|Table|Tableau|Sch[eé]ma)\s+\d+/i.test(t)) return false;
      if (isTocLike(line, idx)) return false;
      if (t.length > 15 && line.fontSize >= medianFont * 1.45 && line.fontSize >= 13) return false;
      // Normal prose lines are longer and single-column; diagram labels are short or multi-column fragments
      if (t.length >= 62 && line.cells.length < 2) return false;
      return true;
    };

    let i = 0;
    while (i < textLines.length) {
      if (!isDiagramLabel(textLines[i], i)) {
        filteredLines.push({ kind: 'line', line: textLines[i], origIdx: i });
        i++;
        continue;
      }
      let j = i;
      while (j + 1 < textLines.length && isDiagramLabel(textLines[j + 1], j + 1)) {
        j++;
      }
      const count = j - i + 1;
      const spanY = textLines[i].y - textLines[j].y;
      if (count >= 4 && spanY >= 75) {
        const yTop = i === 0 ? pageHeight - 16 : Math.min(pageHeight - 16, textLines[i].y + textLines[i].fontSize + 18);
        const yBottom = j === textLines.length - 1 ? 24 : Math.max(24, textLines[j].y - 12);
        filteredLines.push({ kind: 'figure_gap', pdfYTop: yTop, pdfYBottom: yBottom });
      } else {
        for (let k = i; k <= j; k++) {
          filteredLines.push({ kind: 'line', line: textLines[k], origIdx: k });
        }
      }
      i = j + 1;
    }
  } else {
    textLines.forEach((line, idx) => filteredLines.push({ kind: 'line', line, origIdx: idx }));
  }

  function classifyLine(line, idx) {
    const prevCells = idx > 0 ? textLines[idx - 1].cells.length : 0;
    const nextCells = idx < textLines.length - 1 ? textLines[idx + 1].cells.length : 0;
    if (line.cells.length >= 2 && (prevCells >= 2 || nextCells >= 2) && !isTocLike(line, idx)) {
      return 'table';
    }
    if (line.fontSize >= medianFont * 1.32 && line.plainText.length < 140) return 'heading';
    if (line.fontSize >= medianFont * 1.15 && line.plainText.length < 100 && !/[.]$/.test(line.plainText)) {
      return 'subheading';
    }
    if (isTocLike(line, idx)) {
      return 'toc';
    }
    if (line.isMono || /^(root@|kali@|\$\s|#\s|sudo\s|apt\s|git\s|cd\s)/.test(line.plainText)) {
      return 'code';
    }
    if (/^([•●◦▪▫▸\-*]|\d+[.)])\s+/.test(line.plainText)) {
      return 'list';
    }
    return 'paragraph';
  }

  function makeBlock(type, line) {
    if (type === 'table') return { type: 'table', rows: [line.cells] };
    if (type === 'toc') {
      const indent = Math.max(0, Math.round((line.minX - minPageLeft) / 14));
      return { type: 'toc', indent: Math.min(indent, 6), text: line.styledText };
    }
    return {
      type,
      text: type === 'code' ? line.plainText : line.styledText
    };
  }

  const blocks = [];
  let current = null;
  let prevLine = null;

  for (const item of filteredLines) {
    if (item.kind === 'figure_gap') {
      if (current) {
        blocks.push(current);
        current = null;
      }
      blocks.push({ type: 'figure_gap', pdfYTop: item.pdfYTop, pdfYBottom: item.pdfYBottom });
      prevLine = null;
      continue;
    }

    const curr = item.line;
    const currType = classifyLine(curr, item.origIdx);

    if (!current) {
      if (pageHasGraphics && !blocks.length && pageHeight - curr.y > 120) {
        blocks.push({ type: 'figure_gap', pdfYTop: pageHeight - 20, pdfYBottom: curr.y + curr.fontSize + 6 });
      }
      current = makeBlock(currType, curr);
      prevLine = curr;
      continue;
    }

    const gap = prevLine.y - curr.y;
    const isFigureGap = pageHasGraphics && gap > Math.max(70, medianGap * 4.2);
    const isBigGap = gap > medianGap * 1.32;
    const typeChanged = currType !== current.type;
    const isNewList = currType === 'list';
    const isToc = currType === 'toc' || current.type === 'toc';
    const isHeading = currType === 'heading' || currType === 'subheading';
    const isIndentedNewPara = curr.minX > prevLine.minX + 10;
    const prevShortEnd =
      prevLine.maxX < maxLineRight * 0.78 && /[.!?:»"')\]…]$/.test(prevLine.plainText);

    if (isFigureGap) {
      blocks.push(current);
      blocks.push({
        type: 'figure_gap',
        pdfYTop: prevLine.y - 4,
        pdfYBottom: curr.y + curr.fontSize + 6
      });
      current = makeBlock(currType, curr);
    } else if (current.type === 'table' && currType === 'table' && gap < medianGap * 2.4) {
      current.rows.push(curr.cells);
    } else if (current.type === 'code' && currType === 'code' && !isBigGap) {
      current.text += '\n' + curr.plainText;
    } else if (typeChanged || isBigGap || isNewList || isToc || isHeading || isIndentedNewPara || prevShortEnd) {
      blocks.push(current);
      current = makeBlock(currType, curr);
    } else if (current.text.endsWith('-') && !current.text.endsWith(' -')) {
      current.text = current.text.slice(0, -1) + curr.styledText;
    } else {
      current.text += ' ' + curr.styledText;
    }
    prevLine = curr;
  }

  if (current && (current.type === 'table' || (current.text && current.text.trim()))) {
    blocks.push(current);
  }

  const lastLine = textLines[textLines.length - 1];
  if (pageHasGraphics && lastLine.y > 120 && (!blocks.length || blocks[blocks.length - 1].type !== 'figure_gap')) {
    blocks.push({ type: 'figure_gap', pdfYTop: lastLine.y - 4, pdfYBottom: 24 });
  }

  // Normalize table column counts
  for (const b of blocks) {
    if (b.type === 'table' && b.rows.length) {
      const maxCols = Math.max(...b.rows.map((r) => r.length));
      b.rows = b.rows.map((r) => {
        const copy = [...r];
        while (copy.length < maxCols) copy.push('');
        return copy;
      });
    }
  }

  return await resolveFigureGaps(page, blocks, pageHasGraphics);
}

async function resolveFigureGaps(page, blocks, pageHasGraphics = true) {
  const gaps = blocks.filter((b) => b.type === 'figure_gap');
  if (!gaps.length || !pageHasGraphics) return blocks.filter((b) => b.type !== 'figure_gap');

  try {

    const viewport = page.getViewport({ scale: 1.35 });
    const fullCanvas = document.createElement('canvas');
    fullCanvas.width = Math.floor(viewport.width);
    fullCanvas.height = Math.floor(viewport.height);
    const fullCtx = fullCanvas.getContext('2d', { willReadFrequently: true });
    fullCtx.fillStyle = '#ffffff';
    fullCtx.fillRect(0, 0, fullCanvas.width, fullCanvas.height);
    await page.render({ canvasContext: fullCtx, viewport }).promise;

    const resolved = [];
    for (const b of blocks) {
      if (b.type !== 'figure_gap') {
        resolved.push(b);
        continue;
      }

      const vyTop = Math.max(0, Math.floor(viewport.convertToViewportPoint(0, b.pdfYTop)[1]));
      const vyBottom = Math.min(fullCanvas.height, Math.ceil(viewport.convertToViewportPoint(0, b.pdfYBottom)[1]));
      const cropH = vyBottom - vyTop;
      if (cropH < 50) continue;

      // Find tight bounding box of non-white pixels in this band
      const imgData = fullCtx.getImageData(0, vyTop, fullCanvas.width, cropH).data;
      let minX = fullCanvas.width;
      let maxX = 0;
      let minY = cropH;
      let maxY = 0;
      let nonWhiteCount = 0;

      for (let y = 0; y < cropH; y += 2) {
        for (let x = 0; x < fullCanvas.width; x += 2) {
          const idx = (y * fullCanvas.width + x) * 4;
          if (imgData[idx] < 242 || imgData[idx + 1] < 242 || imgData[idx + 2] < 242) {
            nonWhiteCount++;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }

      if (nonWhiteCount < 40 || maxX <= minX || maxY <= minY) continue;

      const pad = 10;
      const sx = Math.max(0, minX - pad);
      const sy = Math.max(0, vyTop + minY - pad);
      const sw = Math.min(fullCanvas.width - sx, maxX - minX + pad * 2);
      const sh = Math.min(fullCanvas.height - sy, maxY - minY + pad * 2);
      if (sw < 30 || sh < 30) continue;

      const cropCanvas = document.createElement('canvas');
      cropCanvas.width = sw;
      cropCanvas.height = sh;
      cropCanvas.getContext('2d').drawImage(fullCanvas, sx, sy, sw, sh, 0, 0, sw, sh);

      resolved.push({
        type: 'figure',
        dataUrl: cropCanvas.toDataURL('image/webp', 0.88)
      });
    }

    fullCanvas.width = 0;
    fullCanvas.height = 0;
    return resolved;
  } catch (err) {
    console.warn('Figure extraction skipped:', err);
    return blocks.filter((b) => b.type !== 'figure_gap');
  }
}

/**
 * Escape all HTML and re-enable ONLY safe <b> and <i> tags (preserving bold/italic from translation).
 */
function formatSafeInlineHtml(raw) {
  const normalized = (raw || '')
    .replace(/<\s*b\s*>/gi, '__B_OPEN__')
    .replace(/<\s*\/\s*b\s*>/gi, '__B_CLOSE__')
    .replace(/<\s*i\s*>/gi, '__I_OPEN__')
    .replace(/<\s*\/\s*i\s*>/gi, '__I_CLOSE__');

  return escapeHtml(normalized)
    .replace(/__B_OPEN__/g, '<strong>')
    .replace(/__B_CLOSE__/g, '</strong>')
    .replace(/__I_OPEN__/g, '<em>')
    .replace(/__I_CLOSE__/g, '</em>');
}

function renderBlocksToContainer(blocks, container) {
  container.innerHTML = '';
  let currentUl = null;

  for (const b of blocks) {
    if (b.type === 'list') {
      if (!currentUl) {
        currentUl = document.createElement('ul');
        container.appendChild(currentUl);
      }
      const li = document.createElement('li');
      const cleaned = b.text.replace(/^(<b>|<i>)*[•●◦▪▫▸\-*]\s+/, '$1');
      li.innerHTML = formatSafeInlineHtml(cleaned);
      currentUl.appendChild(li);
      continue;
    }

    currentUl = null;

    if (b.type === 'table' && Array.isArray(b.rows) && b.rows.length) {
      const wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      const table = document.createElement('table');
      const thead = document.createElement('thead');
      const tbody = document.createElement('tbody');

      b.rows.forEach((row, rIdx) => {
        const tr = document.createElement('tr');
        row.forEach((cell) => {
          const el = document.createElement(rIdx === 0 ? 'th' : 'td');
          el.innerHTML = formatSafeInlineHtml(cell);
          tr.appendChild(el);
        });
        if (rIdx === 0) thead.appendChild(tr);
        else tbody.appendChild(tr);
      });

      table.appendChild(thead);
      if (tbody.children.length) table.appendChild(tbody);
      wrap.appendChild(table);
      container.appendChild(wrap);
    } else if (b.type === 'figure' && b.dataUrl) {
      const wrap = document.createElement('div');
      wrap.className = 'figure-wrap';
      const img = document.createElement('img');
      img.className = 'figure-img';
      img.src = b.dataUrl;
      img.alt = 'Figure extraite du document';
      wrap.appendChild(img);
      container.appendChild(wrap);
    } else if (b.type === 'toc') {
      const div = document.createElement('div');
      div.className = 'toc-line';
      if (b.indent) div.style.paddingLeft = `${b.indent * 16}px`;
      div.innerHTML = formatSafeInlineHtml(b.text);
      container.appendChild(div);
    } else if (b.type === 'heading') {
      const h3 = document.createElement('h3');
      h3.innerHTML = formatSafeInlineHtml(b.text);
      container.appendChild(h3);
    } else if (b.type === 'subheading') {
      const h4 = document.createElement('h4');
      h4.innerHTML = formatSafeInlineHtml(b.text);
      container.appendChild(h4);
    } else if (b.type === 'code') {
      const pre = document.createElement('pre');
      pre.className = 'code-block';
      const code = document.createElement('code');
      code.textContent = b.text;
      pre.appendChild(code);
      container.appendChild(pre);
    } else {
      const p = document.createElement('p');
      p.innerHTML = formatSafeInlineHtml(b.text);
      container.appendChild(p);
    }
  }
}

// --- Translation Queue ---
function enqueueTranslation(pageNum, highPriority = false) {
  if (translationQueue.includes(pageNum)) {
    if (highPriority) {
      translationQueue = [pageNum, ...translationQueue.filter((p) => p !== pageNum)];
    }
    return;
  }
  if (highPriority) {
    translationQueue.unshift(pageNum);
  } else {
    translationQueue.push(pageNum);
  }
  processQueue();
}

async function processQueue() {
  while (activeTranslations < MAX_CONCURRENT_TRANSLATIONS && translationQueue.length > 0) {
    const pageNum = translationQueue.shift();
    const state = pageStates.get(pageNum);
    if (!state || state.translated || state.translating) continue;

    activeTranslations++;
    translatePage(pageNum).finally(() => {
      activeTranslations--;
      processQueue();
    });
  }
}

async function translatePage(pageNum) {
  const state = pageStates.get(pageNum);
  if (!state || !pdfDoc) return;

  state.translating = true;
  const statusEl = state.trPane.querySelector('.tr-status');
  const contentEl = state.trPane.querySelector('.translation-content');

  statusEl.textContent = 'Traduction...';
  contentEl.innerHTML = `
    <div class="skeleton-line"></div>
    <div class="skeleton-line med"></div>
    <div class="skeleton-line"></div>
    <div class="skeleton-line short"></div>
  `;

  try {
    const blocks = await extractStructuredBlocksFromPage(pageNum);
    if (!blocks.length) {
      contentEl.innerHTML = `<p class="empty-page-note">Aucun texte détecté sur cette page (page blanche ou image).</p>`;
      statusEl.textContent = 'Vide';
      state.translatedBlocks = [];
      state.translated = true;
      state.translating = false;
      return;
    }

    const translated = await translateBlocks(blocks, settings);
    state.translatedBlocks = translated;
    renderBlocksToContainer(translated, contentEl);

    statusEl.textContent = 'Traduit';
    state.translated = true;
  } catch (err) {
    console.error(`Translation error page ${pageNum}:`, err);
    statusEl.textContent = 'Erreur';
    contentEl.innerHTML = `
      <p class="empty-page-note">Erreur de traduction : ${escapeHtml(err.message || 'Erreur inconnue')}</p>
      <button class="retry-btn">Réessayer</button>
    `;
    contentEl.querySelector('.retry-btn')?.addEventListener('click', () => {
      state.translated = false;
      translatePage(pageNum);
    });
  } finally {
    state.translating = false;
  }
}

// --- Toolbar & Controls ---
function jumpToPage(pageNum) {
  const state = pageStates.get(pageNum);
  if (state) {
    state.row.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

pageInput.addEventListener('change', () => {
  const val = parseInt(pageInput.value, 10);
  if (!pdfDoc || isNaN(val)) return;
  const clamped = Math.max(1, Math.min(pdfDoc.numPages, val));
  pageInput.value = clamped;
  jumpToPage(clamped);
});

modeButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    settings.viewMode = btn.dataset.mode;
    applySettingsToUI();
    saveSettings();
    if (settings.viewMode !== 'translation') {
      for (const [pageNum, state] of pageStates.entries()) {
        if (state.visible && !state.canvasRendered) {
          renderPdfPage(pageNum);
        }
      }
    }
  });
});

btnAutoTranslate.addEventListener('click', () => {
  settings.autoTranslate = !settings.autoTranslate;
  applySettingsToUI();
  saveSettings();
  if (settings.autoTranslate) {
    // Trigger translation for currently visible pages
    for (const [pageNum, state] of pageStates.entries()) {
      if (state.visible && !state.translated && !state.translating) {
        enqueueTranslation(pageNum, true);
      }
    }
  }
});

btnFontDec.addEventListener('click', () => {
  settings.fontSize = Math.max(12, settings.fontSize - 1);
  applySettingsToUI();
  saveSettings();
});

btnFontInc.addEventListener('click', () => {
  settings.fontSize = Math.min(26, settings.fontSize + 1);
  applySettingsToUI();
  saveSettings();
});

themeSelect.addEventListener('change', () => {
  settings.theme = themeSelect.value;
  applySettingsToUI();
  saveSettings();
});

// Settings Modal
btnSettings.addEventListener('click', () => settingsModal.classList.remove('hidden'));
btnCloseSettings.addEventListener('click', () => settingsModal.classList.add('hidden'));
settingsModal.querySelector('.modal-backdrop').addEventListener('click', () => {
  settingsModal.classList.add('hidden');
});

setEngine.addEventListener('change', () => {
  geminiKeyField.classList.toggle('hidden', setEngine.value !== 'gemini');
});

btnClearCache.addEventListener('click', () => {
  clearTranslationCache();
  for (const state of pageStates.values()) {
    state.translated = false;
  }
  showToast('Cache de traduction vidé');
});

btnSaveSettings.addEventListener('click', async () => {
  const engineChanged =
    settings.engine !== setEngine.value ||
    settings.sourceLang !== setSourceLang.value ||
    settings.targetLang !== setTargetLang.value;

  settings.sourceLang = setSourceLang.value;
  settings.targetLang = setTargetLang.value;
  settings.engine = setEngine.value;
  settings.geminiApiKey = setGeminiKey.value.trim();

  await saveSettings();
  applySettingsToUI();
  settingsModal.classList.add('hidden');

  if (engineChanged) {
    clearTranslationCache();
    for (const [pageNum, state] of pageStates.entries()) {
      state.translated = false;
      state.translatedBlocks = null;
      if (state.visible && settings.autoTranslate) {
        enqueueTranslation(pageNum, true);
      }
    }
  }
  showToast('Paramètres enregistrés');
});

// --- Download / Export Book ---
function countTranslatedPages() {
  let count = 0;
  for (const state of pageStates.values()) {
    if (state.translated && state.translatedBlocks?.length) count++;
  }
  return count;
}

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildStandaloneHtmlBook(scope) {
  const dir = settings.targetLang === 'ar' ? 'rtl' : 'ltr';
  const sections = [];

  for (let i = 1; i <= pdfDoc.numPages; i++) {
    const state = pageStates.get(i);
    if (!state?.translatedBlocks?.length) {
      if (scope === 'translated') continue;
      continue;
    }
    let bodyHtml = '';
    let inList = false;
    for (const b of state.translatedBlocks) {
      if (b.type === 'list') {
        if (!inList) {
          bodyHtml += '<ul>\n';
          inList = true;
        }
        const cleaned = b.text.replace(/^(<b>|<i>)*[•●◦▪▫▸\-*]\s+/, '$1');
        bodyHtml += `<li>${formatSafeInlineHtml(cleaned)}</li>\n`;
        continue;
      }
      if (inList) {
        bodyHtml += '</ul>\n';
        inList = false;
      }
      if (b.type === 'table' && Array.isArray(b.rows) && b.rows.length) {
        bodyHtml += '<div class="table-wrap"><table>\n';
        b.rows.forEach((row, rIdx) => {
          const tag = rIdx === 0 ? 'th' : 'td';
          const cellsHtml = row.map((c) => `<${tag}>${formatSafeInlineHtml(c)}</${tag}>`).join('');
          bodyHtml += `<tr>${cellsHtml}</tr>\n`;
        });
        bodyHtml += '</table></div>\n';
      } else if (b.type === 'figure' && b.dataUrl) {
        bodyHtml += `<div class="figure-wrap" style="text-align:center;margin:1em 0;"><img src="${b.dataUrl}" style="max-width:100%;height:auto;border-radius:6px;border:1px solid #cbd5e1;" alt="Figure"></div>\n`;
      } else if (b.type === 'toc') {
        const pad = b.indent ? ` style="padding-left:${b.indent * 16}px"` : '';
        bodyHtml += `<div class="toc-line"${pad}>${formatSafeInlineHtml(b.text)}</div>\n`;
      } else if (b.type === 'heading') {
        bodyHtml += `<h3>${formatSafeInlineHtml(b.text)}</h3>\n`;
      } else if (b.type === 'subheading') {
        bodyHtml += `<h4>${formatSafeInlineHtml(b.text)}</h4>\n`;
      } else if (b.type === 'code') {
        bodyHtml += `<pre><code>${escapeHtml(b.text)}</code></pre>\n`;
      } else {
        bodyHtml += `<p>${formatSafeInlineHtml(b.text)}</p>\n`;
      }
    }
    if (inList) bodyHtml += '</ul>\n';

    sections.push(`<section class="page">
  <div class="page-label">Page ${i}</div>
  ${bodyHtml}
</section>`);
  }

  return `<!DOCTYPE html>
<html lang="${escapeHtml(settings.targetLang)}" dir="${dir}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(currentBookTitle)} (${escapeHtml(settings.targetLang.toUpperCase())})</title>
  <style>
    body { font-family: Georgia, "Times New Roman", serif; max-width: 780px; margin: 0 auto; padding: 28px 18px; line-height: 1.72; color: #1e293b; background: #fbfaf7; }
    h1 { font-family: system-ui, sans-serif; font-size: 1.8em; border-bottom: 2px solid #cbd5e1; padding-bottom: 10px; margin-bottom: 28px; }
    h3, h4 { font-family: system-ui, sans-serif; margin-top: 1.2em; color: #0f172a; }
    .page { margin-bottom: 36px; padding-bottom: 20px; border-bottom: 1px dashed #e2e8f0; }
    .page-label { font-family: system-ui, sans-serif; font-size: 12px; color: #64748b; margin-bottom: 10px; }
    p { text-align: justify; margin: 0 0 1em; }
    ul { margin: 0.5em 0 1em 1.5em; }
    li { margin-bottom: 0.4em; }
    pre { background: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 6px; padding: 10px 12px; overflow-x: auto; font-size: 0.88em; direction: ltr; text-align: left; }
    .table-wrap { overflow-x: auto; margin: 0.8em 0 1.2em; }
    table { width: 100%; border-collapse: collapse; font-family: system-ui, sans-serif; font-size: 0.9em; }
    th, td { border: 1px solid #cbd5e1; padding: 7px 10px; text-align: left; vertical-align: top; }
    th { background: #f1f5f9; font-weight: 600; }
    @media print { .page { page-break-after: always; border-bottom: none; } }
  </style>
</head>
<body>
  <h1>${escapeHtml(currentBookTitle)}</h1>
  ${sections.join('\n')}
</body>
</html>`;
}

function closeDownloadModal() {
  cancelExportRequested = true;
  downloadModal.classList.add('hidden');
  dlProgressWrap.classList.add('hidden');
  btnStartDownload.disabled = false;
}

btnDownload.addEventListener('click', () => {
  if (!pdfDoc) return;
  const translatedCount = countTranslatedPages();
  downloadSummary.textContent = `${translatedCount} sur ${pdfDoc.numPages} pages sont déjà traduites.`;
  dlProgressWrap.classList.add('hidden');
  btnStartDownload.disabled = false;
  cancelExportRequested = false;
  downloadModal.classList.remove('hidden');
});

btnCloseDownload.addEventListener('click', closeDownloadModal);
btnCancelDownload.addEventListener('click', closeDownloadModal);
downloadModal.querySelector('.modal-backdrop').addEventListener('click', closeDownloadModal);

btnStartDownload.addEventListener('click', async () => {
  if (!pdfDoc) return;
  const scope = dlScope.value;
  const format = dlFormat.value;
  cancelExportRequested = false;

  if (scope === 'all') {
    btnStartDownload.disabled = true;
    dlProgressWrap.classList.remove('hidden');
    for (let i = 1; i <= pdfDoc.numPages; i++) {
      if (cancelExportRequested) return;
      const state = pageStates.get(i);
      if (state && !state.translated) {
        await translatePage(i);
      }
      const pct = Math.round((i / pdfDoc.numPages) * 100);
      dlProgressFill.style.width = `${pct}%`;
      dlProgressText.textContent = `${i} / ${pdfDoc.numPages} pages`;
    }
  } else if (countTranslatedPages() === 0) {
    showToast('Aucune page traduite pour le moment. Faites défiler ou choisissez "Tout le livre".', 3500);
    return;
  }

  if (cancelExportRequested) return;

  if (format === 'pdf') {
    downloadModal.classList.add('hidden');
    showToast('Astuce : choisissez "Enregistrer au format PDF" dans la fenêtre d’impression.', 4000);
    setTimeout(() => window.print(), 250);
  } else {
    const htmlContent = buildStandaloneHtmlBook(scope);
    const blob = new Blob([htmlContent], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${currentBookTitle}_${settings.targetLang}.html`;
    a.click();
    URL.revokeObjectURL(url);
    downloadModal.classList.add('hidden');
    showToast('Livre traduit téléchargé !');
  }
  btnStartDownload.disabled = false;
});

init();

