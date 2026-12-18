// Legge SOLO inalpiarena.it e scrive public/events.json (+ public/status.json). Lanciato da GitHub Actions ogni 30 minuti.
const fs = require('fs'), path = require('path');
const BASE = (process.env.SITE_BASE || 'https://www.inalpiarena.it').replace(/\/$/, '');
const IMG_PARAMS = '?format=webp&width=1920&quality=75';   // stessi parametri degli URL indicati
const UA = 'Mozilla/5.0 (compatible; CaroselloEventi/1.0)';
const MESI = { gen:1, feb:2, mar:3, apr:4, mag:5, giu:6, lug:7, ago:8, set:9, ott:10, nov:11, dic:12 };
let sharp = null; try { sharp = require('sharp'); } catch {}
const pad = n => String(n).padStart(2, '0');
const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
// ieri, per non togliere troppo presto gli eventi di oggi (il filtro preciso lo fa il browser)
const minDate = () => { const t = new Date(Date.now() - 864e5); return iso(t.getFullYear(), t.getMonth() + 1, t.getDate()); };
async function get(url) {
  const r = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'it-IT,it;q=0.9' }, redirect: 'follow' });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.text();
}

// ---- scoperta delle pagine evento ----
const EVENT_RE = /\/eventi\/([^\/?#]+-ae\d+)\/?(?:[?#]|$)/;
const canon = u => { const m = u.match(EVENT_RE); return m ? `${BASE}/eventi/${m[1]}` : null; };   // /en/eventi/x -> /eventi/x

async function fromSitemaps() {
  const found = new Set(), seen = new Set(), queue = [BASE + '/sitemap.xml'];
  try { for (const m of (await get(BASE + '/robots.txt')).matchAll(/^\s*Sitemap:\s*(\S+)/gim)) queue.push(m[1]); } catch {}
  while (queue.length && seen.size < 40) {
    const u = queue.shift(); if (seen.has(u)) continue; seen.add(u);
    let xml; try { xml = await get(u); } catch { continue; }
    for (const m of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) {
      const loc = m[1].replace(/&amp;/g, '&');
      if (/\.xml(\?|$)/i.test(loc)) queue.push(loc); else { const c = canon(loc); if (c) found.add(c); }
    }
  }
  return found;
}

async function fromListing() {
  const diag = {};
  let chromium; try { ({ chromium } = require('playwright')); } catch { return { urls: new Set(), cards: new Map(), diag: {}, note: 'playwright non installato' }; }
  const urls = new Set(); let browser;
  try {
    browser = await chromium.launch({ args: ['--disable-blink-features=AutomationControlled'] });
    const ctx = await browser.newContext({ locale: 'it-IT', viewport: { width: 1440, height: 900 },
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' });
    const page = await ctx.newPage();
    // qualsiasi risposta (JSON/HTML) che nomina pagine evento le fa scoprire anche se non sono link nella pagina
    page.on('response', async r => { try { const t = r.headers()['content-type'] || ''; if (/json|html|javascript|text/.test(t)) for (const m of (await r.text()).matchAll(/\/eventi\/[a-z0-9-]+-ae\d+/gi)) { const c = canon(m[0]); if (c) urls.add(c); } } catch {} });
    const resp = await page.goto(`${BASE}/eventi`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    diag.status = resp && resp.status(); diag.finalUrl = page.url();
    await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    const ck = page.getByRole('button', { name: /accett|consent|ok|agree/i }); if (await ck.count()) await ck.first().click({ timeout: 3000 }).catch(() => {});
    await page.waitForSelector('a[href*="/eventi/"]', { timeout: 20000 }).catch(() => {});
    let prev = -1;
    for (let i = 0; i < 40; i++) {
      const hrefs = await page.$$eval('a[href]', as => as.map(a => a.href));
      hrefs.forEach(h => { const c = canon(h); if (c) urls.add(c); });
      if (urls.size === prev) break; prev = urls.size;
      await page.mouse.wheel(0, 6000);
      const more = page.getByRole('button', { name: /carica|mostra|altri|more/i });
      if (await more.count()) await more.first().click().catch(() => {});
      await page.waitForTimeout(1200);
    }
    diag.title = await page.title().catch(() => '');
    const all = await page.$$eval('a[href]', as => as.map(a => a.getAttribute('href')));
    diag.anchors = all.length; diag.sample = all.filter(h => /eventi|event|ticket/i.test(h)).slice(0, 15);
    const html = await page.content(); diag.htmlLen = html.length;
    for (const m of html.matchAll(/\/eventi\/[a-z0-9-]+-ae\d+/gi)) { const c = canon(m[0]); if (c) urls.add(c); }
    diag.text = (await page.evaluate(() => document.body.innerText).catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
    // legge i riquadri dell'elenco: "10 OTT -> 11 OTT" (intervallo con freccia) o "17 OTT" (giorno singolo), con l'anno dal titolo del mese
    const raw = await page.evaluate(() => {
      const RE = /\/eventi\/[^\/?#]+-ae\d+/, MON = ['gen','feb','mar','apr','mag','giu','lug','ago','set','ott','nov','dic'];
      const FULL = /^(gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre)\s+(20\d{2})$/i;
      const DM = new RegExp('(\\d{1,2})\\s*(' + MON.join('|') + ')\\b', 'gi');
      const heads = [...document.querySelectorAll('*')].filter(e => e.children.length === 0 && FULL.test((e.textContent || '').trim()));
      const norm = h => { const m = h.match(RE); return m ? m[0] : null; };
      const res = [], seen = new Set();
      for (const a of document.querySelectorAll('a[href]')) {
        const key = norm(a.href); if (!key) continue;
        let el = a, found = null;
        while (el && el !== document.body) {
          const links = new Set([...el.querySelectorAll('a[href]')].map(x => norm(x.href)).filter(Boolean));
          if (el.matches('a[href]')) links.add(key);
          if (links.size > 1) break;
          const txt = el.innerText || ''; DM.lastIndex = 0;
          const ms = [...txt.matchAll(DM)];
          if (ms.length) { found = { el, ms }; break; }
          el = el.parentElement;
        }
        if (!found) continue;
        let head = null; for (const h of heads) if (h.compareDocumentPosition(found.el) & 4) head = h;   // ultimo titolo prima del riquadro
        const hy = head ? +head.textContent.trim().match(/(20\d{2})$/)[1] : null;
        const id = key + '|' + found.ms.slice(0, 2).map(m => m[0]).join('>') + '|' + hy; if (seen.has(id)) continue; seen.add(id);
        res.push({ key, hy, a: [+found.ms[0][1], MON.indexOf(found.ms[0][2].toLowerCase()) + 1], b: found.ms[1] ? [+found.ms[1][1], MON.indexOf(found.ms[1][2].toLowerCase()) + 1] : null });
      }
      return res;
    });
    const cards = new Map(); const nowY = new Date().getFullYear(), nowM = new Date().getMonth() + 1;
    for (const r of raw) {
      let y = r.hy; if (!y) y = r.a[1] < nowM - 1 ? nowY + 1 : nowY;
      const start = iso(y, r.a[1], r.a[0]);
      let end = start; if (r.b) { const y2 = r.b[1] < r.a[1] ? y + 1 : y; end = iso(y2, r.b[1], r.b[0]); if (end < start) end = start; }
      const u = BASE + r.key; if (!cards.has(u)) cards.set(u, []); cards.get(u).push({ start, end });
    }
    return { urls, cards, diag };
  } catch (e) { return { urls, cards: new Map(), diag, note: 'errore elenco: ' + e.message }; }
  finally { if (browser) await browser.close(); }
}

// ---- lettura pagina evento ----
const decode = s => s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
function meta(html, prop) {
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const t = m[0];
    if (new RegExp(`(?:property|name)\\s*=\\s*["']${prop}["']`, 'i').test(t)) {
      const c = t.match(/content\s*=\s*"([^"]*)"/i) || t.match(/content\s*=\s*'([^']*)'/i);
      if (c) return decode(c[1]);
    }
  }
  return '';
}
const visibleText = html => decode(html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');
const cleanTitle = t => t.replace(/\s*[–-]\s*www\.inalpiarena\.it.*$/i, '').replace(/\s*Tickets,? Tour and Concert Dates.*$/i, '').replace(/\s*Tickets.*$/i, '').replace(/\s+/g, ' ').trim();

// ---- date: accetta molti formati (dic 15 2026 | 15 dic 2026 | 15 dicembre 2026 | 15/12/2026 | 2026-12-15) ----
const MESI_ALL = { gennaio:1,gen:1,jan:1,january:1, febbraio:2,feb:2,february:2, marzo:3,mar:3,march:3, aprile:4,apr:4,april:4, maggio:5,mag:5,may:5,
  giugno:6,giu:6,jun:6,june:6, luglio:7,lug:7,jul:7,july:7, agosto:8,ago:8,aug:8,august:8, settembre:9,set:9,sett:9,sep:9,sept:9,september:9,
  ottobre:10,ott:10,oct:10,october:10, novembre:11,nov:11,november:11, dicembre:12,dic:12,dec:12,december:12 };
const MN = Object.keys(MESI_ALL).sort((a, b) => b.length - a.length).join('|');
function datesIn(seg) {
  const out = new Set(); let m;
  const add = (y, mo, d) => { y = +y; mo = +mo; d = +d; if (y >= 2024 && y <= 2035 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) out.add(iso(y, mo, d)); };
  const A = new RegExp(`(?<![A-Za-zÀ-ÿ])(${MN})\\.?\\s*(\\d{1,2})(?:st|nd|rd|th)?,?\\s*(20\\d{2})(?!\\d)`, 'gi');
  const B = new RegExp(`(?<!\\d)(\\d{1,2})(?:st|nd|rd|th|°)?\\s*(${MN})\\.?,?\\s*(20\\d{2})(?!\\d)`, 'gi');
  const C = /(?<!\d)(\d{1,2})[\/.\-](\d{1,2})[\/.\-](20\d{2})(?!\d)/g;
  const D = /(20\d{2})-(\d{2})-(\d{2})/g;
  while ((m = A.exec(seg))) add(m[3], MESI_ALL[m[1].toLowerCase()], m[2]);
  while ((m = B.exec(seg))) add(m[3], MESI_ALL[m[2].toLowerCase()], m[1]);
  while ((m = C.exec(seg))) add(m[3], m[2], m[1]);
  while ((m = D.exec(seg))) add(m[1], m[2], m[3]);
  return out;
}
// Stage 1 (formato noto del sito, che funzionava): "dic 15 2026" nel blocco dopo "Info e biglietti".
// ATTENZIONE: oltre il blocco la pagina contiene date di ALTRE citta'/eventi (tour, testo promozionale): non vanno mai lette.
function parseDates(text) {
  const start = text.search(/Info e biglietti/i);
  const seg = text.slice(start < 0 ? 0 : start, (start < 0 ? 0 : start) + 3000);
  const re = /(?<![A-Za-zÀ-ÿ])(gen|feb|mar|apr|mag|giu|lug|ago|set|ott|nov|dic)\.?\s*(\d{1,2})\s*(20\d{2})(?!\d)/gi;
  const out = new Set(); let m;
  while ((m = re.exec(seg))) out.add(iso(m[3], MESI[m[1].toLowerCase()], +m[2]));
  return [...out].sort();
}
// Stage 2 (solo per le pagine che lo stage 1 non legge): finestra STRETTA subito dopo "Info e biglietti",
// accetta "nov 4 7 2026", "nov 4, 7 2026", "nov 4 - 7 2026", "4 nov 2026", "15/12/2026", "2026-12-15"
function parseDatesNear(text, html = '') {
  const start = text.search(/Info e biglietti/i);
  if (start >= 0) {
    const w = text.slice(start, start + 260), out = new Set(); let m;
    const A = new RegExp(`(?<![A-Za-zÀ-ÿ])(${MN})\\.?\\s*((?:\\d{1,2}(?:\\s*[,&\\-–]\\s*|\\s+)){0,12}\\d{1,2})\\s*(20\\d{2})(?!\\d)`, 'gi');
    while ((m = A.exec(w))) {
      const mo = MESI_ALL[m[1].toLowerCase()], days = m[2].match(/\d{1,2}/g).map(Number);
      days.forEach(d => { if (d >= 1 && d <= 31) out.add(iso(m[3], mo, d)); });
    }
    if (out.size) return [...out].sort();
    const near = datesIn(w); if (near.size) return [...near].sort();
  }
  const s = new Set();
  for (const m of html.matchAll(/"startDate"\s*:\s*"(20\d{2}-\d{2}-\d{2})/g)) s.add(m[1]);
  return [...s].sort();
}

// Colore d'accento: conta i pixel VIVI (saturi e abbastanza luminosi), ignorando nero, bianco e grigi.
// (il "dominant" di sharp conta tutti i pixel e con sfondi scuri restituisce quasi nero)
async function accentFromBuffer(buf) {
  const N = 64;
  const { data } = await sharp(buf).removeAlpha().resize(N, N, { fit: 'cover' }).raw().toBuffer({ resolveWithObject: true });
  const BINS = 24, bin = Array.from({ length: BINS }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
  let gw = 0, gr = 0, gg = 0, gb = 0;
  for (let i = 0; i < data.length; i += 3) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), v = mx / 255, sat = mx ? (mx - mn) / mx : 0;
    if (v > 0.25) { gw++; gr += r; gg += g; gb += b; }                 // per immagini quasi in bianco e nero
    if (v < 0.22 || sat < 0.28) continue;                              // scarta scuri, spenti e grigi
    let h = mx === mn ? 0 : mx === r ? ((g - b) / (mx - mn) + 6) % 6 : mx === g ? (b - r) / (mx - mn) + 2 : (r - g) / (mx - mn) + 4;
    const k = bin[Math.min(BINS - 1, Math.floor(h / 6 * BINS))], w = sat * sat * v;   // piu' vivo = piu' peso
    k.w += w; k.r += r * w; k.g += g * w; k.b += b * w;
  }
  // somma anche i due gruppi di tinta vicini, cosi' una tinta spezzata tra due bin non perde
  let best = -1, bs = 0;
  for (let i = 0; i < BINS; i++) { const sc = bin[i].w + 0.5 * (bin[(i + 1) % BINS].w + bin[(i + BINS - 1) % BINS].w); if (sc > bs) { bs = sc; best = i; } }
  let r, g, b;
  if (best < 0 || bs < 3) {                                            // immagine senza colori vivi
    if (!gw) return '#8a8a8a';
    r = gr / gw; g = gg / gw; b = gb / gw;
  } else {
    const ks = [best, (best + 1) % BINS, (best + BINS - 1) % BINS].map(i => bin[i]); let W = 0; r = g = b = 0;
    ks.forEach(k => { W += k.w; r += k.r; g += k.g; b += k.b; }); r /= W; g /= W; b /= W;
  }
  // rende il colore ben visibile come cornice: luminosita' minima e saturazione minima
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  if (mx < 170) { const f = 170 / Math.max(mx, 1); r *= f; g *= f; b *= f; }
  const m2 = Math.max(r, g, b), n2 = Math.min(r, g, b);
  if (m2 - n2 < 70 && m2 > 0) { const c = (m2 + n2) / 2; const k = 70 / Math.max(m2 - n2, 1); r = c + (r - c) * k; g = c + (g - c) * k; b = c + (b - c) * k; }
  return '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}
async function dominantColor(url) {
  if (!sharp) return null;
  try { return await accentFromBuffer(Buffer.from(await (await fetch(url, { headers: { 'user-agent': UA } })).arrayBuffer())); }
  catch { return null; }
}

const expand = (a, b) => { const out = []; const d = new Date(a + 'T12:00:00Z'), e = new Date(b + 'T12:00:00Z'); for (let i = 0; d <= e && i < 120; i++, d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10)); return out; };
// date finali: intervallo dell'elenco (freccia) = giorni continuativi; se la pagina elenca >=2 date singole dentro l'intervallo, valgono quelle (date non consecutive)
function finalDates(pageDates, ranges) {
  if (!ranges || !ranges.length) return pageDates;
  const all = new Set();
  for (const r of ranges) {
    const inR = pageDates.filter(d => d >= r.start && d <= r.end);
    if (r.start === r.end) all.add(r.start);
    else if (inR.length >= 2) inR.forEach(d => all.add(d));
    else expand(r.start, r.end).forEach(d => all.add(d));
  }
  return [...all].sort();
}

async function pool(items, n, fn) { const q = [...items]; await Promise.all(Array.from({ length: n }, async () => { while (q.length) await fn(q.shift()); })); }


(async () => {
  const out = __dirname;
  const st = { ok: false, lastRun: new Date().toISOString(), sources: {}, pages: 0, records: 0, warnings: [] };
  try {
    const [sm, li] = await Promise.all([fromSitemaps(), fromListing()]);
    st.sources = { sitemap: sm.size, elenco: li.urls.size, riquadri: li.cards.size, ...(li.note && { nota: li.note }) }; st.diag = li.diag;
    const urls = [...new Set([...sm, ...li.urls])];
    if (!urls.length) throw new Error("Nessuna pagina evento trovata ne' da sitemap ne' da elenco " + BASE + '/eventi');
    st.pages = urls.length;
    const events = [], accents = {}, from = minDate(), pending = [];
    await pool(urls, 5, async url => {
      try {
        const html = await get(url);
        const og = meta(html, 'og:image');
        const title = cleanTitle(meta(html, 'og:title') || (html.match(/<title>([^<]*)/i) || [])[1] || '');
        let dates = parseDates(visibleText(html));
        if (!og) { st.warnings.push('senza immagine (og:image): ' + url); return; }
        const ranges = li.cards.get(url);
        if (!dates.length && !(ranges && ranges.length)) { pending.push({ url, og, title, html }); return; }
        dates = finalDates(dates, ranges);
        const live = dates.filter(d => d >= from);
        if (!live.length) return;                                   // evento passato
        const image = new URL(og, BASE).href.split('?')[0] + IMG_PARAMS;
        if (!(image in accents)) accents[image] = await dominantColor(image);
        live.forEach(date => events.push({ title, date, image, url, ...(accents[image] && { accent: accents[image] }) }));
      } catch (e) { st.warnings.push(`errore ${url}: ${e.message}`); }
    });
    // pagine senza date nell'HTML: le riapro con il browser (la data puo' essere scritta via JavaScript)
    if (pending.length) {
      let chromium; try { ({ chromium } = require('playwright')); } catch {}
      let browser; if (chromium) try { browser = await chromium.launch(); } catch (e) { st.warnings.push('browser non avviabile: ' + e.message); }
      for (const p of pending) {
        let dates = [], text = '';
        if (browser) try {
          const pg = await browser.newPage({ locale: 'it-IT' });
          await pg.goto(p.url, { waitUntil: 'networkidle', timeout: 60000 }); await pg.waitForTimeout(1500);
          text = (await pg.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ');
          dates = parseDates(text); if (!dates.length) dates = parseDatesNear(text, await pg.content()); await pg.close();
        } catch (e) { st.warnings.push(`errore browser ${p.url}: ${e.message}`); }
        if (!dates.length) { const i = text.search(/Info e biglietti/i); st.warnings.push('senza date riconosciute: ' + p.url + ' | testo: ' + (text || visibleText(p.html)).slice(Math.max(0, i), Math.max(0, i) + 400)); continue; }
        const live = dates.filter(d => d >= from); if (!live.length) continue;
        const image = new URL(p.og, BASE).href.split('?')[0] + IMG_PARAMS;
        if (!(image in accents)) accents[image] = await dominantColor(image);
        live.forEach(date => events.push({ title: p.title, date, image, url: p.url, ...(accents[image] && { accent: accents[image] }) }));
      }
      if (browser) await browser.close();
    }
    if (!events.length && st.warnings.length) throw new Error('Nessun evento letto correttamente. Primo avviso: ' + st.warnings[0]);
    events.sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title));
    st.ok = true; st.records = events.length; st.warnings = st.warnings.slice(0, 50); st.urls = urls;
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'events.json'), JSON.stringify(events, null, 1));
    fs.writeFileSync(path.join(out, 'status.json'), JSON.stringify(st, null, 1));
    console.log(`OK: pagine ${st.pages}, record ${events.length}, avvisi ${st.warnings.length}`);
  } catch (e) {
    console.error('ERRORE:', e.message, JSON.stringify(st));
    // lettura fallita: si mantengono gli ultimi dati buoni gia' pubblicati e si pubblica lo stato con la diagnosi
    st.error = e.message; let prevData = null;
    try {
      const repo = process.env.GITHUB_REPOSITORY || 'Event-Inalpi/carosello-eventi'; const [o, r] = repo.split('/');
      const txt = await (await fetch(`https://${o.toLowerCase()}.github.io/${r}/events.json?t=${Date.now()}`)).text();
      if (Array.isArray(JSON.parse(txt)) && JSON.parse(txt).length) prevData = txt;
    } catch {}
    st.keptPrevious = !!prevData;
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'events.json'), prevData || '[]');
    fs.writeFileSync(path.join(out, 'status.json'), JSON.stringify(st, null, 1));
  }
})();
