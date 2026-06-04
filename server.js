const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

// Puppeteer-extra with stealth plugin bypasses bot detection
// (patches navigator.webdriver, chrome.runtime, WebGL, plugins, etc.)
let puppeteer;
try {
  puppeteer = require('puppeteer-extra');
  const StealthPlugin = require('puppeteer-extra-plugin-stealth');
  puppeteer.use(StealthPlugin());
} catch {
  // Fall back to puppeteer-core without stealth
  try {
    puppeteer = require('puppeteer-core');
  } catch {
    puppeteer = null;
  }
  if (!puppeteer) {
    console.warn('  ⚠  No puppeteer package installed — headless fallback disabled');
    console.warn('     Run: npm i puppeteer-extra puppeteer-extra-plugin-stealth');
  }
}

const app = express();
const PORT = 3000;

app.use(cors());
app.use(express.json());

// Serve index.html at root
app.use(express.static(path.join(__dirname)));

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/**
 * Full browser-grade request headers.
 * Many anti-bot systems (Cloudflare, Akamai, PerimeterX) check for the
 * presence of Accept, Accept-Language, Sec-Fetch-* and other headers that
 * real browsers always send.  Missing headers → 403.
 */
function buildBrowserHeaders(targetUrl) {
  let origin;
  try { origin = new URL(targetUrl).origin; } catch { origin = ''; }
  return {
    'User-Agent': USER_AGENT,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache',
    'Connection': 'keep-alive',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Sec-CH-UA': '"Chromium";v="126", "Google Chrome";v="126", "Not-A.Brand";v="8"',
    'Sec-CH-UA-Mobile': '?0',
    'Sec-CH-UA-Platform': '"Windows"',
    'Referer': origin || 'https://www.google.com/',
  };
}

/**
 * Fetch a page with full browser headers and cookie-aware retry.
 * Step 1: Send request with browser headers.
 * Step 2: If the response is 403, collect any Set-Cookie headers and retry
 *         with those cookies attached — this handles simple Cloudflare
 *         JS-challenge-free cookie walls.
 */
async function fetchWithBrowserHeaders(targetUrl) {
  const headers = buildBrowserHeaders(targetUrl);

  // First attempt
  let response;
  try {
    response = await axios.get(targetUrl, {
      headers,
      timeout: 20000,
      maxRedirects: 10,
      // Don't throw on non-2xx so we can inspect status
      validateStatus: () => true,
    });
  } catch (err) {
    // Network-level failure — throw as-is
    throw err;
  }

  // If we got a good response, return it
  if (response.status >= 200 && response.status < 400) {
    return response;
  }

  // ── Cookie retry for 403 ──────────────────────────────────────────
  if (response.status === 403) {
    // Collect cookies from the failed response
    const setCookieHeaders = response.headers['set-cookie'];
    if (setCookieHeaders && setCookieHeaders.length > 0) {
      const cookieString = setCookieHeaders
        .map(c => c.split(';')[0])
        .join('; ');

      const retryHeaders = { ...headers, Cookie: cookieString };
      const retry = await axios.get(targetUrl, {
        headers: retryHeaders,
        timeout: 20000,
        maxRedirects: 10,
        validateStatus: () => true,
      });

      if (retry.status >= 200 && retry.status < 400) {
        return retry;
      }
    }

    // Try once more with a Google referrer (some sites whitelist Google traffic)
    const googleHeaders = {
      ...headers,
      'Referer': 'https://www.google.com/',
      'Sec-Fetch-Site': 'cross-site',
    };
    const googleRetry = await axios.get(targetUrl, {
      headers: googleHeaders,
      timeout: 20000,
      maxRedirects: 10,
      validateStatus: () => true,
    });
    if (googleRetry.status >= 200 && googleRetry.status < 400) {
      return googleRetry;
    }

    throw new Error(`Site returned ${response.status} — it may require a real browser. Try a Shopify, Amazon, or WooCommerce product page instead.`);
  }

  throw new Error(`Unexpected status ${response.status} from ${targetUrl}`);
}

// ─── Chrome path detection ──────────────────────────────────────────────────

const CHROME_PATHS = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

function findChromePath() {
  for (const p of CHROME_PATHS) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return null;
}

/**
 * Headless browser fallback: launch Chrome, navigate to the URL, wait for
 * JS challenges to resolve and the page to fully render, then return the
 * final DOM HTML.
 */
async function fetchWithHeadlessBrowser(targetUrl) {
  if (!puppeteer) {
    throw new Error('Headless browser not available. Run: npm i puppeteer-extra puppeteer-extra-plugin-stealth');
  }

  const chromePath = findChromePath();
  if (!chromePath) {
    throw new Error('Chrome/Chromium not found. Install Google Chrome or set CHROME_PATH env var.');
  }

  console.log('  ↳ Launching stealth Chrome for:', targetUrl);
  const browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
      '--disable-infobars',
      '--window-size=1920,1080',
      '--disable-web-security',
    ],
  });

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1920, height: 1080 });

    // Navigate and wait for network to settle
    await page.goto(targetUrl, {
      waitUntil: 'networkidle2',
      timeout: 30000,
    });

    // Wait for any JS rendering
    await new Promise(r => setTimeout(r, 2000));

    // If challenge page, wait for auto-resolution (up to 15s)
    let title = await page.title();
    if (/verification|challenge|captcha|checking|just a moment/i.test(title)) {
      console.log('  ↳ Challenge detected, waiting for resolution...');
      for (let i = 0; i < 15; i++) {
        await new Promise(r => setTimeout(r, 1000));
        title = await page.title();
        if (!/verification|challenge|captcha|checking|just a moment/i.test(title)) {
          console.log('  ✓ Challenge resolved after', i + 1, 'seconds');
          break;
        }
      }
    }

    // Extra settle time for SPA rendering
    await new Promise(r => setTimeout(r, 2000));

    // Extract the fully-rendered HTML
    const html = await page.content();

    // Extract all visible image URLs directly from the live DOM
    const domImages = await page.evaluate(() => {
      const imgs = [];
      document.querySelectorAll('img').forEach(img => {
        const src = img.src || img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || '';
        if (src && !src.startsWith('data:')) imgs.push(src);
      });
      // Also grab background images from product containers
      document.querySelectorAll('[style*="background-image"]').forEach(el => {
        const match = el.style.backgroundImage.match(/url\(["']?(.*?)["']?\)/);
        if (match && match[1]) imgs.push(match[1]);
      });
      return imgs;
    });

    return { html, domImages };
  } finally {
    await browser.close();
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function resolveUrl(base, href) {
  try {
    return new URL(href, base).href;
  } catch {
    return null;
  }
}

/**
 * Clean Shopify lazy-load size tokens from a URL path.
 *
 * Strategy: only strip recognised size tokens that appear IMMEDIATELY before
 * the file extension (or before another known size token).  We NEVER touch
 * the base filename so filenames with underscores are not corrupted.
 *
 * Handled patterns (all must be at end-of-path before the extension):
 *   _{width}x{height}   _{width}x   {width}x{height}   {width}x
 *   _1200x1200          _800x        _345x@2x            _110x110@2x
 *   _65x65_crop_center  _f_…         _grande  _large  etc.
 */
function cleanImageUrl(rawUrl) {
  if (!rawUrl) return rawUrl;

  // Split on '?' so we only operate on the path, not query string
  const qIdx = rawUrl.indexOf('?');
  const qs   = qIdx !== -1 ? rawUrl.slice(qIdx) : '';
  let   path = qIdx !== -1 ? rawUrl.slice(0, qIdx) : rawUrl;

  // Match the extension so we can anchor replacements correctly
  // ext = e.g. ".jpg"  |  ".png"  |  ".webp"
  const extMatch = path.match(/\.[a-z0-9]+$/i);
  if (!extMatch) return rawUrl;          // no extension — leave untouched
  const ext  = extMatch[0];
  let   stem = path.slice(0, path.length - ext.length);

  // ── strip known size tokens from the STEM, right-to-left ──────────
  let changed = true;
  while (changed) {
    changed = false;
    const before = stem;

    // Shopify lazy-load template placeholders (must come first)
    stem = stem.replace(/\{width\}x\{height\}$/i, '');
    stem = stem.replace(/\{width\}x$/i,           '');
    stem = stem.replace(/\{width\}$/i,             '');
    stem = stem.replace(/\{height\}$/i,            '');

    // Numeric dimension suffixes  e.g. _1200x1200  _800x  _345x@2x  _110x110@2x
    stem = stem.replace(/_\d+x\d+(@\d+x)?(_crop_center)?$/i, '');
    stem = stem.replace(/_\d+x(@\d+x)?$/i,                    '');

    // Named Shopify size keywords
    stem = stem.replace(/_(grande|large|small|medium|compact|master|original)$/i, '');

    // Shopify crop/focus suffix  e.g.  _f  (used in sticky-cart thumbnails)
    // Only strip when it is a single letter preceded by an underscore
    // AND the stem would otherwise end with _<single-letter>
    // Restrict to known crop letters: f, c, t, b, l, r
    stem = stem.replace(/_[fctblr]$/i, '');

    // Trailing underscore left by any removal above
    stem = stem.replace(/_$/, '');

    if (stem !== before) changed = true;
  }

  return stem + ext + qs;
}


/**
 * Extract the raw image URL from marketplace resizer/proxy wrappers.
 * 
 * InspireUplift pattern:
 *   inspireuplift.com/resizer/?image=https://cdn.inspireuplift.com/...&width=1000&height=1000
 *   → https://cdn.inspireuplift.com/uploads/products/filename.png
 * 
 * Generic CDN proxy pattern:
 *   site.com/proxy?url=https://cdn.example.com/image.jpg
 */
function unwrapResizerUrl(rawUrl) {
  if (!rawUrl) return rawUrl;
  try {
    const u = new URL(rawUrl);
    // InspireUplift resizer
    if (u.pathname.includes('/resizer') && u.searchParams.has('image')) {
      return u.searchParams.get('image');
    }
    // Generic CDN proxy patterns
    for (const param of ['image', 'url', 'src', 'img']) {
      const inner = u.searchParams.get(param);
      if (inner && /^https?:\/\//.test(inner) && /\.(jpg|jpeg|png|webp|gif|avif)/i.test(inner)) {
        return inner;
      }
    }
  } catch {}
  return rawUrl;
}

/**
 * Normalise an image URL to a canonical key for deduplication.
 * First unwraps resizer/proxy URLs, then strips sizing query params
 * (width, height, w, h, size, crop, quality, etc.)
 * so that size variants collapse into one entry.
 */
function normalizeImageUrl(rawUrl) {
  try {
    // Unwrap resizer URLs first
    const unwrapped = unwrapResizerUrl(rawUrl);
    const u = new URL(unwrapped);
    const STRIP_PARAMS = [
      'width', 'height', 'w', 'h', 'size', 'crop',
      'quality', 'q', 'format', 'f', 'fit', 'dpr',
      'auto', 'compress', 'cs', 'dl', 'fm', 'ar',
      'wid', 'hei',
    ];
    for (const p of STRIP_PARAMS) u.searchParams.delete(p);
    // Normalise protocol: treat http and https as the same
    if (u.protocol === 'http:') u.protocol = 'https:';
    // Also clean path-based size suffixes for dedup
    u.pathname = cleanImageUrl(u.pathname);
    return u.href;
  } catch {
    return rawUrl;
  }
}

/**
 * Extract the numeric width from a URL (e.g. ?width=1946 → 1946).
 * Returns 0 if not found.
 */
function extractWidth(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const w = u.searchParams.get('width') || u.searchParams.get('w') || u.searchParams.get('wid');
    return w ? parseInt(w, 10) || 0 : 0;
  } catch {
    return 0;
  }
}

function pickHighestFromSrcset(srcset, base) {
  if (!srcset) return [];
  const candidates = srcset
    .split(',')
    .map((s) => s.trim().split(/\s+/))
    .filter((parts) => parts.length >= 1);

  const results = [];
  for (const parts of candidates) {
    const url = parts[0];
    const resolved = resolveUrl(base, url);
    if (resolved) results.push(resolved);
  }
  return results;
}

const BLACKLIST_PATTERNS = [
  /icon/i,
  /logo/i,
  /sprite/i,
  /avatar/i,
  /flag/i,
  /flagcdn\.com/i,
  /pixel/i,
  /spacer/i,
  /badge/i,
  /rating/i,
  /star[\-_\.]/i,
  /\.svg(\?|$)/i,
  /1x1/i,
  /blank\./i,
  /placeholder/i,
  /payment/i,
  /credit.?card/i,
  /social/i,
  /share/i,
  /cart/i,
  /wishlist/i,
  /arrow/i,
  /close/i,
  /search/i,
  /menu/i,
  /hamburger/i,
  /spinner/i,
  /loading/i,
  /data:image/i,
  // Tracking pixels & analytics
  /bat\.bing\.com/i,
  /adnxs\.com/i,
  /lantern\.roeye\.com/i,
  /doubleclick\.net/i,
  /facebook\.com\/tr/i,
  /google-analytics\.com/i,
  /googletagmanager\.com/i,
  /track\.php/i,
  /setuid/i,
];

function isProductImage(url) {
  return !BLACKLIST_PATTERNS.some((re) => re.test(url));
}

/**
 * Given a list of raw image URLs, deduplicate by normalised base,
 * keeping only the highest-resolution variant of each unique image.
 */
function deduplicateByBase(urls) {
  const map = new Map(); // normalised → { url, width }
  for (const raw of urls) {
    const key = normalizeImageUrl(raw);
    const w = extractWidth(raw);
    const existing = map.get(key);
    if (!existing || w > existing.width) {
      // Prefer the unwrapped CDN URL for highest quality
      const bestUrl = unwrapResizerUrl(raw);
      map.set(key, { url: bestUrl, width: w });
    }
  }
  return [...map.values()].map((v) => v.url);
}

// ─── Product gallery selectors (platform-aware) ─────────────────────────────

const GALLERY_SELECTORS = [
  // InspireUplift / marketplace sites
  '.product-gallery-slider img',
  '.product-gallery__slider img',
  '.product-images-slider img',
  '.product-detail-slider img',
  '.product-main-image img',
  '.slick-slide img',
  '.swiper-slide img',
  '.carousel-item img',
  '.owl-item img',
  '.product-gallery-thumbnails img',
  '[class*="gallery"][class*="slide"] img',
  '[class*="product"][class*="slide"] img',
  '[class*="product"][class*="carousel"] img',
  '[data-image-id] img',
  '[data-slide] img',
  '.main-image img',
  // Shopify (various theme variants)
  '.product__media-list img',
  '.product__media img',
  '.product-single__media img',
  '.product-single__media-wrapper img',
  'img.product-single__media',
  'img.product--image.media',
  '.product__photos img',
  '.product-gallery img',
  '.product-images img',
  'product-media img',
  '[data-product-media-type="image"] img',
  '.product-single__photo img',
  '.media-wrapper img',
  // WooCommerce
  '.woocommerce-product-gallery img',
  '.woocommerce-product-gallery__image img',
  '.flex-control-thumbs img',
  // Generic / common
  '.product-image-gallery img',
  '.pdp-gallery img',
  '.product-slider img',
  '.gallery-container img',
  '[data-gallery] img',
  '[class*="product"][class*="gallery"] img',
  '[class*="product"][class*="image"] img',
  '[class*="product"][class*="media"] img',
  '[class*="product"][class*="photo"] img',
  // AliExpress / Daraz
  '.image-viewer img',
  '.gallery-preview img',
  '.pdp-block img',
];

// ─── POST /scrape ───────────────────────────────────────────────────────────

app.post('/scrape', async (req, res) => {
  const { url } = req.body;

  if (!url) {
    return res.status(400).json({ error: 'URL is required.' });
  }

  try {
    let html;
    let extraDomImages = [];  // Images extracted directly from headless DOM
    let usedHeadless = false;

    // ── Step 1: Try fast axios fetch first ──
    try {
      const response = await fetchWithBrowserHeaders(url);
      html = response.data;

      // Detect challenge pages that slipped through as 200
      const $check = cheerio.load(html);
      const pageTitle = $check('title').text().toLowerCase();
      if (/verification|challenge|captcha|checking|just a moment/i.test(pageTitle)) {
        throw new Error('Challenge page detected');
      }
    } catch (axiosErr) {
      // ── Step 2: Fallback to headless browser ──
      console.log('  ↳ Axios failed:', axiosErr.message, '— trying headless browser...');
      try {
        const result = await fetchWithHeadlessBrowser(url);
        html = result.html;
        extraDomImages = result.domImages || [];
        usedHeadless = true;
      } catch (puppeteerErr) {
        console.error('  ✕ Headless fallback also failed:', puppeteerErr.message);
        return res.status(500).json({
          error: `Could not scrape this URL. ${puppeteerErr.message}`,
        });
      }
    }

    const $ = cheerio.load(html);

    // Collect all candidate URLs from a given <img> element.
    function extractFromImg(el) {
      const urls = [];

      const srcRaw = $(el).attr('src') || '';
      const srcIsTemplate = /\{width\}|\{height\}|_{width}|_{height}/i.test(srcRaw);
      const srcIsEmpty    = !srcRaw || srcRaw.trim() === '' || srcRaw.trim() === 'data:' || srcRaw.startsWith('data:image');

      if (!srcIsEmpty && !srcIsTemplate) {
        const resolved = resolveUrl(url, srcRaw);
        if (resolved) urls.push(resolved);
      } else {
        const lazyAttrs = [
          'data-src', 'data-zoom-image', 'data-large-image',
          'data-original', 'data-lazy-src',
        ];
        if (!srcIsEmpty && srcIsTemplate) lazyAttrs.unshift('src');

        for (const attr of lazyAttrs) {
          const raw = $(el).attr(attr);
          if (!raw || raw.trim() === '') continue;
          const cleaned  = cleanImageUrl(raw);
          const resolved = resolveUrl(url, cleaned);
          if (resolved) urls.push(resolved);
        }
      }

      if (urls.length === 0) {
        const srcset = $(el).attr('srcset') || $(el).attr('data-srcset');
        if (srcset) urls.push(...pickHighestFromSrcset(srcset, url));
      }

      return urls;
    }

    // ── Strategy 1: Try product gallery selectors first ──
    let galleryUrls = [];
    for (const selector of GALLERY_SELECTORS) {
      $(selector).each((_, el) => {
        galleryUrls.push(...extractFromImg(el));
      });
      if (galleryUrls.length > 0) break;
    }

    // ── Strategy 2: JSON-LD product images ──
    const jsonLdUrls = [];
    $('script[type="application/ld+json"]').each((_, el) => {
      try {
        const json = JSON.parse($(el).html());
        const items = Array.isArray(json) ? json : [json];
        for (const item of items) {
          const imgField = item.image;
          if (imgField) {
            const imgs = Array.isArray(imgField) ? imgField : [imgField];
            for (const img of imgs) {
              const src = typeof img === 'string' ? img : img.url || img.contentUrl;
              if (src) {
                const resolved = resolveUrl(url, src);
                if (resolved) jsonLdUrls.push(resolved);
              }
            }
          }
        }
      } catch { /* ignore malformed JSON-LD */ }
    });

    // ── Strategy 3: Open Graph images ──
    const ogUrls = [];
    const ogImage = $('meta[property="og:image"]').attr('content');
    if (ogImage) {
      const resolved = resolveUrl(url, ogImage);
      if (resolved) ogUrls.push(resolved);
    }
    $('meta[property="og:image:secure_url"]').each((_, el) => {
      const content = $(el).attr('content');
      if (content) {
        const resolved = resolveUrl(url, content);
        if (resolved) ogUrls.push(resolved);
      }
    });

    // ── Strategy 4: Extract images from inline JavaScript ──
    // Many SPAs (Vue/React/Next) embed product data in script tags
    const inlineJsUrls = [];
    $('script:not([src])').each((_, el) => {
      const scriptContent = $(el).html() || '';
      // Match common patterns: "image":"url", "images":["url",...], "src":"url"
      const urlRegex = /(?:"(?:image|images|src|url|original|large|full|zoom|photo|thumbnail|media_url|img_url|image_url)"\s*:\s*)"(https?:\/\/[^"]+\.(?:jpg|jpeg|png|webp|gif|avif)[^"]*)"/gi;
      let match;
      while ((match = urlRegex.exec(scriptContent)) !== null) {
        const resolved = resolveUrl(url, match[1]);
        if (resolved) inlineJsUrls.push(resolved);
      }
    });

    // ── Strategy 5: Fallback — all <img> tags on the page ──
    let allImgUrls = [];
    $('img').each((_, el) => {
      allImgUrls.push(...extractFromImg(el));
    });

    // ── Add headless DOM images ──
    const headlessUrls = extraDomImages
      .map(u => resolveUrl(url, u))
      .filter(Boolean);

    // Filter and normalize each strategy's raw URLs first
    const cleanGallery = galleryUrls.filter(isProductImage);
    const cleanJsonLd = jsonLdUrls.filter(isProductImage);
    const cleanOg     = ogUrls.filter(isProductImage);
    const cleanInline = inlineJsUrls.filter(isProductImage);
    const cleanHeadless = headlessUrls.filter(isProductImage);
    const cleanAll     = allImgUrls.filter(isProductImage);

    let rawImages = [];
    const hasGallery = cleanGallery.length > 0;
    const hasJsonLd = cleanJsonLd.length > 0;

    if (hasGallery || hasJsonLd) {
      // Tier 1: Specific product gallery or structured schema.org Product data found.
      // We combine them with OG images (very safe) but do NOT include general page/headless images.
      rawImages = [...cleanGallery, ...cleanJsonLd, ...cleanOg];
      console.log(`  ↳ Using Tier 1 sources (Gallery: ${cleanGallery.length}, JSON-LD: ${cleanJsonLd.length}, OG: ${cleanOg.length})`);
    } else if (cleanInline.length > 0) {
      // Tier 2: Specific script tag data (e.g. Next/React initial state payloads) found.
      rawImages = [...cleanInline, ...cleanOg];
      console.log(`  ↳ Using Tier 2 sources (Inline JS: ${cleanInline.length}, OG: ${cleanOg.length})`);
    } else {
      // Tier 3: Complete fallback to all page images (Headless DOM + raw HTML)
      rawImages = [...cleanOg, ...cleanHeadless, ...cleanAll];
      console.log(`  ↳ Using Tier 3 fallback sources (OG: ${cleanOg.length}, Headless: ${cleanHeadless.length}, HTML: ${cleanAll.length})`);
    }

    // Deduplicate by normalised base URL, keeping highest resolution
    const images = deduplicateByBase(rawImages);

    console.log(`  ✓ Found ${images.length} images${usedHeadless ? ' (via headless browser)' : ''}`);
    return res.json({ images });
  } catch (err) {
    console.error('Scrape error:', err.message);
    return res.status(500).json({
      error: 'Could not scrape this URL. The site may block scraping.',
    });
  }
});

// ─── GET /proxy ─────────────────────────────────────────────────────────────

app.get('/proxy', async (req, res) => {
  const { url } = req.query;

  if (!url) {
    return res.status(400).send('Missing url parameter.');
  }

  try {
    const headers = buildBrowserHeaders(url);
    // For images, adjust Accept header
    headers['Accept'] = 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8';
    headers['Sec-Fetch-Dest'] = 'image';
    headers['Sec-Fetch-Mode'] = 'no-cors';
    delete headers['Upgrade-Insecure-Requests'];

    const response = await axios.get(url, {
      responseType: 'arraybuffer',
      headers,
      timeout: 20000,
      maxRedirects: 10,
    });

    const contentType =
      response.headers['content-type'] || 'application/octet-stream';
    res.set('Content-Type', contentType);
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(Buffer.from(response.data));
  } catch (err) {
    console.error('Proxy error:', err.message);
    res.status(502).send('Failed to fetch image.');
  }
});

// ─── Start ──────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`\n  ╔══════════════════════════════════════╗`);
  console.log(`  ║   ImagePull Pro — Server Running     ║`);
  console.log(`  ║   http://localhost:${PORT}              ║`);
  console.log(`  ╚══════════════════════════════════════╝\n`);
});
