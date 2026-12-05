// Translation engine with batching, caching, rate-limit protection, and multiple providers

const memoryCache = new Map();
let chromeTranslatorInstance = null;
let chromeTranslatorPair = '';
let chromeTranslatorDisabled = false;

function hashText(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Group an array of paragraphs into batches under maxLen characters
 * so an entire page is translated in 1-2 requests instead of 20+.
 */
function batchParagraphs(paragraphs, maxLen = 1800) {
  const batches = [];
  let current = [];
  let currentLen = 0;

  for (const p of paragraphs) {
    if (p.length > maxLen) {
      if (current.length) {
        batches.push(current);
        current = [];
        currentLen = 0;
      }
      batches.push([p]);
      continue;
    }
    const addedLen = p.length + (current.length ? 2 : 0);
    if (currentLen + addedLen > maxLen && current.length) {
      batches.push(current);
      current = [p];
      currentLen = p.length;
    } else {
      current.push(p);
      currentLen += addedLen;
    }
  }
  if (current.length) batches.push(current);
  return batches;
}

function chunkText(text, maxLen = 1500) {
  if (text.length <= maxLen) return [text];
  const chunks = [];
  let remaining = text;

  while (remaining.length > maxLen) {
    let splitIdx = remaining.lastIndexOf('\n', maxLen);
    if (splitIdx < maxLen * 0.4) {
      const slice = remaining.slice(0, maxLen);
      const match = slice.match(/^[\s\S]*[.!?]["'»)\]]?\s/);
      if (match && match[0].length > maxLen * 0.3) {
        splitIdx = match[0].length;
      } else {
        splitIdx = remaining.lastIndexOf(' ', maxLen);
      }
    }
    if (splitIdx <= 0) splitIdx = maxLen;
    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

async function translateWithChromeBuiltIn(text, sourceLang, targetLang) {
  if (chromeTranslatorDisabled || !('Translator' in self)) return null;
  const pair = `${sourceLang}->${targetLang}`;
  try {
    if (!chromeTranslatorInstance || chromeTranslatorPair !== pair) {
      const availability = await self.Translator.availability({
        sourceLanguage: sourceLang,
        targetLanguage: targetLang
      });
      if (availability === 'unavailable') return null;
      chromeTranslatorInstance = await self.Translator.create({
        sourceLanguage: sourceLang,
        targetLanguage: targetLang
      });
      chromeTranslatorPair = pair;
    }
    return await chromeTranslatorInstance.translate(text);
  } catch (err) {
    // Prevent repeated "translation service count exceeded the limitation" errors
    chromeTranslatorDisabled = true;
    chromeTranslatorInstance = null;
    console.warn('Chrome local translator disabled:', err?.message || err);
    return null;
  }
}

async function fetchGoogleGtx(text, sourceLang, targetLang, attempt = 0) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sourceLang)}&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(text)}`;
  const resp = await fetch(url);
  if (resp.status === 429 && attempt < 2) {
    await sleep(1200 * (attempt + 1));
    return fetchGoogleGtx(text, sourceLang, targetLang, attempt + 1);
  }
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  return (data[0] || []).map((seg) => seg[0] || '').join('');
}

async function translateBatchWithGoogleGtx(paragraphs, sourceLang, targetLang) {
  const batches = batchParagraphs(paragraphs, 1800);
  const allTranslated = [];

  for (let b = 0; b < batches.length; b++) {
    const batch = batches[b];
    if (batch.length === 1 && batch[0].length > 1800) {
      const chunks = chunkText(batch[0], 1500);
      const parts = [];
      for (const c of chunks) {
        parts.push(await fetchGoogleGtx(c, sourceLang, targetLang));
      }
      allTranslated.push(parts.join(' '));
    } else {
      const joined = batch.join('\n\n');
      const translated = await fetchGoogleGtx(joined, sourceLang, targetLang);
      const split = translated.split(/\n\s*\n/);
      if (split.length === batch.length) {
        allTranslated.push(...split.map((s) => s.trim()));
      } else {
        // Keep clean paragraph alignment even if newlines shifted
        allTranslated.push(translated.trim());
      }
    }
    if (b < batches.length - 1) await sleep(200);
  }

  return allTranslated;
}

async function translateWithMyMemory(text, sourceLang, targetLang) {
  const chunks = chunkText(text, 450);
  const results = [];
  for (const chunk of chunks) {
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(chunk)}&langpair=${encodeURIComponent(sourceLang)}|${encodeURIComponent(targetLang)}`;
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`MyMemory HTTP ${resp.status}`);
    const data = await resp.json();
    if (data.responseStatus !== 200) {
      throw new Error(data.responseDetails || 'MyMemory error');
    }
    results.push(data.responseData.translatedText);
  }
  return results.join(' ');
}

async function translateWithGemini(paragraphs, sourceLang, targetLang, apiKey) {
  if (!apiKey) throw new Error('Clé API Gemini manquante');
  const numbered = paragraphs.map((p, i) => `[P${i + 1}] ${p}`).join('\n\n');
  const prompt = `Traduis les paragraphes suivants de ${sourceLang} vers ${targetLang} (français naturel, fluide et littéraire adapté à un livre).
Conserve EXACTEMENT les marqueurs [P1], [P2], etc. au début de chaque paragraphe traduit, sans ajouter de commentaire ni d'introduction.

${numbered}`;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2 }
    })
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Gemini API (${resp.status}): ${errText.slice(0, 150)}`);
  }

  const data = await resp.json();
  const output = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  if (!output) throw new Error('Réponse Gemini vide');

  const parsed = new Array(paragraphs.length).fill('');
  const regex = /\[P(\d+)\]\s*([\s\S]*?)(?=\n*\[P\d+\]|$)/g;
  let match;
  let matchedAny = false;
  while ((match = regex.exec(output)) !== null) {
    const idx = parseInt(match[1], 10) - 1;
    if (idx >= 0 && idx < paragraphs.length) {
      parsed[idx] = match[2].trim();
      matchedAny = true;
    }
  }

  if (!matchedAny) {
    const parts = output.split(/\n\s*\n/);
    return paragraphs.map((_, i) => (parts[i] || output).trim());
  }

  return parsed.map((p, i) => p || paragraphs[i]);
}

/**
 * Translate an array of paragraphs for a page, using cache, batching, and selected engine.
 * @param {string[]} paragraphs
 * @param {object} settings
 * @returns {Promise<string[]>}
 */
export async function translateParagraphs(paragraphs, settings) {
  if (!paragraphs.length) return [];
  const {
    engine = 'auto',
    sourceLang = 'en',
    targetLang = 'fr',
    geminiApiKey = ''
  } = settings;

  const cacheKey = `${engine}:${sourceLang}:${targetLang}:${hashText(paragraphs.join('\n---\n'))}`;
  if (memoryCache.has(cacheKey)) {
    return memoryCache.get(cacheKey);
  }

  let translatedList;

  if (engine === 'gemini' && geminiApiKey) {
    translatedList = await translateWithGemini(paragraphs, sourceLang, targetLang, geminiApiKey);
  } else if (engine === 'local') {
    chromeTranslatorDisabled = false;
    const joined = paragraphs.join('\n\n');
    const tr = await translateWithChromeBuiltIn(joined, sourceLang, targetLang);
    if (!tr) {
      throw new Error('Traduction locale Chrome indisponible ou limite atteinte.');
    }
    const split = tr.split(/\n\s*\n/);
    translatedList = split.length === paragraphs.length ? split : [tr];
  } else {
    // Auto mode: batched Google GTX (1-2 requests per page) -> MyMemory fallback
    try {
      translatedList = await translateBatchWithGoogleGtx(paragraphs, sourceLang, targetLang);
    } catch {
      translatedList = [];
      for (const p of paragraphs) {
        const tr = await translateWithMyMemory(p, sourceLang, targetLang);
        translatedList.push(tr);
        await sleep(250);
      }
    }
  }

  memoryCache.set(cacheKey, translatedList);
  return translatedList;
}

export function clearTranslationCache() {
  memoryCache.clear();
}
