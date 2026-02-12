const API_URL = "https://api.siliconflow.cn/v1/chat/completions";
const API_KEY = "sk-ltckpqwvrqptzihlultnihxwzjnnraprmfuxomrmjfvwssqo";
const SHORT_MODEL = "Qwen/Qwen2.5-7B-Instruct";
const LONG_MODEL = "deepseek-ai/DeepSeek-V3.2";
const FREE_TRANSLATOR_MODE = "prefer_free"; // off | prefer_free | only_free
const REQUEST_CHUNK_SIZE = 12;
const PARALLEL_REQUESTS = 4;
const RETRY_TIMES = 2;
const REQUEST_TIMEOUT_BASE_MS_SHORT = 15000;
const REQUEST_TIMEOUT_BASE_MS_LONG = 32000;
const REQUEST_TIMEOUT_PER_1K_MS = 4000;
const REQUEST_TIMEOUT_MAX_MS = 120000;
const SHORT_SENTENCE_MAX_CHARS = 72;
const FREE_PARALLEL_REQUESTS = 6;
const FREE_GOOGLE_TIMEOUT_MS = 12000;
const FREE_MICROSOFT_TIMEOUT_MS = 15000;
const MICROSOFT_TOKEN_URL = "https://edge.microsoft.com/translate/auth";
const DEFAULT_LANG_PREF = {
  preserveLang: "en",
  sourceLang: "zh-CN",
  targetLang: "vi"
};
const GOOGLE_LANG_MAP = {
  "zh-CN": "zh-CN",
  vi: "vi",
  en: "en",
  ja: "ja",
  ko: "ko",
  th: "th",
  ru: "ru"
};
const MICROSOFT_LANG_MAP = {
  "zh-CN": "zh-Hans",
  vi: "vi",
  en: "en",
  ja: "ja",
  ko: "ko",
  th: "th",
  ru: "ru"
};
const LLM_LANG_LABELS = {
  "zh-CN": "Simplified Chinese",
  vi: "Vietnamese",
  en: "English",
  ja: "Japanese",
  ko: "Korean",
  th: "Thai",
  ru: "Russian"
};

const activeControllers = new Set();
let microsoftTokenCache = {
  token: "",
  expiresAt: 0
};
const normalizeLangCode = (value) => {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return "";
  if (raw === "zh" || raw === "zh-cn" || raw === "zh_hans") return "zh-CN";
  if (raw === "vi") return "vi";
  if (raw === "en") return "en";
  if (raw === "ja") return "ja";
  if (raw === "ko") return "ko";
  if (raw === "th") return "th";
  if (raw === "ru") return "ru";
  return "";
};
const normalizeLangPrefs = (options = {}) => {
  const preserveLang = normalizeLangCode(options.preserveLang) || DEFAULT_LANG_PREF.preserveLang;
  const sourceLang = normalizeLangCode(options.sourceLang) || DEFAULT_LANG_PREF.sourceLang;
  const targetLang = normalizeLangCode(options.targetLang) || DEFAULT_LANG_PREF.targetLang;
  return { preserveLang, sourceLang, targetLang };
};
const getLlmLangLabel = (code) => LLM_LANG_LABELS[code] || String(code || "");
const canUseFreeServices = (sourceLang, targetLang) => {
  return Boolean(GOOGLE_LANG_MAP[sourceLang] && GOOGLE_LANG_MAP[targetLang] && MICROSOFT_LANG_MAP[sourceLang] && MICROSOFT_LANG_MAP[targetLang]);
};
const buildMicrosoftTranslateUrl = (sourceLang, targetLang) => {
  const from = MICROSOFT_LANG_MAP[sourceLang] || MICROSOFT_LANG_MAP[DEFAULT_LANG_PREF.sourceLang];
  const to = MICROSOFT_LANG_MAP[targetLang] || MICROSOFT_LANG_MAP[DEFAULT_LANG_PREF.targetLang];
  return `https://api-edge.cognitive.microsofttranslator.com/translate?from=${encodeURIComponent(
    from
  )}&to=${encodeURIComponent(to)}&api-version=3.0&textType=plain`;
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message) {
    return false;
  }

  if (message.type === "zhvi.reset") {
    const aborted = abortActiveRequests();
    sendResponse({ ok: true, aborted });
    return false;
  }

  if (message.type !== "zhvi.translate") {
    return false;
  }

  translateBatch(message.items, {
    forceFresh: Boolean(message.forceFresh),
    context: String(message.context || ""),
    preferSingleRequest: Boolean(message.preferSingleRequest),
    sourceLang: String(message.sourceLang || ""),
    targetLang: String(message.targetLang || ""),
    preserveLang: String(message.preserveLang || "")
  })
    .then((translations) => {
      sendResponse({ ok: true, translations });
    })
    .catch((error) => {
      sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) });
    });

  return true;
});

async function translateBatch(items, options = {}) {
  const cleanItems = normalizeItems(items);
  if (cleanItems.length === 0) {
    throw new Error("No source texts.");
  }
  const langs = normalizeLangPrefs(options);
  const mergedOptions = { ...options, ...langs };

  const freeSupported = canUseFreeServices(langs.sourceLang, langs.targetLang);
  if (FREE_TRANSLATOR_MODE === "only_free" && !freeSupported) {
    throw new Error(`Free translation does not support this language pair: ${langs.sourceLang} -> ${langs.targetLang}`);
  }

  if (FREE_TRANSLATOR_MODE !== "off" && freeSupported) {
    try {
      return await translateBatchByFreeServices(cleanItems, mergedOptions);
    } catch (freeError) {
      if (FREE_TRANSLATOR_MODE === "only_free") {
        throw freeError;
      }
      // Fall through to LLM pipeline for reliability.
    }
  }

  return translateBatchByLlm(cleanItems, mergedOptions);
}

async function translateBatchByLlm(cleanItems, options = {}) {
  if (options.preferSingleRequest) {
    const model = pickModelForContext(options.context, cleanItems);
    const single = await requestChunkWithRetry(cleanItems, RETRY_TIMES, {
      forceFresh: Boolean(options.forceFresh),
      model,
      context: String(options.context || ""),
      sourceLang: String(options.sourceLang || DEFAULT_LANG_PREF.sourceLang),
      targetLang: String(options.targetLang || DEFAULT_LANG_PREF.targetLang),
      preserveLang: String(options.preserveLang || DEFAULT_LANG_PREF.preserveLang)
    });
    for (const source of cleanItems) {
      if (!Object.prototype.hasOwnProperty.call(single, source.id)) {
        throw new Error(`Missing translation for id=${source.id}`);
      }
    }
    return single;
  }

  const merged = {};
  const forceFresh = Boolean(options.forceFresh);
  const routed = routeItemsByModel(cleanItems);

  await Promise.all([
    translateGroup(routed.short, SHORT_MODEL, forceFresh, merged, options),
    translateGroup(routed.long, LONG_MODEL, forceFresh, merged, options)
  ]);

  for (const source of cleanItems) {
    if (!Object.prototype.hasOwnProperty.call(merged, source.id)) {
      throw new Error(`Missing translation for id=${source.id}`);
    }
  }

  return merged;
}

async function translateBatchByFreeServices(cleanItems, options = {}) {
  const merged = {};
  await runPool(cleanItems, FREE_PARALLEL_REQUESTS, async (item) => {
    const text = String(item?.text ?? "");
    const id = String(item?.id ?? "");
    merged[id] = await translateSingleByFreeChain(text, options);
  });
  return merged;
}

async function translateSingleByFreeChain(text, options = {}) {
  const source = String(text ?? "");
  if (!source.trim()) return "";

  const useMicrosoftFirst = source.length > 1200;
  let e1 = null;
  let e2 = null;
  if (useMicrosoftFirst) {
    try {
      return await translateByMicrosoftFree(source, options);
    } catch (error) {
      e1 = error;
    }
    try {
      return await translateByGoogleFree(source, options);
    } catch (error) {
      e2 = error;
    }
  } else {
    try {
      return await translateByGoogleFree(source, options);
    } catch (error) {
      e1 = error;
    }
    try {
      return await translateByMicrosoftFree(source, options);
    } catch (error) {
      e2 = error;
    }
  }
  throw new Error(
    `Free translation failed: google/microsoft unavailable; e1=${String(e1?.message || e1 || "")}; e2=${String(
      e2?.message || e2 || ""
    )}`
  );
}

async function translateByGoogleFree(text, options = {}) {
  const sourceLang = String(options.sourceLang || DEFAULT_LANG_PREF.sourceLang);
  const targetLang = String(options.targetLang || DEFAULT_LANG_PREF.targetLang);
  const url = new URL("https://translate.googleapis.com/translate_a/single");
  url.searchParams.set("client", "gtx");
  url.searchParams.set("sl", GOOGLE_LANG_MAP[sourceLang] || GOOGLE_LANG_MAP[DEFAULT_LANG_PREF.sourceLang]);
  url.searchParams.set("tl", GOOGLE_LANG_MAP[targetLang] || GOOGLE_LANG_MAP[DEFAULT_LANG_PREF.targetLang]);
  url.searchParams.set("dt", "t");
  url.searchParams.set("q", String(text));

  const { response } = await fetchWithTimeout({
    url: url.toString(),
    timeoutMs: FREE_GOOGLE_TIMEOUT_MS,
    options: {
      method: "GET"
    }
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`Google free ${response.status}: ${errText || "request failed"}`);
  }

  const data = await response.json();
  const translated = extractGoogleTranslatedText(data);
  if (!translated) {
    throw new Error("Google free returned empty translation.");
  }
  return translated;
}

function extractGoogleTranslatedText(data) {
  if (!Array.isArray(data) || !Array.isArray(data[0])) return "";
  const parts = [];
  for (const row of data[0]) {
    if (Array.isArray(row) && typeof row[0] === "string") {
      parts.push(row[0]);
    }
  }
  return parts.join("").trim();
}

async function getMicrosoftFreeToken() {
  const now = Date.now();
  if (microsoftTokenCache.token && now < microsoftTokenCache.expiresAt - 15000) {
    return microsoftTokenCache.token;
  }

  const { response } = await fetchWithTimeout({
    url: MICROSOFT_TOKEN_URL,
    timeoutMs: FREE_MICROSOFT_TIMEOUT_MS,
    options: {
      method: "GET"
    }
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`Microsoft token ${response.status}: ${errText || "request failed"}`);
  }

  const token = (await response.text()).trim();
  if (!token) {
    throw new Error("Microsoft token is empty.");
  }

  microsoftTokenCache = {
    token,
    expiresAt: now + 8 * 60 * 1000
  };
  return token;
}

async function translateByMicrosoftFree(text, options = {}, allowRefresh = true) {
  const token = await getMicrosoftFreeToken();
  const sourceLang = String(options.sourceLang || DEFAULT_LANG_PREF.sourceLang);
  const targetLang = String(options.targetLang || DEFAULT_LANG_PREF.targetLang);
  const { response } = await fetchWithTimeout({
    url: buildMicrosoftTranslateUrl(sourceLang, targetLang),
    timeoutMs: FREE_MICROSOFT_TIMEOUT_MS,
    options: {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify([{ Text: String(text) }])
    }
  });

  if (response.status === 401 && allowRefresh) {
    microsoftTokenCache = { token: "", expiresAt: 0 };
    return translateByMicrosoftFree(text, options, false);
  }

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`Microsoft free ${response.status}: ${errText || "request failed"}`);
  }

  const data = await response.json();
  const translated = data?.[0]?.translations?.[0]?.text;
  if (!translated || typeof translated !== "string") {
    throw new Error("Microsoft free returned empty translation.");
  }
  return translated.trim();
}

async function translateGroup(items, preferredModel, forceFresh, merged, options = {}) {
  if (!Array.isArray(items) || items.length === 0) return;
  const chunks = buildChunksForModel(items, preferredModel);
  await runPool(chunks, PARALLEL_REQUESTS, async (chunk) => {
    const partial = await requestChunkWithRetry(chunk, RETRY_TIMES, {
      forceFresh,
      model: preferredModel,
      sourceLang: String(options.sourceLang || DEFAULT_LANG_PREF.sourceLang),
      targetLang: String(options.targetLang || DEFAULT_LANG_PREF.targetLang),
      preserveLang: String(options.preserveLang || DEFAULT_LANG_PREF.preserveLang)
    });
    Object.assign(merged, partial);
  });
}

async function requestChunkWithRetry(chunk, retries, options = {}) {
  let lastError = null;
  let model = String(options.model || LONG_MODEL);
  let strictTargetOnly = false;
  for (let i = 0; i <= retries; i += 1) {
    try {
      return await requestChunk(chunk, {
        ...options,
        model,
        strictTargetOnly
      });
    } catch (error) {
      lastError = error;
      const sourceLeak = isCjkLeakError(error);
      if (model === SHORT_MODEL) {
        // Any short-model failure will fail over to long model for better stability.
        model = LONG_MODEL;
      }
      if (sourceLeak) {
        strictTargetOnly = true;
      }
      if (i < retries) {
        await sleep(500 * (i + 1));
      }
    }
  }
  throw lastError || new Error("Unknown chunk error.");
}

async function requestChunk(cleanItems, options = {}) {
  const forceFresh = Boolean(options.forceFresh);
  const timeoutMs = computeRequestTimeoutMs(cleanItems);
  const model = String(options.model || LONG_MODEL);
  const strictTargetOnly = Boolean(options.strictTargetOnly);
  const context = String(options.context || "");
  const sourceLang = normalizeLangCode(options.sourceLang) || DEFAULT_LANG_PREF.sourceLang;
  const targetLang = normalizeLangCode(options.targetLang) || DEFAULT_LANG_PREF.targetLang;
  const preserveLang = normalizeLangCode(options.preserveLang) || DEFAULT_LANG_PREF.preserveLang;
  const sourceLangLabel = getLlmLangLabel(sourceLang);
  const targetLangLabel = getLlmLangLabel(targetLang);
  const preserveLangLabel = getLlmLangLabel(preserveLang);

  const body = {
    model,
    temperature: forceFresh ? 0.35 : 0,
    top_p: 1,
    stream: false,
    response_format: {
      type: "json_object"
    },
    messages: [
      {
        role: "system",
        content:
          `You are a translation engine. Translate ${sourceLangLabel} to ${targetLangLabel}. ` +
          `Keep ${preserveLangLabel} text unchanged when present in mixed-language input. ` +
          (context
            ? "Use the provided context to keep terminology and style consistent across all items. "
            : "") +
          (strictTargetOnly
            ? `Output must be ${targetLangLabel} only. Do not include ${sourceLangLabel} characters in translated text fields. `
            : "") +
          "Keep item IDs unchanged. Return strict JSON only with this exact format: " +
          "{\"translations\":[{\"id\":\"...\",\"text\":\"...\"}]}."
      },
      {
        role: "user",
        content: JSON.stringify(
          {
            source_language: sourceLang,
            target_language: targetLang,
            preserve_language: preserveLang,
            context,
            items: cleanItems
          },
          null,
          2
        )
      }
    ]
  };

  const { response } = await fetchWithTimeout({
    url: API_URL,
    timeoutMs,
    options: {
      method: "POST",
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    }
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`API ${response.status}: ${errText || "request failed"}`);
  }

  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content || typeof content !== "string") {
    throw new Error("Invalid API response content.");
  }

  const parsed = parseTranslations(content, cleanItems);
  const leakIds = findSourceLeakIds(parsed, cleanItems, sourceLang, targetLang);
  if (leakIds.length > 0) {
    throw new Error(`CJK_LEAK:${leakIds.slice(0, 6).join(",")}`);
  }
  return parsed;
}

function isTimeoutLikeError(error) {
  const message = String(error instanceof Error ? error.message : error || "").toLowerCase();
  return message.includes("timeout") || message.includes("timed out");
}

function isCjkLeakError(error) {
  const message = String(error instanceof Error ? error.message : error || "");
  return message.startsWith("CJK_LEAK:");
}

function hasLangScript(text, langCode) {
  const raw = String(text || "");
  if (!raw) return false;
  if (langCode === "zh-CN") return /[\u3400-\u9fff]/.test(raw);
  if (langCode === "ja") return /[\u3040-\u30ff\u31f0-\u31ff\u3400-\u9fff]/.test(raw);
  if (langCode === "ko") return /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/.test(raw);
  if (langCode === "th") return /[\u0e00-\u0e7f]/.test(raw);
  if (langCode === "ru") return /[\u0400-\u04ff]/.test(raw);
  return false;
}

function findSourceLeakIds(outputMap, sourceItems, sourceLang, targetLang) {
  if (!sourceLang || sourceLang === targetLang) return [];
  if (!["zh-CN", "ja", "ko", "th", "ru"].includes(sourceLang)) return [];
  const ids = [];
  for (const source of sourceItems) {
    const src = String(source?.text ?? "");
    if (!hasLangScript(src, sourceLang)) continue;
    const out = String(outputMap?.[source.id] ?? "");
    if (hasLangScript(out, sourceLang)) {
      ids.push(String(source.id));
    }
  }
  return ids;
}

function routeItemsByModel(items) {
  const short = [];
  const long = [];
  for (const item of items) {
    if (isShortSentenceText(item.text)) {
      short.push(item);
    } else {
      long.push(item);
    }
  }
  return { short, long };
}

function pickModelForContext(context, items) {
  const raw = String(context || "").trim();
  if (raw) {
    return isShortSentenceText(raw) ? SHORT_MODEL : LONG_MODEL;
  }
  const list = Array.isArray(items) ? items : [];
  if (list.length === 1) {
    return isShortSentenceText(list[0]?.text ?? "") ? SHORT_MODEL : LONG_MODEL;
  }
  const hasLong = list.some((item) => !isShortSentenceText(item?.text ?? ""));
  return hasLong ? LONG_MODEL : SHORT_MODEL;
}

function isShortSentenceText(text) {
  const raw = String(text || "").trim();
  if (!raw) return false;
  if (raw.length > SHORT_SENTENCE_MAX_CHARS) return false;
  if (/\n/.test(raw)) return false;
  const sentenceMarks = raw.match(/[。！？!?]/g) || [];
  return sentenceMarks.length <= 1;
}

function computeRequestTimeoutMs(items) {
  const hasLongOrComplex = (Array.isArray(items) ? items : []).some(
    (item) => !isShortSentenceText(item?.text ?? "")
  );
  const base = hasLongOrComplex
    ? REQUEST_TIMEOUT_BASE_MS_LONG
    : REQUEST_TIMEOUT_BASE_MS_SHORT;
  const totalChars = (Array.isArray(items) ? items : []).reduce((sum, item) => {
    return sum + String(item?.text ?? "").length;
  }, 0);
  const extra = Math.ceil(totalChars / 1000) * REQUEST_TIMEOUT_PER_1K_MS;
  return Math.min(REQUEST_TIMEOUT_MAX_MS, base + extra);
}

function buildChunksForModel(items, model) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  if (model === LONG_MODEL) {
    // Long segments are uploaded separately to reduce timeout risk.
    return list.map((item) => [item]);
  }
  return chunkItems(list, REQUEST_CHUNK_SIZE);
}

async function fetchWithTimeout({ url, timeoutMs, options }) {
  const controller = new AbortController();
  activeControllers.add(controller);

  let timeoutTriggered = false;
  const timer = setTimeout(() => {
    timeoutTriggered = true;
    controller.abort();
  }, Math.max(1000, timeoutMs));

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });
    return { response };
  } catch (error) {
    if (controller.signal.aborted) {
      if (timeoutTriggered) {
        throw new Error(`API timeout after ${timeoutMs}ms`);
      }
      throw new Error("API request aborted by reset");
    }
    throw error;
  } finally {
    clearTimeout(timer);
    activeControllers.delete(controller);
  }
}

function normalizeItems(items) {
  if (!Array.isArray(items)) return [];
  return items
    .map((item, index) => {
      if (item && typeof item === "object") {
        return {
          id: String(item.id ?? index),
          text: String(item.text ?? "")
        };
      }
      return {
        id: String(index),
        text: String(item ?? "")
      };
    })
    .filter((item) => item.text.trim() !== "");
}

function parseTranslations(content, sourceItems) {
  const normalized = stripCodeFence(content.trim());
  const parsed = tryParseJson(normalized);

  let list = null;
  if (parsed && typeof parsed === "object" && Array.isArray(parsed.translations)) {
    list = parsed.translations;
  } else if (parsed && typeof parsed === "object" && Array.isArray(parsed.items)) {
    list = parsed.items;
  } else if (Array.isArray(parsed)) {
    list = parsed;
  } else {
    const start = normalized.indexOf("{");
    const end = normalized.lastIndexOf("}");
    if (start >= 0 && end > start) {
      const subParsed = tryParseJson(normalized.slice(start, end + 1));
      if (subParsed && typeof subParsed === "object" && Array.isArray(subParsed.translations)) {
        list = subParsed.translations;
      } else if (subParsed && typeof subParsed === "object" && Array.isArray(subParsed.items)) {
        list = subParsed.items;
      }
    }
  }

  if (!Array.isArray(list)) {
    throw new Error("Cannot parse translation JSON from model output.");
  }

  const outputMap = {};
  const sourceIds = new Set(sourceItems.map((item) => item.id));

  if (list.length === sourceItems.length && list.every((x) => typeof x === "string")) {
    for (let i = 0; i < sourceItems.length; i += 1) {
      outputMap[sourceItems[i].id] = String(list[i] ?? "").trim();
    }
    return outputMap;
  }

  for (const row of list) {
    if (!row || typeof row !== "object") continue;
    const id = String(row.id ?? "");
    if (!id || !sourceIds.has(id)) continue;
    outputMap[id] = String(row.text ?? row.translation ?? "").trim();
  }

  for (const source of sourceItems) {
    if (!Object.prototype.hasOwnProperty.call(outputMap, source.id)) {
      throw new Error(`Missing translation for id=${source.id}`);
    }
  }

  return outputMap;
}

function stripCodeFence(text) {
  if (text.startsWith("```")) {
    return text
      .replace(/^```[a-zA-Z]*\s*/, "")
      .replace(/\s*```$/, "")
      .trim();
  }
  return text;
}

function tryParseJson(text) {
  const direct = tryParseJsonDirect(text);
  if (direct !== null) return direct;

  const repaired = repairJsonLikeText(text);
  if (repaired !== text) {
    const repairedParsed = tryParseJsonDirect(repaired);
    if (repairedParsed !== null) return repairedParsed;
  }

  const maybeObject = extractJsonBlock(text, "{", "}");
  if (maybeObject) {
    const parsedObj = tryParseJsonDirect(maybeObject);
    if (parsedObj !== null) return parsedObj;
    const repairedObj = repairJsonLikeText(maybeObject);
    const parsedRepairedObj = tryParseJsonDirect(repairedObj);
    if (parsedRepairedObj !== null) return parsedRepairedObj;
  }

  const maybeArray = extractJsonBlock(text, "[", "]");
  if (maybeArray) {
    const parsedArr = tryParseJsonDirect(maybeArray);
    if (parsedArr !== null) return parsedArr;
    const repairedArr = repairJsonLikeText(maybeArray);
    const parsedRepairedArr = tryParseJsonDirect(repairedArr);
    if (parsedRepairedArr !== null) return parsedRepairedArr;
  }

  return null;
}

function tryParseJsonDirect(text) {
  try {
    return JSON.parse(text);
  } catch (_error) {
    return null;
  }
}

function repairJsonLikeText(text) {
  return text
    .replace(/[“”]/g, "\"")
    .replace(/[‘’]/g, "'")
    .replace(/：/g, ":")
    .replace(/，/g, ",")
    .replace(/"([A-Za-z0-9_]+):"/g, "\"$1\":")
    .replace(/,\s*([}\]])/g, "$1");
}

function extractJsonBlock(text, left, right) {
  const start = text.indexOf(left);
  const end = text.lastIndexOf(right);
  if (start < 0 || end <= start) return "";
  return text.slice(start, end + 1);
}

function chunkItems(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function runPool(items, concurrency, worker) {
  let index = 0;
  const workers = Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (true) {
      const current = index;
      index += 1;
      if (current >= items.length) return;
      await worker(items[current]);
    }
  });
  await Promise.all(workers);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function abortActiveRequests() {
  let aborted = 0;
  for (const controller of activeControllers) {
    aborted += 1;
    try {
      controller.abort();
    } catch (_error) {
      // Ignore abort errors.
    }
  }
  activeControllers.clear();
  return aborted;
}
