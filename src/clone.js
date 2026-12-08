import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium } from 'playwright';
import { load } from 'cheerio';
import robotsParser from 'robots-parser';
import { assertPublicHttpUrl, USER_AGENT } from './security.js';

const MAX_ASSET_BYTES = 80 * 1024 * 1024;
const MAX_TOTAL_BYTES = 500 * 1024 * 1024;
const MAX_CSS_DEPTH = 6;
const STATIC_EXTENSIONS = new Set([
  '.css', '.js', '.mjs', '.cjs', '.map', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.ico',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.mp4', '.webm', '.mov', '.m4v', '.mp3', '.wav', '.ogg', '.m3u8',
  '.pdf', '.zip', '.json', '.xml', '.txt', '.wasm', '.webmanifest'
]);
const MIME_EXTENSIONS = {
  'text/css': '.css', 'application/javascript': '.js', 'text/javascript': '.js', 'image/jpeg': '.jpg',
  'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp', 'image/svg+xml': '.svg',
  'image/avif': '.avif', 'image/x-icon': '.ico', 'font/woff': '.woff', 'font/woff2': '.woff2',
  'font/ttf': '.ttf', 'font/otf': '.otf', 'video/mp4': '.mp4', 'video/webm': '.webm',
  'audio/mpeg': '.mp3', 'audio/ogg': '.ogg', 'audio/wav': '.wav', 'application/pdf': '.pdf',
  'application/wasm': '.wasm', 'application/json': '.json', 'application/manifest+json': '.webmanifest'
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Rewrites URLs assigned at runtime by the original site's JavaScript. Static
// HTML/CSS rewriting alone cannot catch values created later (for example a
// video.src assembled from a template slug).
const RUNTIME_BRIDGE_SOURCE = String.raw`(() => {
  const current = document.currentScript;
  let config = {};
  try { config = JSON.parse(current?.dataset.siteMirrorConfig || '{}'); } catch { config = {}; }
  const sourceOrigin = config.sourceOrigin || location.origin;
  const sourceBaseUrl = config.sourceBaseUrl || sourceOrigin + '/';
  const urls = new Map(Object.entries(config.urls || {}));

  function mapUrl(value) {
    if (typeof value !== 'string') return value;
    const raw = value.trim();
    if (!raw || /^(?:data:|blob:|javascript:|mailto:|tel:|sms:|about:)/i.test(raw)) return value;
    let parsed;
    try {
      if (raw.startsWith('//')) parsed = new URL(raw, sourceOrigin);
      else if (/^https?:\/\//i.test(raw)) parsed = new URL(raw);
      else parsed = new URL(raw, sourceBaseUrl);
    } catch { return value; }
    return urls.get(parsed.href) || urls.get(parsed.origin + parsed.pathname) || value;
  }

  function mapSrcset(value) {
    return String(value || '').split(',').map((part) => {
      const bits = part.trim().split(/\s+/);
      if (!bits[0]) return part;
      bits[0] = mapUrl(bits[0]);
      return bits.join(' ');
    }).join(', ');
  }

  const nativeSetAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    const key = String(name).toLowerCase();
    if (['src', 'href', 'poster', 'data-src', 'data-original', 'data-lazy-src'].includes(key)) value = mapUrl(String(value));
    else if (key === 'srcset' || key === 'data-srcset') value = mapSrcset(value);
    return nativeSetAttribute.call(this, name, value);
  };

  function patchProperty(proto, property, mapper = mapUrl) {
    if (!proto) return;
    const descriptor = Object.getOwnPropertyDescriptor(proto, property);
    if (!descriptor || typeof descriptor.set !== 'function' || typeof descriptor.get !== 'function') return;
    try {
      Object.defineProperty(proto, property, {
        configurable: true,
        enumerable: descriptor.enumerable,
        get() { return descriptor.get.call(this); },
        set(value) { return descriptor.set.call(this, mapper(value)); }
      });
    } catch { /* browser may expose a non-configurable descriptor */ }
  }

  patchProperty(window.HTMLImageElement?.prototype, 'src');
  patchProperty(window.HTMLMediaElement?.prototype, 'src');
  patchProperty(window.HTMLSourceElement?.prototype, 'src');
  patchProperty(window.HTMLScriptElement?.prototype, 'src');
  patchProperty(window.HTMLIFrameElement?.prototype, 'src');
  patchProperty(window.HTMLTrackElement?.prototype, 'src');
  patchProperty(window.HTMLLinkElement?.prototype, 'href');
  patchProperty(window.HTMLAnchorElement?.prototype, 'href');
  patchProperty(window.HTMLImageElement?.prototype, 'srcset', mapSrcset);

  if (window.fetch) {
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (typeof input === 'string' || input instanceof URL) return nativeFetch(mapUrl(String(input)), init);
      if (input instanceof Request) {
        const mapped = mapUrl(input.url);
        if (mapped !== input.url) return nativeFetch(new Request(mapped, input), init);
      }
      return nativeFetch(input, init);
    };
  }

  if (window.XMLHttpRequest) {
    const nativeOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      return nativeOpen.call(this, method, mapUrl(String(url)), ...rest);
    };
  }

  if (window.CSSStyleDeclaration) {
    const nativeSetProperty = CSSStyleDeclaration.prototype.setProperty;
    CSSStyleDeclaration.prototype.setProperty = function (name, value, priority) {
      const rewritten = String(value || '').replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (whole, quote, url) => 'url("' + mapUrl(url) + '")');
      return nativeSetProperty.call(this, name, rewritten, priority);
    };
  }

  window.__SITEMIRROR_REWRITE_URL__ = mapUrl;
})();`;

function cleanSegment(value) {
  let decoded = value;
  try { decoded = decodeURIComponent(value); } catch { /* keep encoded value */ }
  const cleaned = decoded.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return '_';
  return cleaned.slice(0, 150);
}

function addQuerySuffix(filePath, search) {
  if (!search) return filePath;
  const ext = path.posix.extname(filePath);
  const base = ext ? filePath.slice(0, -ext.length) : filePath;
  const suffix = crypto.createHash('sha1').update(search).digest('hex').slice(0, 8);
  return `${base}__q-${suffix}${ext}`;
}

function pagePathForUrl(rawUrl) {
  const url = new URL(rawUrl);
  const rawSegments = url.pathname.split('/').filter(Boolean);
  let relative = rawSegments.map(cleanSegment).join('/');
  if (!relative) relative = 'index.html';
  else if (url.pathname.endsWith('/')) relative = `${relative}/index.html`;
  else {
    const extension = path.posix.extname(relative).toLowerCase();
    if (!extension) relative = `${relative}/index.html`;
    else if (!['.html', '.htm', '.xhtml'].includes(extension)) relative = `${relative}.html`;
  }
  relative = addQuerySuffix(relative, url.search);
  return relative;
}

function assetPathForUrl(rawUrl, contentType = '') {
  const url = new URL(rawUrl);
  const host = cleanSegment(url.host);
  const rawSegments = url.pathname.split('/').filter(Boolean);
  let relative = rawSegments.map(cleanSegment).join('/');
  if (!relative || url.pathname.endsWith('/')) relative = `${relative ? `${relative}/` : ''}index`;
  const ext = path.posix.extname(relative);
  if (!ext) {
    const mime = contentType.split(';')[0].trim().toLowerCase();
    relative += MIME_EXTENSIONS[mime] || '.bin';
  }
  relative = addQuerySuffix(relative, url.search);
  return path.posix.join('assets', host, relative);
}

function normalizeUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

function isSkippableUrl(rawUrl) {
  return !rawUrl || /^(?:#|data:|blob:|javascript:|mailto:|tel:|sms:|about:)/i.test(rawUrl.trim());
}

function isStaticUrl(rawUrl) {
  try {
    return STATIC_EXTENSIONS.has(path.posix.extname(new URL(rawUrl).pathname).toLowerCase());
  } catch {
    return false;
  }
}

function relativeLocalUrl(fromFile, toFile, hash = '') {
  let relative = path.posix.relative(path.posix.dirname(fromFile), toFile);
  if (!relative.startsWith('.')) relative = `./${relative}`;
  return `${relative}${hash || ''}`;
}

function extractCssReferences(css) {
  const refs = new Set();
  const urlPattern = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;
  const importPattern = /@import\s+(?!url\()(['"])(.*?)\1/gi;
  let match;
  while ((match = urlPattern.exec(css))) {
    const value = match[2].trim();
    if (value && !isSkippableUrl(value)) refs.add(value);
  }
  while ((match = importPattern.exec(css))) {
    const value = match[2].trim();
    if (value && !isSkippableUrl(value)) refs.add(value);
  }
  return [...refs];
}

function replaceCssReferences(css, replacements) {
  let output = css.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (whole, quote, value) => {
    const replacement = replacements.get(value.trim());
    return replacement ? `url("${replacement}")` : whole;
  });
  output = output.replace(/(@import\s+)(['"])(.*?)\2/gi, (whole, prefix, quote, value) => {
    const replacement = replacements.get(value.trim());
    return replacement ? `${prefix}"${replacement}"` : whole;
  });
  return output;
}

function getSrcsetUrls(srcset) {
  return String(srcset || '').split(',').map((part) => part.trim().split(/\s+/)[0]).filter(Boolean);
}

function isPageCandidate(rawUrl) {
  if (isSkippableUrl(rawUrl)) return false;
  return !isStaticUrl(rawUrl);
}

async function fetchPublicResource(rawUrl, referer, timeoutMs = 60000) {
  let currentUrl = rawUrl;
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    await assertPublicHttpUrl(currentUrl);
    const response = await fetch(currentUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': '*/*',
        ...(referer ? { Referer: referer } : {})
      }
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) throw new Error(`Redireccionamento sem destino (${response.status}).`);
      currentUrl = new URL(location, currentUrl).href;
      continue;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return { response, finalUrl: currentUrl };
  }
  throw new Error('Demasiados redireccionamentos.');
}

export async function cloneSite(job, onUpdate) {
  const siteDir = path.join(job.outputDir, 'site');
  await fs.mkdir(siteDir, { recursive: true });
  await fs.writeFile(path.join(siteDir, 'site-mirror-runtime.js'), RUNTIME_BRIDGE_SOURCE, 'utf8');

  const state = {
    origin: null,
    pages: new Map(),
    assets: new Map(),
    visited: new Set(),
    queue: [{ url: job.url, depth: 0 }],
    robots: null,
    robotsByOrigin: new Map(),
    totalBytes: 0,
    errors: [],
    assetCount: 0,
    mediaCount: 0,
    pageCount: 0
  };

  const log = (message, type = 'info') => onUpdate({ type: 'log', message, level: type });
  const progress = (extra = {}) => onUpdate({
    type: 'progress',
    pagesDone: state.pageCount,
    pagesTotal: job.mode === 'page' ? 1 : Math.min(job.maxPages, Math.max(state.visited.size + state.queue.length, 1)),
    assetsDone: state.assetCount,
    bytes: state.totalBytes,
    ...extra
  });

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    userAgent: USER_AGENT,
    viewport: { width: 1440, height: 1000 },
    ignoreHTTPSErrors: false
  });

  async function getRobots(origin) {
    try {
      const robotsUrl = new URL('/robots.txt', origin).href;
      const { response } = await fetchPublicResource(robotsUrl, origin, 8000);
      const text = await response.text();
      return robotsParser(robotsUrl, text);
    } catch {
      return robotsParser(new URL('/robots.txt', origin).href, '');
    }
  }

  async function downloadAsset(rawUrl, referer, cssDepth = 0) {
    const normalized = normalizeUrl(rawUrl);
    if (!normalized) return null;
    if (state.assets.has(normalized)) return state.assets.get(normalized);
    if (state.totalBytes >= MAX_TOTAL_BYTES) {
      log('Limite total de 500 MB atingido; os restantes ficheiros foram ignorados.', 'warning');
      return null;
    }

    try {
      const assetOrigin = new URL(normalized).origin;
      let assetRobots = state.robotsByOrigin.get(assetOrigin);
      if (!assetRobots) {
        assetRobots = await getRobots(assetOrigin);
        state.robotsByOrigin.set(assetOrigin, assetRobots);
      }
      if (assetRobots && assetRobots.isAllowed(normalized, USER_AGENT) === false) {
        log(`Recurso ignorado por robots.txt: ${normalized}`, 'warning');
        return null;
      }
      const { response, finalUrl } = await fetchPublicResource(normalized, referer);
      const contentType = response.headers.get('content-type') || 'application/octet-stream';
      const declaredLength = Number(response.headers.get('content-length') || 0);
      if (declaredLength > MAX_ASSET_BYTES) {
        log(`Ficheiro ignorado por exceder 80 MB: ${new URL(finalUrl).pathname}`, 'warning');
        return null;
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.byteLength > MAX_ASSET_BYTES) {
        log(`Ficheiro ignorado por exceder 80 MB: ${new URL(finalUrl).pathname}`, 'warning');
        return null;
      }
      if (state.totalBytes + buffer.byteLength > MAX_TOTAL_BYTES) {
        log('Limite total de 500 MB atingido; os restantes ficheiros foram ignorados.', 'warning');
        return null;
      }

      const localPath = assetPathForUrl(finalUrl, contentType);
      state.assets.set(normalized, localPath);
      state.assets.set(normalizeUrl(finalUrl), localPath);
      const absolutePath = path.join(siteDir, ...localPath.split('/'));
      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
      await fs.writeFile(absolutePath, buffer);
      state.totalBytes += buffer.byteLength;
      state.assetCount += 1;
      if (/^(?:video|audio)\//i.test(contentType) || /\.(?:mp4|webm|mov|m4v|m3u8|mp3|wav|ogg)$/i.test(new URL(finalUrl).pathname)) state.mediaCount += 1;
      progress();

      if (contentType.toLowerCase().includes('text/css') && cssDepth < MAX_CSS_DEPTH) {
        const css = buffer.toString('utf8');
        const rewritten = await rewriteCss(css, finalUrl, localPath, cssDepth + 1);
        await fs.writeFile(absolutePath, rewritten, 'utf8');
      }
      return localPath;
    } catch (error) {
      state.errors.push(`${rawUrl}: ${error.message}`);
      log(`Não foi possível descarregar ${rawUrl}: ${error.message}`, 'warning');
      return null;
    }
  }

  async function rewriteCss(css, baseUrl, localFile, depth) {
    const replacements = new Map();
    for (const reference of extractCssReferences(css)) {
      try {
        const resolved = new URL(reference, baseUrl);
        const localPath = await downloadAsset(resolved.href, baseUrl, depth);
        if (localPath) replacements.set(reference, `${relativeLocalUrl(localFile, localPath)}${resolved.hash || ''}`);
      } catch {
        // Mantém a referência original quando não for possível resolvê-la.
      }
    }
    return replaceCssReferences(css, replacements);
  }

  async function collectDynamicVideoCandidates(page) {
    return page.evaluate(() => {
      const candidates = [];
      const add = (primary, fallback = '') => {
        if (!primary) return;
        try {
          const primaryUrl = new URL(primary, location.href).href;
          const fallbackUrl = fallback ? new URL(fallback, location.href).href : '';
          if (!candidates.some((item) => item.primary === primaryUrl)) candidates.push({ primary: primaryUrl, fallback: fallbackUrl });
        } catch { /* URL inválido */ }
      };

      // Galerias que guardam a lista de vídeos numa configuração JavaScript.
      if (Array.isArray(window.TEMPLATES)) {
        window.TEMPLATES.forEach((template, index) => {
          if (!template || !template.video || !template.slug) return;
          const folder = '/assets/template ' + (index + 1) + '/';
          const webm = folder + template.slug + '.webm';
          const mp4 = window.LP ? '/assets/lp/' + template.slug + '.mp4' : folder + template.slug + '.mp4';
          add(webm, mp4);
        });
      }

      // Cartões de preview que guardam o caminho-base e acrescentam a extensão
      // apenas quando o utilizador abre o lightbox.
      document.querySelectorAll('[data-xv]').forEach((element) => {
        const base = (element.getAttribute('data-xv') || '').trim();
        if (base) add(base + '.webm', base + '.mp4');
      });
      document.querySelectorAll('[data-video-src], [data-preview-src], [data-video]').forEach((element) => {
        const raw = (element.getAttribute('data-video-src') || element.getAttribute('data-preview-src') || element.getAttribute('data-video') || '').trim();
        if (!raw) return;
        if (/\.(?:mp4|webm|mov|m4v)(?:[?#]|$)/i.test(raw)) add(raw);
        else add(raw + '.webm', raw + '.mp4');
      });

      // Fontes de media já materializadas no DOM.
      document.querySelectorAll('video[src], audio[src], source[src], video source, audio source').forEach((element) => {
        const src = element.getAttribute('src') || element.src;
        if (src && /\.(?:mp4|webm|mov|m4v|mp3|wav|ogg)(?:[?#]|$)/i.test(src)) add(src);
      });

      return candidates;
    });
  }

  async function activatePagePreviews(page) {
    // Activa previews sem clicar em CTAs comerciais nem seguir links externos.
    // Alguns sites só atribuem video.src quando o card recebe hover ou quando
    // o controlo explícito de preview é aberto.
    await page.evaluate(async () => {
      const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const closePreview = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const hasTemplateLightbox = window.NP && typeof window.NP.lightbox === 'function' && Array.isArray(window.TEMPLATES);

      if (hasTemplateLightbox) {
        const total = Math.min(window.TEMPLATES.length, 80);
        for (let index = 0; index < total; index += 1) {
          try {
            window.NP.lightbox(index);
            await pause(180);
            closePreview();
            await pause(45);
          } catch { /* preview não suportado */ }
        }
      }

      const exclusiveCards = Array.from(document.querySelectorAll('[data-xv]')).slice(0, 60);
      for (const card of exclusiveCards) {
        try {
          card.click();
          await pause(200);
          closePreview();
          await pause(45);
        } catch { /* ignora cartões sem interacção */ }
      }

      const selector = '[data-video], [data-preview], video, [aria-label*="play" i], [aria-label*="watch" i], [aria-label*="preview" i]';
      const hoverTargets = Array.from(document.querySelectorAll(selector))
        .filter((element) => !element.hasAttribute('data-xv') && !(hasTemplateLightbox && element.hasAttribute('data-t')))
        .slice(0, 40);
      for (const target of hoverTargets) {
        try {
          target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
          target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
          target.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
          await pause(120);
          target.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
        } catch { /* ignora elementos não interactivos */ }
      }
      window.scrollTo(0, 0);
    }).catch(() => {});
  }

  async function downloadVideoCandidate(candidate, referer) {
    const primary = await downloadAsset(candidate.primary, referer);
    if (primary) return primary;
    if (candidate.fallback && candidate.fallback !== candidate.primary) {
      const fallback = await downloadAsset(candidate.fallback, referer);
      // Se só existir MP4, faz o URL WebM original apontar para esse ficheiro.
      // Assim o JavaScript do site continua a funcionar em browsers que
      // escolheriam WebM por capacidade, mesmo quando só foi possível guardar MP4.
      if (fallback) state.assets.set(normalizeUrl(candidate.primary), fallback);
      return fallback;
    }
    return null;
  }

  async function routePage(page) {
    await page.route('**/*', async (route) => {
      const requestUrl = route.request().url();
      if (!/^https?:\/\//i.test(requestUrl)) return route.continue();
      try {
        await assertPublicHttpUrl(requestUrl);
        return route.continue();
      } catch {
        return route.abort('blockedbyclient');
      }
    });
  }

  async function crawlPage(item) {
    const normalized = normalizeUrl(item.url);
    if (!normalized || state.visited.has(normalized)) return;
    state.visited.add(normalized);

    if (job.mode === 'site' && item.depth > job.maxDepth) return;
    if (job.mode === 'site' && state.pageCount >= job.maxPages) return;

    if (!state.origin) {
      state.origin = new URL(normalized).origin;
      state.robots = await getRobots(state.origin);
      state.robotsByOrigin.set(state.origin, state.robots);
    }
    if (state.robots && state.robots.isAllowed(normalized, USER_AGENT) === false) {
      log(`Ignorada por robots.txt: ${normalized}`, 'warning');
      return;
    }

    const page = await context.newPage();
    const observedAssetUrls = new Set();
    page.on('response', (response) => {
      try {
        const request = response.request();
        const resourceType = request.resourceType();
        const responseUrl = response.url();
        if (['stylesheet', 'script', 'image', 'font', 'media'].includes(resourceType) || isStaticUrl(responseUrl)) {
          observedAssetUrls.add(responseUrl);
        }
      } catch { /* resposta terminada ou inválida */ }
    });
    await routePage(page);
    try {
      log(`A abrir ${normalized}`);
      const response = await page.goto(normalized, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForLoadState('networkidle', { timeout: 7000 }).catch(() => {});
      // Faz scroll em toda a página para activar imagens, vídeos e lazy loading.
      await page.evaluate(async () => {
        const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const steps = Math.min(30, Math.max(1, Math.ceil(document.documentElement.scrollHeight / Math.max(window.innerHeight, 1))));
        for (let index = 0; index < steps; index += 1) {
          window.scrollTo(0, index * window.innerHeight);
          await pause(180);
        }
        window.scrollTo(0, 0);
      }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
      await activatePagePreviews(page);
      await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => {});
      await sleep(500);
      const finalUrl = normalizeUrl(page.url());
      if (!finalUrl) throw new Error('O navegador não devolveu um URL válido.');

      if (new URL(finalUrl).origin !== state.origin) {
        if (state.pageCount === 0) {
          state.origin = new URL(finalUrl).origin;
          state.robots = await getRobots(state.origin);
          state.robotsByOrigin.set(state.origin, state.robots);
          if (state.robots && state.robots.isAllowed(finalUrl, USER_AGENT) === false) {
            log(`Página final ignorada por robots.txt: ${finalUrl}`, 'warning');
            return;
          }
        } else {
          log(`Redireccionamento para outro domínio ignorado: ${finalUrl}`, 'warning');
          return;
        }
      }

      if (response && response.status() >= 400) {
        log(`A página respondeu HTTP ${response.status()}: ${finalUrl}`, 'warning');
      }

      const html = await page.content();
      const resources = await page.evaluate(() => performance.getEntriesByType('resource').map((entry) => ({
        url: entry.name,
        initiator: entry.initiatorType
      })));
      const dynamicVideoCandidates = await collectDynamicVideoCandidates(page);
      const pageLocalPath = pagePathForUrl(finalUrl);
      state.pages.set(finalUrl, { url: finalUrl, html, localPath: pageLocalPath, resources });
      state.pages.set(normalized, { url: finalUrl, html, localPath: pageLocalPath, resources });
      state.pageCount += 1;
      log(`Página guardada: ${pageLocalPath}`);

      const $ = load(html);
      const discovered = new Set();
      if (job.mode === 'site' && item.depth < job.maxDepth) {
        $('a[href], iframe[src]').each((_, element) => {
          const raw = element.name === 'iframe' ? $(element).attr('src') : $(element).attr('href');
          if (isSkippableUrl(raw)) return;
          try {
            const absolute = new URL(raw, finalUrl);
            absolute.hash = '';
            if (absolute.origin === state.origin && isPageCandidate(absolute.href)) discovered.add(absolute.href);
          } catch { /* invalid link */ }
        });
      }

      const assetRefs = collectAssetReferences($, finalUrl);
      for (const resource of resources) {
        if (!resource.url || isSkippableUrl(resource.url)) continue;
        if (['css', 'script', 'img', 'font', 'video', 'audio'].includes(resource.initiator) || isStaticUrl(resource.url)) {
          assetRefs.add(resource.url);
        }
      }

      for (const observedUrl of observedAssetUrls) assetRefs.add(observedUrl);
      for (const assetUrl of assetRefs) {
        await downloadAsset(assetUrl, finalUrl);
      }

      if (dynamicVideoCandidates.length) {
        log(`A procurar ${dynamicVideoCandidates.length} preview(s) de vídeo activados dinamicamente…`);
        for (const candidate of dynamicVideoCandidates) {
          await downloadVideoCandidate(candidate, finalUrl);
        }
      }

      for (const link of discovered) {
        if (!state.visited.has(link) && state.queue.length + state.pageCount < job.maxPages * 3) {
          state.queue.push({ url: link, depth: item.depth + 1 });
        }
      }
      progress();
    } finally {
      await page.close().catch(() => {});
    }
  }

  try {
    while (state.queue.length) {
      if (job.mode === 'site' && state.pageCount >= job.maxPages) break;
      const item = state.queue.shift();
      await crawlPage(item);
    }

    if (state.pages.size === 0) throw new Error('Não foi possível guardar nenhuma página. Verifique o URL e tente novamente.');

    log('A finalizar links e referências locais…');
    const uniquePages = new Map();
    for (const page of state.pages.values()) uniquePages.set(page.localPath, page);

    for (const pageRecord of uniquePages.values()) {
      const rewrittenHtml = await rewriteHtml(pageRecord);
      const absolutePath = path.join(siteDir, ...pageRecord.localPath.split('/'));
      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
      await fs.writeFile(absolutePath, rewrittenHtml, 'utf8');
    }

    const entryPage = state.pages.get(normalizeUrl(job.url)) || [...uniquePages.values()][0];
    let entryFile = entryPage?.localPath || 'index.html';
    if (entryPage && entryPage.localPath !== 'index.html') {
      const launcherFile = uniquePages.has('index.html') ? 'start.html' : 'index.html';
      const entryTarget = relativeLocalUrl(launcherFile, entryPage.localPath);
      const launcher = `<!doctype html><html lang="pt"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${entryTarget}"><title>SiteMirror — Cópia local</title></head><body><p>A abrir a cópia local… <a href="${entryTarget}">Continuar</a></p></body></html>`;
      await fs.writeFile(path.join(siteDir, launcherFile), launcher, 'utf8');
      entryFile = launcherFile;
    }

    const report = {
      originalUrl: job.url,
      mode: job.mode,
      createdAt: new Date().toISOString(),
      entryFile,
      pages: [...uniquePages.values()].map((page) => ({ url: page.url, file: page.localPath })),
      assets: state.assetCount,
      media: state.mediaCount,
      bytes: state.totalBytes,
      errors: state.errors
    };
    await fs.writeFile(path.join(siteDir, 'site-mirror-report.json'), JSON.stringify(report, null, 2), 'utf8');
    log(`Concluído: ${uniquePages.size} página(s), ${state.assetCount} ficheiro(s) e ${state.mediaCount} ficheiro(s) de media, ${(state.totalBytes / 1024 / 1024).toFixed(2)} MB.`);
    return { pages: uniquePages.size, assets: state.assetCount, media: state.mediaCount, bytes: state.totalBytes, errors: state.errors, entryFile };
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }

  async function rewriteHtml(pageRecord) {
    const $ = load(pageRecord.html, { decodeEntities: false });
    $('base').remove();
    $('meta[http-equiv="refresh" i]').remove();

    // Neutraliza formulários para evitar envios acidentais ao site original.
    $('form').each((_, form) => {
      $(form).attr('action', '#');
      $(form).removeAttr('onsubmit');
    });

    const rewriteAttribute = (element, attribute, baseUrl = pageRecord.url) => {
      const raw = $(element).attr(attribute);
      if (isSkippableUrl(raw)) return;
      try {
        const absolute = new URL(raw, baseUrl);
        const normalized = normalizeUrl(absolute.href);
        const localAsset = state.assets.get(normalized);
        if (localAsset) {
          $(element).attr(attribute, `${relativeLocalUrl(pageRecord.localPath, localAsset)}${absolute.hash || ''}`);
          return;
        }
        if (absolute.origin === state.origin) {
          const localPage = state.pages.get(normalized);
          if (localPage) {
            $(element).attr(attribute, `${relativeLocalUrl(pageRecord.localPath, localPage.localPath)}${absolute.hash || ''}`);
          }
        }
      } catch { /* mantém o URL original */ }
    };

    for (const [selector, attributes] of [
      ['img,script,source,video,audio,track,embed,iframe', ['src']],
      ['[data-src]', ['data-src']],
      ['[data-original]', ['data-original']],
      ['[data-lazy-src]', ['data-lazy-src']],
      ['video', ['poster']],
      ['link', ['href']],
      ['object', ['data']],
      ['meta[property="og:image"],meta[name="twitter:image"]', ['content']]
    ]) {
      $(selector).each((_, element) => attributes.forEach((attribute) => rewriteAttribute(element, attribute)));
    }

    $('a[href]').each((_, element) => rewriteAttribute(element, 'href'));

    for (const attribute of ['srcset', 'data-srcset']) {
      for (const element of $(`[${attribute}]`).toArray()) {
        const original = $(element).attr(attribute);
        const rewritten = getSrcsetUrls(original).map((url) => {
          const descriptor = original.split(',').find((part) => part.trim().startsWith(url))?.trim().split(/\s+/).slice(1).join(' ') || '';
          try {
            const absolute = new URL(url, pageRecord.url);
            const local = state.assets.get(normalizeUrl(absolute.href));
            return `${local ? relativeLocalUrl(pageRecord.localPath, local) : url}${descriptor ? ` ${descriptor}` : ''}`;
          } catch { return url; }
        }).join(', ');
        $(element).attr(attribute, rewritten);
      }
    }

    // Processa estilos inline de forma sequencial para aguardar os recursos CSS.
    for (const element of $('[style]').toArray()) {
      const css = $(element).attr('style') || '';
      $(element).attr('style', await rewriteCss(css, pageRecord.url, pageRecord.localPath, 0));
    }

    const styleElements = $('style').toArray();
    for (const element of styleElements) {
      const css = $(element).html() || '';
      $(element).text(await rewriteCss(css, pageRecord.url, pageRecord.localPath, 0));
    }

    // data-xv guarda o caminho-base de vídeos que o JavaScript transforma em
    // .webm/.mp4 no momento do clique. Converte o prefixo para a cópia local.
    $('[data-xv]').each((_, element) => {
      const raw = String($(element).attr('data-xv') || '').trim();
      if (!raw || isSkippableUrl(raw)) return;
      try {
        const base = new URL(raw, pageRecord.url);
        const candidates = [`${base.href}.webm`, `${base.href}.mp4`];
        const local = candidates.map((candidate) => state.assets.get(normalizeUrl(candidate))).find(Boolean);
        if (local) {
          const localBase = local.replace(/\.(?:webm|mp4)$/i, '');
          $(element).attr('data-xv', relativeLocalUrl(pageRecord.localPath, localBase));
        }
      } catch { /* mantém o valor original */ }
    });

    // Mapa para URLs criados em runtime (video.src, image.src, fetch, XHR…).
    const runtimeUrls = {};
    for (const [sourceUrl, localPath] of state.assets.entries()) {
      try {
        const parsed = new URL(sourceUrl);
        const local = relativeLocalUrl(pageRecord.localPath, localPath);
        runtimeUrls[parsed.href] = local;
        if (!parsed.search) runtimeUrls[`${parsed.origin}${parsed.pathname}`] = local;
      } catch { /* ignora entradas inválidas */ }
    }
    const runtimeConfig = JSON.stringify({ sourceOrigin: state.origin, sourceBaseUrl: pageRecord.url, urls: runtimeUrls })
      .replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    const runtimeTag = $('<script></script>')
      .attr('src', relativeLocalUrl(pageRecord.localPath, 'site-mirror-runtime.js'))
      .attr('data-site-mirror-config', runtimeConfig);
    $('head').prepend(runtimeTag);

    return $.html();
  }
}

function collectAssetReferences($, baseUrl) {
  const refs = new Set();
  const add = (raw) => {
    if (isSkippableUrl(raw)) return;
    try {
      const absolute = new URL(raw, baseUrl);
      if (['http:', 'https:'].includes(absolute.protocol)) refs.add(absolute.href);
    } catch { /* invalid URL */ }
  };

  $('img[src],script[src],source[src],video[src],audio[src],track[src],embed[src]').each((_, el) => add($(el).attr('src')));
  $('[data-src],[data-original],[data-lazy-src]').each((_, el) => {
    add($(el).attr('data-src'));
    add($(el).attr('data-original'));
    add($(el).attr('data-lazy-src'));
  });
  $('video[poster]').each((_, el) => add($(el).attr('poster')));
  $('link[href]').each((_, el) => {
    const rel = String($(el).attr('rel') || '').toLowerCase();
    if (/stylesheet|icon|preload|modulepreload|manifest|apple-touch-icon/.test(rel)) add($(el).attr('href'));
  });
  $('object[data]').each((_, el) => add($(el).attr('data')));
  $('meta[property="og:image"],meta[name="twitter:image"]').each((_, el) => add($(el).attr('content')));
  $('[srcset],[data-srcset]').each((_, el) => {
    getSrcsetUrls($(el).attr('srcset')).forEach(add);
    getSrcsetUrls($(el).attr('data-srcset')).forEach(add);
  });
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    try { if (isStaticUrl(new URL(href, baseUrl).href)) add(href); } catch { /* invalid link */ }
  });
  $('[style]').each((_, el) => extractCssReferences($(el).attr('style') || '').forEach(add));
  $('style').each((_, el) => extractCssReferences($(el).html() || '').forEach(add));
  return refs;
}
