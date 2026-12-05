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
  if (!items.length) return [];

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

  // Convert lines to structured line metadata
  const textLines = lines
    .map((line) => {
      line.items.sort((a, b) => a.transform[4] - b.transform[4]);
      let text = '';
      let prevEnd = null;
      let fontSizeSum = 0;
      let monoChars = 0;
      let totalChars = 0;

      for (const item of line.items) {
        const x = item.transform[4];
        if (prevEnd !== null && x - prevEnd > 2 && !text.endsWith(' ') && !item.str.startsWith(' ')) {
          text += ' ';
        }
        text += item.str;
        prevEnd = x + (item.width || 0);

        const len = item.str.trim().length;
        const h = Math.abs(item.transform[3]) || Math.abs(item.transform[0]) || 12;
        fontSizeSum += h * len;
        totalChars += len;

        const fontFamily = (styles[item.fontName]?.fontFamily || item.fontName || '').toLowerCase();
        if (/mono|courier|consolas|menlo|code|fixed/.test(fontFamily)) {
          monoChars += len;
        }
      }

      const cleanText = text.replace(/\s+/g, ' ').trim();
      const avgFontSize = totalChars > 0 ? fontSizeSum / totalChars : 12;
      const isMono = totalChars > 0 && monoChars / totalChars > 0.65;
      const minX = line.items[0].transform[4];
      const maxX = prevEnd || minX;

      return {
        y: line.y,
        minX,
        maxX,
        fontSize: avgFontSize,
        isMono,
        text: cleanText
      };
    })
    .filter((l) => l.text.length > 0);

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

  function classifyLine(line) {
    if (line.fontSize >= medianFont * 1.32 && line.text.length < 140) return 'heading';
    if (line.fontSize >= medianFont * 1.15 && line.text.length < 100 && !/[.]$/.test(line.text)) {
      return 'subheading';
    }
    if (line.isMono || /^(root@|kali@|\$\s|#\s|sudo\s|apt\s|git\s|cd\s)/.test(line.text)) {
      return 'code';
    }
    if (/^([•●◦▪▫▸\-*]|\d+[.)])\s+/.test(line.text)) {
      return 'list';
    }
    return 'paragraph';
  }

  const blocks = [];
  let current = {
    type: classifyLine(textLines[0]),
    text: textLines[0].text
  };

  for (let i = 1; i < textLines.length; i++) {
    const prev = textLines[i - 1];
    const curr = textLines[i];
    const currType = classifyLine(curr);
    const gap = prev.y - curr.y;

    const isBigGap = gap > medianGap * 1.32;
    const typeChanged = currType !== current.type;
    const isNewList = currType === 'list';
    const isHeading = currType === 'heading' || currType === 'subheading';
    const prevShortEnd =
      prev.maxX < maxLineRight * 0.78 && /[.!?:»"')\]…]$/.test(prev.text);

    if (current.type === 'code' && currType === 'code' && !isBigGap) {
      current.text += '\n' + curr.text;
    } else if (typeChanged || isBigGap || isNewList || isHeading || prevShortEnd) {
      blocks.push(current);
      current = { type: currType, text: curr.text };
    } else if (current.text.endsWith('-') && !current.text.endsWith(' -')) {
      current.text = current.text.slice(0, -1) + curr.text;
    } else {
      current.text += ' ' + curr.text;
    }
  }
  if (current.text.trim()) {
    blocks.push(current);
  }

  return blocks;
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
      li.textContent = b.text.replace(/^[•●◦▪▫▸\-*]\s+/, '');
      currentUl.appendChild(li);
      continue;
    }

    currentUl = null;

    if (b.type === 'heading') {
      const h3 = document.createElement('h3');
      h3.textContent = b.text;
      container.appendChild(h3);
    } else if (b.type === 'subheading') {
      const h4 = document.createElement('h4');
      h4.textContent = b.text;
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
      p.textContent = b.text;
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
        bodyHtml += `<li>${escapeHtml(b.text.replace(/^[•●◦▪▫▸\-*]\s+/, ''))}</li>\n`;
        continue;
      }
      if (inList) {
        bodyHtml += '</ul>\n';
        inList = false;
      }
      if (b.type === 'heading') {
        bodyHtml += `<h3>${escapeHtml(b.text)}</h3>\n`;
      } else if (b.type === 'subheading') {
        bodyHtml += `<h4>${escapeHtml(b.text)}</h4>\n`;
      } else if (b.type === 'code') {
        bodyHtml += `<pre><code>${escapeHtml(b.text)}</code></pre>\n`;
      } else {
        bodyHtml += `<p>${escapeHtml(b.text)}</p>\n`;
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

