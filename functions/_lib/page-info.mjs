// functions/_lib/page-info.mjs
// Pulls a product image and contact numbers out of a page's HTML. Shared by the
// evaluator API (Cloudflare) and scripts/hot-product-scan.mjs (Node), so both
// find images the same way. Plain ESM, no platform APIs.

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

function decode(s) {
  return String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'");
}

function absolute(src, base) {
  const s = decode(src).trim();
  if (!s || /^data:/i.test(s)) return '';
  try { return new URL(s, base).href; } catch { return ''; }
}

const tagAttr = (tag, name) => {
  const m = tag.match(new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : '';
};

// Best product image on the page. Tries, in order: og:image, twitter:image,
// JSON-LD Product image, link rel=image_src, then the first large-looking <img>.
export function extractImage(html, baseUrl) {
  html = String(html || '');
  const candidates = [];

  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    const key = (tagAttr(tag, 'property') || tagAttr(tag, 'name')).toLowerCase();
    if (['og:image', 'og:image:secure_url', 'og:image:url', 'twitter:image', 'twitter:image:src'].includes(key)) {
      candidates.push(tagAttr(tag, 'content'));
    }
  }

  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const stack = [JSON.parse(m[1].trim())];
      while (stack.length) {
        const n = stack.pop();
        if (Array.isArray(n)) { stack.push(...n); continue; }
        if (!n || typeof n !== 'object') continue;
        if (n.image) {
          const img = Array.isArray(n.image) ? n.image[0] : n.image;
          candidates.push(typeof img === 'string' ? img : img?.url || img?.contentUrl || '');
        }
        if (n['@graph']) stack.push(n['@graph']);
      }
    } catch { /* ignore bad JSON-LD */ }
  }

  const link = html.match(/<link\b[^>]*rel=["']image_src["'][^>]*>/i);
  if (link) candidates.push(tagAttr(link[0], 'href'));

  for (const tag of html.match(/<img\b[^>]*>/gi) || []) {
    const src = tagAttr(tag, 'data-src') || tagAttr(tag, 'data-lazy-src') || tagAttr(tag, 'src');
    if (!src || /logo|icon|sprite|avatar|pixel|spinner|placeholder|\.svg(\?|$)|\.gif(\?|$)/i.test(src)) continue;
    const w = parseInt(tagAttr(tag, 'width'), 10);
    if (w && w < 150) continue;
    candidates.push(src);
    if (candidates.length > 40) break;
  }

  for (const c of candidates) {
    if (/[<>"{}]|%=|&lt;/.test(String(c))) continue;      // unrendered template junk
    const url = absolute(c, baseUrl);
    if (/^https?:\/\//i.test(url)) return url;
  }
  return '';
}

// Sri Lankan and international numbers: tel: links first, then numbers written
// in the text near the words contact / call / phone / hotline / whatsapp.
export function extractPhones(html) {
  html = String(html || '');
  const found = [];
  const add = (raw) => {
    const digits = decode(raw).replace(/[^\d+]/g, '');
    const plain = digits.replace(/^\+/, '');
    if (plain.length < 9 || plain.length > 13) return;
    if (/^(\d)\1+$/.test(plain)) return;
    if (!found.some(f => f.replace(/\D/g, '').slice(-9) === plain.slice(-9))) found.push(digits.startsWith('+') ? digits : digits);
  };
  for (const m of html.matchAll(/href=["']tel:([^"']+)["']/gi)) add(decodeURIComponent(m[1]));
  const text = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ');
  for (const m of text.matchAll(/(?:call|phone|tel|hotline|whats\s?app|contact)[^0-9+]{0,25}((?:\+?94|0)[\s\-()]*\d[\d\s\-()]{7,13}\d)/gi)) add(m[1]);
  return found.slice(0, 3);
}

export async function fetchHtml(url, { timeoutMs = 12000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,*/*' }, redirect: 'follow' });
    if (!res.ok) return '';
    return (await res.text()).slice(0, 600000);
  } catch { return ''; }
  finally { clearTimeout(timer); }
}

// Pages that block plain requests often still answer through a reader proxy.
// Last resort for the image only.
export async function fetchHtmlViaReader(url, { timeoutMs = 15000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch('https://r.jina.ai/' + url, { signal: ctrl.signal, headers: { 'X-Return-Format': 'html', 'User-Agent': BROWSER_UA } });
    if (!res.ok) return '';
    return (await res.text()).slice(0, 600000);
  } catch { return ''; }
  finally { clearTimeout(timer); }
}
