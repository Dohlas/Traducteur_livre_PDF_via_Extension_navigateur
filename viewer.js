import * as pdfjsLib from './lib/pdf.min.mjs';
import { translateParagraphs, clearTranslationCache } from './translator.js';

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
const modeButtons = document.querySelectorAll('.seg-btn');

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
let currentBookKey = '';
let pageStates = new Map(); // pageNum -> { row, canvasRendered, translated, translating, visible }
let observer = null;
let translationQueue = [];
let activeTranslations = 0;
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
  btnAutoTranslate.textContent = settings.autoTranslate
    ? '⚡ Auto-traduction : ON'
    : '⚡ Auto-traduction : OFF';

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
    currentBookKey = `progress_${title}_${pdfDoc.numPages}`;

    bookTitleEl.textContent = title;
    document.title = `${title} — LectorFR`;
    pageTotalEl.textContent = `/ ${pdfDoc.numPages}`;
    pageInput.max = pdfDoc.numPages;
    pageInput.disabled = false;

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

// --- Smart Paragraph Extraction ---
async function extractParagraphsFromPage(pageNum) {
  const page = await pdfDoc.getPage(pageNum);
  const textContent = await page.getTextContent();
  const items = textContent.items.filter((item) => item.str && item.str.trim().length > 0);
  if (!items.length) return [];

  // Sort top-to-bottom, then left-to-right
  items.sort((a, b) => {
    const dy = b.transform[5] - a.transform[5];
    if (Math.abs(dy) > 3) return dy;
    return a.transform[4] - b.transform[4];
  });

  // Group into lines
  const lines = [];
  let currentLine = [];
  let currentY = null;

  for (const item of items) {
    const y = item.transform[5];
    const h = Math.abs(item.transform[3]) || 12;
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

  // Convert lines to text with x-bounds
  const textLines = lines.map((line) => {
    line.items.sort((a, b) => a.transform[4] - b.transform[4]);
    let text = '';
    let prevEnd = null;
    for (const item of line.items) {
      const x = item.transform[4];
      if (prevEnd !== null && x - prevEnd > 2 && !text.endsWith(' ') && !item.str.startsWith(' ')) {
        text += ' ';
      }
      text += item.str;
      prevEnd = x + (item.width || 0);
    }
    return {
      y: line.y,
      text: text.replace(/\s+/g, ' ').trim()
    };
  }).filter((l) => l.text.length > 0);

  if (!textLines.length) return [];

  // Estimate typical line spacing
  const gaps = [];
  for (let i = 1; i < textLines.length; i++) {
    const gap = textLines[i - 1].y - textLines[i].y;
    if (gap > 2 && gap < 60) gaps.push(gap);
  }
  gaps.sort((a, b) => a - b);
  const medianGap = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 16;

  // Group lines into paragraphs
  const paragraphs = [];
  let currentPara = textLines[0].text;

  for (let i = 1; i < textLines.length; i++) {
    const prev = textLines[i - 1];
    const curr = textLines[i];
    const gap = prev.y - curr.y;

    const isBigGap = gap > medianGap * 1.42;
    const prevEndsSentence = /[.!?]["'»)\]]?$/.test(prev.text);
    const isShortPrev = prev.text.length < 48 && prevEndsSentence;

    if (isBigGap || isShortPrev) {
      paragraphs.push(currentPara.trim());
      currentPara = curr.text;
    } else if (currentPara.endsWith('-') && !currentPara.endsWith(' -')) {
      // Join hyphenated word across line break
      currentPara = currentPara.slice(0, -1) + curr.text;
    } else {
      currentPara += ' ' + curr.text;
    }
  }
  if (currentPara.trim()) {
    paragraphs.push(currentPara.trim());
  }

  return paragraphs;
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
    const paragraphs = await extractParagraphsFromPage(pageNum);
    if (!paragraphs.length) {
      contentEl.innerHTML = `<p class="empty-page-note">Aucun texte détecté sur cette page (page blanche ou image).</p>`;
      statusEl.textContent = 'Vide';
      state.translated = true;
      state.translating = false;
      return;
    }

    const translated = await translateParagraphs(paragraphs, settings);
    contentEl.innerHTML = '';
    for (const para of translated) {
      const p = document.createElement('p');
      p.textContent = para;
      contentEl.appendChild(p);
    }

    statusEl.textContent = 'Traduit';
    state.translated = true;
  } catch (err) {
    console.error(`Translation error page ${pageNum}:`, err);
    statusEl.textContent = 'Erreur';
    contentEl.innerHTML = `
      <p class="empty-page-note">Erreur de traduction : ${err.message}</p>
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
      if (state.visible && settings.autoTranslate) {
        enqueueTranslation(pageNum, true);
      }
    }
  }
  showToast('Paramètres enregistrés');
});

init();
