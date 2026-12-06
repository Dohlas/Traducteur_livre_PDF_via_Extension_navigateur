// Translation engine with batching, caching, rate-limit protection, and structure preservation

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

function batchParagraphs(paragraphs, maxLen = 1600) {
  const batches = [];
  let current = [];
  let currentLen = 0;

  for (const raw of paragraphs) {
    const p = raw.replace(/\s*\n+\s*/g, ' ').trim();
    if (!p) continue;
    if (p.length > maxLen) {
      if (current.length) {
        batches.push(current);
        current = [];
        currentLen = 0;
      }
      batches.push([p]);
      continue;
    }
    const addedLen = p.length + (current.length ? 1 : 0);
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
  const batches = batchParagraphs(paragraphs, 1600);
  const allTranslated = [];

  for (let b = 0; b < batches.length; b++) {
    const batch = batches[b];
    if (batch.length === 1 && batch[0].length > 1600) {
      const chunks = chunkText(batch[0], 1500);
      const parts = [];
      for (const c of chunks) {
        parts.push(await fetchGoogleGtx(c, sourceLang, targetLang));
      }
      allTranslated.push(parts.join(' '));
    } else {
      // Join single-line paragraphs with '\n' so gtx preserves 1 line per paragraph
      const joined = batch.join('\n');
      const translated = await fetchGoogleGtx(joined, sourceLang, targetLang);
      const split = translated.split(/\n+/).map((s) => s.trim()).filter(Boolean);
      if (split.length === batch.length) {
        allTranslated.push(...split);
      } else {
        // Fallback: keep all split lines rather than collapsing into 1 giant block
        allTranslated.push(...split);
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
  const prompt = `Traduis les passages suivants de ${sourceLang} vers ${targetLang} (style naturel, fluide et fidèle à un livre).
Conserve EXACTEMENT les marqueurs [P1], [P2], etc. au début de chaque passage traduit, ainsi que les balises <b>...</b> et <i>...</i> si elles sont présentes, sans ajouter de commentaire ni d'introduction.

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
    const parts = output.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean);
    return parts.length ? parts : [output.trim()];
  }

  return parsed.map((p, i) => p || paragraphs[i]);
}

/**
 * Translate structured blocks ({ type, text } or { type: 'table', rows })
 * while keeping code blocks untouched and preserving headings, lists, tables, and bold/italic tags.
 */
export async function translateBlocks(blocks, settings) {
  if (!blocks.length) return [];
  const {
    engine = 'auto',
    sourceLang = 'en',
    targetLang = 'fr',
    geminiApiKey = ''
  } = settings;

  // Collect translatable slots: either { kind: 'block', blockIdx } or { kind: 'cell', blockIdx, r, c }
  const slots = [];
  const textsToTranslate = [];

  blocks.forEach((b, blockIdx) => {
    if (b.type === 'table' && Array.isArray(b.rows)) {
      b.rows.forEach((row, r) => {
        row.forEach((cell, c) => {
          if (cell && cell.trim().length > 0) {
            slots.push({ kind: 'cell', blockIdx, r, c });
            textsToTranslate.push(cell);
          }
        });
      });
    } else if (b.type !== 'code' && b.type !== 'figure' && b.text && b.text.trim().length > 0) {
      slots.push({ kind: 'block', blockIdx });
      textsToTranslate.push(b.text);
    }
  });

  if (!textsToTranslate.length) {
    return blocks.map((b) => (b.type === 'table' ? { ...b, rows: b.rows.map((r) => [...r]) } : { ...b }));
  }

  const cacheKey = `${engine}:${sourceLang}:${targetLang}:${hashText(textsToTranslate.join('\n---\n'))}`;
  let translatedTexts;

  if (memoryCache.has(cacheKey)) {
    translatedTexts = memoryCache.get(cacheKey);
  } else {
    if (engine === 'gemini' && geminiApiKey) {
      translatedTexts = await translateWithGemini(textsToTranslate, sourceLang, targetLang, geminiApiKey);
    } else if (engine === 'local') {
      chromeTranslatorDisabled = false;
      const joined = textsToTranslate.map((t) => t.replace(/\s*\n+\s*/g, ' ').trim()).join('\n');
      const tr = await translateWithChromeBuiltIn(joined, sourceLang, targetLang);
      if (!tr) {
        throw new Error('Traduction locale Chrome indisponible ou limite atteinte.');
      }
      translatedTexts = tr.split(/\n+/).map((s) => s.trim()).filter(Boolean);
    } else {
      try {
        translatedTexts = await translateBatchWithGoogleGtx(textsToTranslate, sourceLang, targetLang);
      } catch {
        translatedTexts = [];
        for (const p of textsToTranslate) {
          const tr = await translateWithMyMemory(p, sourceLang, targetLang);
          translatedTexts.push(tr);
          await sleep(250);
        }
      }
    }
    memoryCache.set(cacheKey, translatedTexts);
  }

  // Reconstruct structured blocks
  const result = blocks.map((b) =>
    b.type === 'table' ? { ...b, rows: b.rows.map((r) => [...r]) } : { ...b }
  );

  if (translatedTexts.length === slots.length) {
    slots.forEach((slot, i) => {
      if (slot.kind === 'cell') {
        result[slot.blockIdx].rows[slot.r][slot.c] = translatedTexts[i];
      } else {
        result[slot.blockIdx].text = translatedTexts[i];
      }
    });
    return result;
  }

  // Fallback if line count shifted slightly
  const out = [];
  let tIdx = 0;
  for (let i = 0; i < result.length; i++) {
    const b = result[i];
    if (b.type === 'code' || b.type === 'figure') {
      out.push(b);
    } else if (b.type === 'table') {
      for (let r = 0; r < b.rows.length; r++) {
        for (let c = 0; c < b.rows[r].length; c++) {
          if (b.rows[r][c].trim() && tIdx < translatedTexts.length) {
            b.rows[r][c] = translatedTexts[tIdx++];
          }
        }
      }
      out.push(b);
    } else if (tIdx < translatedTexts.length) {
      out.push({ ...b, text: translatedTexts[tIdx++] });
    }
  }
  while (tIdx < translatedTexts.length) {
    out.push({ type: 'paragraph', text: translatedTexts[tIdx++] });
  }
  return out;
}

export function clearTranslationCache() {
  memoryCache.clear();
}
