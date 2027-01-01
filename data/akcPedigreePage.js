// akcPedigreePage.js — reads the Research Pedigree page an AKC link opens
// (www.apps.akc.org/cgi-bin/store/view.pl?…&txn_id=…), for Import Pedigrees.
//
// AKC lets other sites read that page, so the browser fetches it directly: no
// server, no cloud account. The chart on it is a real table, where each box's row
// and rowspan say exactly whose sire or dam it is, so nothing is guessed from
// positions as it is with a PDF. The result has parsePedigree's shape and goes
// through the same review and save (data/pedigreeImport.js).
//
// A link carries an AKC session and doesn't open without it, so the whole address is
// kept (`pedigree_links` on the dog, written by commitImport) to open the page again
// from Import Pedigrees. It's only ever sent to AKC: never logged, and private in
// data/syncRegistry.js. No DOM here, so it's tested directly (tests/akcPedigreePage.test.js).
import { parseHeader, chartDog, fillSubject } from './pedigreeParse.js';

const TIMEOUT_MS = 30000;
export const LINK_FAILED = 'This link didn’t open a pedigree. Open it on AKC’s site, save the page as a PDF, and add the PDF here.';
export const NOT_A_LINK = 'That isn’t an AKC pedigree link. Open the pedigree on AKC’s site and copy the whole address.';
export const NO_CONNECTION = 'Couldn’t reach AKC. Check your connection and try again.';

// The AKC pedigree links in what she pasted, each once: [{ id, url }], id the
// transaction number. The address is rebuilt, so only these two values go to AKC.
export function akcLinks(text) {
  const out = new Map();
  for (const word of String(text || '').split(/[\s<>"]+/)) {
    let u;
    try { u = new URL(/^(www\.)?apps\.akc\.org\//i.test(word) ? `https://${word}` : word); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || !/^(www\.)?apps\.akc\.org$/i.test(u.hostname) || u.pathname !== '/cgi-bin/store/view.pl') continue;
    const id = u.searchParams.get('txn_id') || '';
    if (!/^\d+$/.test(id) || out.has(id)) continue;
    const q = new URLSearchParams();
    if (u.searchParams.get('akcsess')) q.set('akcsess', u.searchParams.get('akcsess'));
    q.set('txn_id', id);
    out.set(id, { id, url: `https://www.apps.akc.org/cgi-bin/store/view.pl?${q}` });
  }
  return [...out.values()];
}

// Fetch a link. → { parsed } for a pedigree page, { file } when AKC answers with a
// PDF (read like one she chose). Throws an Error with the message to show.
export async function readAkcLink(url, { fetch = globalThis.fetch } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  let res;
  let buf;
  try {
    res = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal: ctl.signal });
    buf = await res.arrayBuffer();
  } catch {
    throw new Error(NO_CONNECTION);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error(LINK_FAILED);
  const bytes = new Uint8Array(buf);
  if (String.fromCharCode(...bytes.slice(0, 5)) === '%PDF-') {
    return { file: new File([buf], 'AKC pedigree.pdf', { type: 'application/pdf' }) };
  }
  const parsed = parseAkcPage(new TextDecoder('utf-8').decode(bytes));
  if (!parsed.dogs.size) throw new Error(LINK_FAILED);
  return { parsed };
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const fromCode = (n) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '');
const textOf = (html) => html.replace(/<[^>]*>/g, ' ')
  .replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (all, dec, hex, name) => (dec ? fromCode(Number(dec))
    : hex ? fromCode(parseInt(hex, 16)) : ENTITIES[name.toLowerCase()] ?? all))
  .replace(/\s+/g, ' ').trim();

// The page's HTML → { header, dogs: Map(path → dog), generations, warnings }.
export function parseAkcPage(html) {
  const src = String(html || '').replace(/<!--[\s\S]*?-->/g, '');
  const at = src.search(/<td\b[^>]*\bPEDDATA\b/i);
  const none = { header: {}, dogs: new Map(), generations: 0, warnings: [] };
  if (at < 0) return none;

  // The heading: "Label:" cells, each followed by its value's.
  const cells = [...src.slice(0, at).matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => textOf(m[1]));
  const lines = ['American Kennel Club'];
  cells.forEach((c, i) => { if (/:$/.test(c) && cells[i + 1] && !/:$/.test(cells[i + 1])) lines.push(`${c} ${cells[i + 1]}`); });
  const header = parseHeader(lines.map((text) => ({ text })));

  // The chart: the dog's cell spans every row; a cell spanning 1/2^g of them is in
  // generation g, and the row it starts on, in binary, is its path (0 sire, 1 dam).
  const chart = src.slice(at).split(/<\/table/i)[0];
  const dogs = new Map();
  let rows = 0;
  let generations = 0;
  chart.split(/<tr\b[^>]*>/i).forEach((tr, row) => {
    for (const m of tr.matchAll(/<td\b([^>]*)>([\s\S]*?)(?=<td\b|<\/tr|$)/gi)) {
      if (!/\bPEDDATA\b/i.test(m[1])) continue;
      const span = Number(m[1].match(/rowspan\s*=\s*["']?(\d+)/i)?.[1] || 1);
      if (!rows) rows = span;
      const g = Math.log2(rows / span);
      if (!Number.isInteger(g) || g < 0 || row % span || row >= rows) continue;
      const path = g ? (row / span).toString(2).padStart(g, '0').replace(/0/g, 's').replace(/1/g, 'd') : '';
      const [name, ...details] = m[2].split(/<br\b[^>]*>/i).map(textOf).filter(Boolean);
      if (!name || dogs.has(path)) continue;
      dogs.set(path, chartDog({ name, details }, path, header));
      generations = Math.max(generations, g);
    }
  });
  if (!dogs.has('')) return none;
  fillSubject(dogs.get(''), header);
  return { header, dogs, generations, warnings: [] };
}
