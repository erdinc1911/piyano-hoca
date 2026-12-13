/*
  Piyano Hoca – Nota bul aracısı (Cloudflare Worker)

  Ne yapar:
  - /ara?q=...      Beş klasik müzik arşivinde aynı anda arar, sonuçları tek listede döndürür.
  - /indir?u=...    Seçilen dosyayı indirip Piyano Hoca'ya verir (tarayıcı başka siteden
                    doğrudan dosya alamadığı için bu aracı gerekiyor).
  - /zip?u=...      Mutopia'nın .zip içindeki MIDI'lerinin adlarını listeler.
  - /durum          Her kaynağı kısa bir aramayla dener (kurulum kontrolü için).

  Kaynaklar: IMSLP, KernScores, Mutopia, CPDL.
  (piano-midi.de otomatik istekleri reddettiği için kullanılmıyor.)
  Sadece aşağıdaki adreslerden dosya indirir; başka bir site için kullanılamaz.
*/

const IZINLI_KOKENLER = [
  'https://erdinc1911.github.io',
  'http://localhost',
  'http://127.0.0.1'
];

const IZINLI_SITELER = [
  'imslp.org', 'imslp.eu', 'imslp.net', 'imslp.simssa.ca', 'petruccimusiclibrary.ca',
  'kern.humdrum.org', 'kern.ccarh.org',
  'mutopiaproject.org',
  'piano-midi.de',
  'cpdl.org'
];

const UA = 'PiyanoHoca-NotaBul/1.0 (kisisel kullanim; github.com/erdinc1911/piyano-hoca)';
const MAKS_DOSYA = 20 * 1024 * 1024;
const KAYNAK_SURE = 9000; // her kaynak için en fazla bekleme (ms)

export default {
  async fetch(istek, env, ctx) {
    const url = new URL(istek.url);
    const koken = istek.headers.get('Origin') || '';
    const cors = corsBasliklari(koken);

    if (istek.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (istek.method !== 'GET') return jsonYanit({ hata: 'Sadece GET' }, 405, cors);

    try {
      if (url.pathname === '/ara') return await ara(url, cors, ctx);
      if (url.pathname === '/indir') return await indir(url, cors);
      if (url.pathname === '/zip') return await zipListe(url, cors);
      if (url.pathname === '/durum') return await durum(cors, ctx);
      if (url.pathname === '/tani') return await tani(url, cors);
      if (url.pathname === '/') return jsonYanit({ ad: 'Piyano Hoca nota bul', surum: 6, tamam: true }, 200, cors);
      return jsonYanit({ hata: 'Bilinmeyen adres' }, 404, cors);
    } catch (e) {
      return jsonYanit({ hata: String((e && e.message) || e) }, 500, cors);
    }
  }
};

/* ---------------- Ortak ---------------- */

function corsBasliklari(koken) {
  const izinli = IZINLI_KOKENLER.some((k) => koken === k || koken.startsWith(k + ':'));
  const h = {
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Expose-Headers': 'X-Dosya-Adi, X-Dosya-Turu',
    'Vary': 'Origin'
  };
  if (izinli) h['Access-Control-Allow-Origin'] = koken;
  return h;
}

function jsonYanit(veri, durumKodu, ekBaslik) {
  return new Response(JSON.stringify(veri), {
    status: durumKodu || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, ekBaslik || {})
  });
}

function siteIzinli(adres) {
  let h;
  try { h = new URL(adres).hostname.toLowerCase(); } catch (e) { return false; }
  return IZINLI_SITELER.some((s) => h === s || h.endsWith('.' + s));
}

async function getir(adres, secenek) {
  const s = Object.assign({ headers: {} }, secenek || {});
  s.headers = Object.assign({ 'User-Agent': UA, 'Accept-Language': 'en' }, s.headers);
  const zaman = new AbortController();
  const t = setTimeout(() => zaman.abort(), s.sure || KAYNAK_SURE);
  s.signal = zaman.signal;
  try {
    return await fetch(adres, s);
  } finally {
    clearTimeout(t);
  }
}

async function metinGetir(adres, secenek) {
  const y = await getir(adres, secenek);
  if (!y.ok) throw new Error('HTTP ' + y.status);
  return await y.text();
}

async function jsonGetir(adres) {
  const y = await getir(adres, { headers: { Accept: 'application/json' } });
  if (!y.ok) throw new Error('HTTP ' + y.status);
  return await y.json();
}

// Önbellek: aynı arama bir gün boyunca siteleri tekrar yormaz
async function onbellekli(anahtar, saniye, ctx, uret) {
  const cache = caches.default;
  const istek = new Request('https://onbellek.piyano-hoca/' + encodeURIComponent(anahtar));
  const eski = await cache.match(istek);
  if (eski) return await eski.json();
  const veri = await uret();
  const yanit = new Response(JSON.stringify(veri), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + saniye }
  });
  const yaz = cache.put(istek, yanit);
  if (ctx && ctx.waitUntil) ctx.waitUntil(yaz); else await yaz;
  return veri;
}

const VARLIKLAR = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—' };
function varlikCoz(s) {
  return String(s)
    .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => (VARLIKLAR[n.toLowerCase()] !== undefined ? VARLIKLAR[n.toLowerCase()] : m));
}

function etiketSil(html) {
  return varlikCoz(String(html).replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function mutlak(href, taban) {
  try { return new URL(varlikCoz(href), taban).href; } catch (e) { return null; }
}

// Aksan ve büyük harf farkını kaldırır (Dvořák = dvorak)
function sade(s) {
  return String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/ı/g, 'i').replace(/ß/g, 'ss')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function kelimeler(q) {
  return sade(q).split(' ').filter((k) => k.length >= 2 || /^\d$/.test(k));
}

// Kaç arama kelimesi metinde geçiyor (0..1)
function eslesme(metin, kel) {
  if (!kel.length) return 0;
  const m = ' ' + sade(metin) + ' ';
  let n = 0;
  for (const k of kel) if (m.indexOf(' ' + k) >= 0) n++;
  return n / kel.length;
}

function bicimBul(ad) {
  const a = String(ad || '').toLowerCase().split('?')[0];
  if (/\.mxl$/.test(a)) return 'mxl';
  if (/\.(musicxml|xml)$/.test(a)) return 'musicxml';
  if (/\.midi?$/.test(a)) return 'mid';
  if (/\.zip$/.test(a)) return 'zip';
  return null;
}

/* ---------------- Arama ---------------- */

const KAYNAKLAR = {
  imslp: { ad: 'IMSLP', ara: imslpAra },
  kern: { ad: 'KernScores', ara: kernAra },
  mutopia: { ad: 'Mutopia', ara: mutopiaAra },
  cpdl: { ad: 'CPDL', ara: cpdlAra }
};

async function ara(url, cors, ctx) {
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  if (kelimeler(q).length === 0) return jsonYanit({ hata: 'Arama kelimesi çok kısa' }, 400, cors);
  const istenen = (url.searchParams.get('k') || Object.keys(KAYNAKLAR).join(','))
    .split(',').filter((k) => KAYNAKLAR[k]);

  const sonuc = await onbellekli('ara2|' + sade(q) + '|' + istenen.join(','), 86400, ctx, async () => {
    const hatalar = {};
    const parcalar = await Promise.all(istenen.map(async (k) => {
      try {
        const liste = await KAYNAKLAR[k].ara(q, ctx);
        return liste.map((s) => Object.assign({ kaynak: KAYNAKLAR[k].ad, kaynakKod: k }, s));
      } catch (e) {
        hatalar[k] = String((e && e.name === 'AbortError') ? 'zaman aşımı' : (e && e.message) || e);
        return [];
      }
    }));
    let liste = [].concat.apply([], parcalar);
    const kel = kelimeler(q);
    liste.forEach((s) => {
      s.puan = eslesme(s.baslik + ' ' + (s.besteci || '') + ' ' + (s.ek || ''), kel);
    });
    // Ortak sıralama: önce MusicXML, sonra temiz MIDI, sonra yorumlu MIDI; her grupta eşleşmeye göre
    const sira = (s) => (s.bicim === 'mxl' || s.bicim === 'musicxml' ? 0 : s.temiz ? 1 : 2);
    liste.sort((a, b) => sira(a) - sira(b) || (a.disaridan ? 1 : 0) - (b.disaridan ? 1 : 0) || b.puan - a.puan || a.baslik.localeCompare(b.baslik));
    // Aynı dosya iki kez çıkmasın
    const gorulen = new Set();
    liste = liste.filter((s) => (gorulen.has(s.url + '|' + (s.uye || '')) ? false : gorulen.add(s.url + '|' + (s.uye || ''))));
    return { q: q, sonuclar: liste.slice(0, 150), hatalar: hatalar };
  });
  return jsonYanit(sonuc, 200, Object.assign({ 'Cache-Control': 'no-store' }, cors));
}

/* ---- Mutopia: kendi arama sayfası ---- */
async function mutopiaAra(q) {
  const adres = 'https://www.mutopiaproject.org/cgibin/make-table.cgi?searchingfor=' + encodeURIComponent(q);
  const html = await metinGetir(adres);
  return mutopiaCoz(html, adres);
}

function mutopiaCoz(html, taban) {
  const sonuc = [];
  // Her eser kendi tablosunda
  const bloklar = html.split(/<table[\s>]/i).slice(1);
  for (const b of bloklar) {
    const hucreler = [];
    b.replace(/<td[^>]*>([\s\S]*?)<\/td>/gi, (m, ic) => { hucreler.push(etiketSil(ic)); return m; });
    const metin = hucreler.filter((h) => h);
    let baslik = metin[0] || '';
    let besteci = '';
    let enstruman = '';
    for (const h of metin) {
      if (!besteci && /^by\s/i.test(h)) besteci = h.replace(/^by\s+/i, '').replace(/\s*\([^)]*\)\s*$/, '');
      if (!enstruman && /^for\s/i.test(h)) enstruman = h.replace(/^for\s+/i, '');
    }
    const linkler = [];
    b.replace(/href\s*=\s*["']([^"']+)["']/gi, (m, h) => { linkler.push(h); return m; });
    for (const h of linkler) {
      const tam = mutlak(h, taban);
      if (!tam || !/\/ftp\//.test(tam)) continue;
      const ad = tam.split('/').pop();
      let bicim = bicimBul(ad);
      if (bicim === 'zip' && !/-mids\.zip$/i.test(ad)) continue; // sadece MIDI zip'leri
      if (!bicim) continue;
      if (!baslik) baslik = ad.replace(/\.[a-z]+$/i, '');
      sonuc.push({
        baslik: baslik, besteci: besteci, ek: enstruman,
        bicim: bicim === 'zip' ? 'mid' : bicim, zip: bicim === 'zip',
        url: tam, temiz: true,
        sayfa: tam.replace(/[^/]+$/, ''),
        lisans: 'Kamu malı / Creative Commons (eser sayfasına bakın)'
      });
    }
  }
  return sonuc;
}

/* ---- KernScores: tam not kodlamaları, MIDI olarak verilir ---- */
// KernScores birkaç adresten yayın yapıyor; biri yanıt vermezse sıradakini dene
const KERN_TABANLAR = ['https://kern.humdrum.org'];
async function kernAra(q) {
  let sonHata = null;
  for (const taban of KERN_TABANLAR) {
    const adres = taban + '/search?s=t&keyword=' + encodeURIComponent(q);
    try {
      const html = await metinGetir(adres, { sure: 4000 });
      return kernCoz(html, taban);
    } catch (e) {
      sonHata = e;
    }
  }
  throw sonHata || new Error('KernScores yanıt vermedi');
}

function kernCoz(html, taban) {
  taban = String(taban).replace(/^(https?:\/\/[^/]+).*$/, '$1');
  const sonuc = [];
  const gorulen = new Set();
  const re = /<a[^>]+href\s*=\s*["']([^"']*ksdata\?[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const href = varlikCoz(m[1]);
    const loc = (href.match(/[?&]location=([^&]+)/) || [])[1];
    const dosya = (href.match(/[?&]file=([^&]+)/) || [])[1];
    if (!loc || !dosya || !/\.krn$/i.test(dosya)) continue;
    const anahtar = loc + '/' + dosya;
    if (gorulen.has(anahtar)) continue;
    gorulen.add(anahtar);
    // Bağlantı metni çoğu zaman dosya adı; satırdaki diğer yazıyı başlık olarak kullan
    const sonrasi = html.slice(m.index, m.index + 600).split(/<\/tr>|<br\s*\/?>/i)[0];
    let baslik = etiketSil(sonrasi).replace(/\S+\.krn\b/gi, '').replace(/^[\s\-–:|]+/, '').trim() || etiketSil(m[2]) || dosya;
    const yolParca = decodeURIComponent(loc).split('/');
    const besteci = yolParca.length > 3 ? yolParca[3].charAt(0).toUpperCase() + yolParca[3].slice(1) : '';
    sonuc.push({
      baslik: baslik.slice(0, 160), besteci: besteci, ek: decodeURIComponent(loc).split('/').slice(4).join(' '),
      bicim: 'mid', zip: false, temiz: true,
      url: taban + '/cgi-bin/ksdata?location=' + loc + '&file=' + dosya + '&format=midi',
      sayfa: taban + '/cgi-bin/ksdata?location=' + loc + '&file=' + dosya + '&format=info',
      lisans: 'Araştırma ve kişisel kullanım (KernScores koşulları)'
    });
    if (sonuc.length >= 40) break;
  }
  return sonuc;
}

/* ---- piano-midi.de: arama yok; besteci sayfalarından dizin kurulur (7 gün saklanır) ---- */
async function pianoMidiAra(q, ctx) {
  const dizin = await onbellekli('pianomidi-dizin2', 7 * 86400, ctx, pianoMidiDizin);
  const kel = kelimeler(q);
  return dizin
    .map((d) => ({ d: d, p: eslesme(d.baslik + ' ' + d.besteci, kel) }))
    .filter((x) => x.p === 1)
    .slice(0, 40)
    .map((x) => ({
      baslik: x.d.baslik, besteci: x.d.besteci, ek: 'piyano',
      bicim: 'mid', zip: false, temiz: false, url: x.d.url, sayfa: x.d.sayfa,
      lisans: 'CC BY-SA (Bernd Krueger, piano-midi.de)'
    }));
}

async function pianoMidiDizin() {
  // Sitenin https sertifikası bozuk (Cloudflare 526 veriyor), bu yüzden http
  const ana = 'http://www.piano-midi.de/midi_files.htm';
  const html = await metinGetir(ana);
  const sayfalar = new Set();
  html.replace(/href\s*=\s*["']([^"'#]+\.htm)["']/gi, (m, h) => {
    const tam = mutlak(h, ana);
    if (tam && /piano-midi\.de\//.test(tam) && !/(midi_files|index|copy|faq|sitemap|news|links|technic|search|random|hilfe|help|history)/i.test(tam)) sayfalar.add(tam);
    return m;
  });
  const liste = [];
  const adresler = Array.from(sayfalar).slice(0, 35);
  const sonuclar = await Promise.all(adresler.map((a) => metinGetir(a).then((h) => [a, h]).catch(() => null)));
  for (const s of sonuclar) {
    if (!s) continue;
    pianoMidiSayfaCoz(s[1], s[0]).forEach((x) => liste.push(x));
  }
  return liste;
}

function pianoMidiSayfaCoz(html, sayfa) {
  const sonuc = [];
  const besteci = etiketSil((html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '')
    .replace(/classical piano midi page/i, '').replace(/[-–|:]+/g, ' ').trim();
  const satirlar = html.split(/<tr[\s>]/i);
  for (const satir of satirlar) {
    const midler = [];
    satir.replace(/<a[^>]+href\s*=\s*["']([^"']+\.mid)["'][^>]*>([\s\S]*?)<\/a>/gi, (m, h, ic) => { midler.push([h, etiketSil(ic)]); return m; });
    if (!midler.length) continue;
    const ilk = etiketSil((satir.match(/<td[^>]*>([\s\S]*?)<\/td>/i) || [])[1] || '');
    for (const [h, ic] of midler) {
      const tam = mutlak(h, sayfa);
      if (!tam) continue;
      // "format0" kopyaları tekrar sayılmasın
      if (/format0/i.test(tam) && midler.length > 1) continue;
      let baslik = ilk && ilk.length > 2 && !/\.mid$/i.test(ilk) ? ilk : ic;
      if (ic && ic.length > 2 && baslik !== ic && !/\.mid$/i.test(ic) && !/^(mid|midi|format ?\d)$/i.test(ic)) baslik = baslik + ' – ' + ic;
      sonuc.push({ baslik: (baslik || tam.split('/').pop()).slice(0, 160), besteci: besteci, url: tam, sayfa: sayfa });
    }
  }
  return sonuc;
}

/* ---- MediaWiki tabanlı arşivler (IMSLP, CPDL) ---- */
async function wikiAra(api, q, sayfaSayisi, kaynak) {
  const ara = await jsonGetir(api + '?action=query&list=search&format=json&srnamespace=0&srlimit=' + sayfaSayisi +
    '&srsearch=' + encodeURIComponent(q));
  const basliklar = ((ara.query && ara.query.search) || []).map((s) => s.title);
  const parcalar = await Promise.all(basliklar.map(async (b) => {
    try {
      const p = await jsonGetir(api + '?action=parse&format=json&redirects=1&prop=text&disablelimitreport=1&page=' + encodeURIComponent(b));
      const html = p.parse && p.parse.text ? (p.parse.text['*'] || p.parse.text) : '';
      const gercek = (p.parse && p.parse.title) || b;
      return kaynak === 'imslp' ? imslpSayfaCoz(String(html), gercek) : cpdlSayfaCoz(String(html), gercek);
    } catch (e) {
      return [];
    }
  }));
  return [].concat.apply([], parcalar);
}

// "Piano Sonata No.14, Op.27 No.2 (Beethoven, Ludwig van)" -> başlık + besteci
function wikiBaslikBol(t) {
  const m = String(t).match(/^(.*)\s+\(([^()]+)\)\s*$/);
  if (!m) return { baslik: t, besteci: '' };
  const b = m[2].split(',').map((x) => x.trim());
  return { baslik: m[1], besteci: b.length > 1 ? b.slice(1).join(' ') + ' ' + b[0] : m[2] };
}

async function imslpAra(q) {
  return wikiAra('https://imslp.org/api.php', q, 5, 'imslp');
}

function imslpSayfaCoz(html, baslik) {
  const sonuc = [];
  const bb = wikiBaslikBol(baslik);
  const sayfa = 'https://imslp.org/wiki/' + encodeURIComponent(baslik.replace(/ /g, '_'));
  const re = /href\s*=\s*["']([^"']*(?:ImagefromIndex|IMSLPDisclaimerAccept)\/(\d+)[^"']*)["']/gi;
  const baglar = [];
  let m;
  while ((m = re.exec(html))) baglar.push({ no: m[2], i: m.index });
  const gorulen = new Set();
  for (let k = 0; k < baglar.length; k++) {
    const no = baglar[k].no;
    if (gorulen.has(no)) continue;
    // Bu dosyaya ait yazı: bağlantıdan bir sonraki dosya bağlantısına kadar
    const bas = baglar[k].i;
    const bit = k + 1 < baglar.length ? Math.min(baglar[k + 1].i, bas + 1500) : bas + 1500;
    const parcaHtml = html.slice(bas, bit);
    const yazi = etiketSil(('<a ' + parcaHtml).replace(/<a\b[^>]*$/i, ''));
    const dosyaAdi = (parcaHtml.match(/[\w\-.%]+\.(mid|midi|mxl|musicxml|xml|pdf|mp3|flac|ogg|zip)\b/i) || [])[0] || '';
    let bicim = dosyaAdi ? bicimBul(dosyaAdi) : null;
    if (!bicim && !dosyaAdi) {
      if (/musicxml|music ?xml/i.test(yazi)) bicim = 'mxl';
      else if (/\bmidi?\b/i.test(yazi)) bicim = 'mid';
    }
    if (!bicim || bicim === 'zip') continue;
    gorulen.add(no);
    let parca = ((yazi.match(/(?:Complete|Movement|Mvt|No\.|Part|I{1,3}V?\.)[^#|]{0,60}/i) || [])[0] || '')
      .replace(/[\w\-.%]+\.(mid|midi|mxl|musicxml|xml)\b/gi, '').replace(/[\s\-–,;:]+$/, '').trim();
    sonuc.push({
      baslik: bb.baslik + (parca ? ' – ' + parca : ''),
      besteci: bb.besteci, ek: dosyaAdi,
      bicim: bicim, zip: false, temiz: true,
      url: 'https://imslp.org/wiki/Special:ImagefromIndex/' + no,
      // IMSLP otomatik indirmeye izin vermiyor: dosya kullanıcının tarayıcısında indirilir
      disaridan: true,
      sayfa: sayfa,
      lisans: 'IMSLP (dosya sayfasındaki lisansa bakın)'
    });
    if (sonuc.length >= 12) break;
  }
  return sonuc;
}

async function cpdlAra(q) {
  return wikiAra('https://www.cpdl.org/wiki/api.php', q, 5, 'cpdl');
}

function cpdlSayfaCoz(html, baslik) {
  const sonuc = [];
  const bb = wikiBaslikBol(baslik);
  const sayfa = 'https://www.cpdl.org/wiki/index.php/' + encodeURIComponent(baslik.replace(/ /g, '_'));
  const gorulen = new Set();
  const re = /href\s*=\s*["']([^"']+\.(?:mid|midi|mxl|musicxml|xml))["']/gi;
  let m;
  while ((m = re.exec(html))) {
    const tam = mutlak(m[1], 'https://www.cpdl.org/wiki/');
    if (!tam || gorulen.has(tam) || !siteIzinli(tam)) continue;
    gorulen.add(tam);
    const ad = decodeURIComponent(tam.split('/').pop());
    const cevre = etiketSil(html.slice(Math.max(0, m.index - 400), m.index));
    const editor = (cevre.match(/Editor:\s*([^()]{2,40})/i) || [])[1] || '';
    sonuc.push({
      baslik: bb.baslik, besteci: bb.besteci, ek: ad + (editor ? ' · ' + editor.trim() : ''),
      bicim: bicimBul(ad), zip: false, temiz: true, url: tam, sayfa: sayfa,
      lisans: 'CPDL lisansı (eser sayfasına bakın)'
    });
    if (sonuc.length >= 12) break;
  }
  return sonuc;
}

/* ---------------- İndirme ---------------- */

async function ham(adres) {
  if (!siteIzinli(adres)) throw new Error('Bu siteden indirme yapılamaz');
  let y = await getir(adres, { headers: { Cookie: 'imslpdisclaimeraccepted=yes' }, redirect: 'follow', sure: 20000 });
  if (!y.ok) throw new Error('Dosya alınamadı (HTTP ' + y.status + ')');
  let son = y.url || adres;
  const tur = (y.headers.get('Content-Type') || '').toLowerCase();
  // IMSLP bazen önce bir onay sayfası gösterir; sayfadaki gerçek dosya bağlantısını izle
  if (tur.indexOf('text/html') >= 0 && /imslp/i.test(son)) {
    const html = await y.text();
    const m = html.match(/href\s*=\s*["']([^"']*\/files\/[^"']+\.(?:mid|midi|mxl|xml|musicxml))["']/i) ||
      html.match(/href\s*=\s*["'](https?:\/\/[^"']+\.(?:mid|midi|mxl|xml|musicxml))["']/i);
    if (!m) throw new Error('IMSLP dosya bağlantısı bulunamadı');
    son = mutlak(m[1], son);
    y = await getir(son, { headers: { Cookie: 'imslpdisclaimeraccepted=yes' }, sure: 20000 });
    if (!y.ok) throw new Error('Dosya alınamadı (HTTP ' + y.status + ')');
    son = y.url || son;
  }
  const uzunluk = Number(y.headers.get('Content-Length') || 0);
  if (uzunluk > MAKS_DOSYA) throw new Error('Dosya çok büyük');
  const veri = new Uint8Array(await y.arrayBuffer());
  if (veri.length > MAKS_DOSYA) throw new Error('Dosya çok büyük');
  let ad = decodeURIComponent((son.split('?')[0].split('/').pop() || 'eser'));
  const cd = y.headers.get('Content-Disposition') || '';
  const cdAd = cd.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)/i);
  if (cdAd) ad = decodeURIComponent(cdAd[1]);
  return { veri: veri, ad: ad };
}

function dosyaTuru(veri) {
  if (veri.length >= 4 && veri[0] === 0x4d && veri[1] === 0x54 && veri[2] === 0x68 && veri[3] === 0x64) return 'mid';
  if (veri.length >= 4 && veri[0] === 0x50 && veri[1] === 0x4b) return 'zip';
  const bas = new TextDecoder().decode(veri.subarray(0, 600));
  if (/<score-(partwise|timewise)/i.test(bas) || /<!DOCTYPE score/i.test(bas)) return 'musicxml';
  if (/<html/i.test(bas)) return 'html';
  return 'bilinmiyor';
}

async function indir(url, cors) {
  const adres = url.searchParams.get('u') || '';
  const uye = url.searchParams.get('uye');
  const d = await ham(adres);
  let veri = d.veri;
  let ad = d.ad;
  let tur = dosyaTuru(veri);
  if (uye) {
    if (tur !== 'zip') throw new Error('Dosya zip değil');
    const zip = zipOku(veri);
    const g = zip.girdiler.find((x) => x.ad === uye);
    if (!g) throw new Error('Zip içinde bulunamadı: ' + uye);
    veri = await zip.ac(g);
    ad = uye.split('/').pop();
    tur = dosyaTuru(veri);
  } else if (tur === 'zip') {
    // .mxl de bir zip'tir: içinde müzik dosyası varsa olduğu gibi ver
    const zip = zipOku(veri);
    if (zip.girdiler.some((x) => /META-INF\/container\.xml$/i.test(x.ad) || /\.(musicxml|xml)$/i.test(x.ad))) tur = 'mxl';
  }
  if (tur === 'html' || tur === 'bilinmiyor') {
    return jsonYanit({ hata: 'İndirilen şey bir nota dosyası değil. Site giriş ya da onay istiyor olabilir.' }, 422, cors);
  }
  return new Response(veri, {
    headers: Object.assign({
      'Content-Type': 'application/octet-stream',
      'X-Dosya-Adi': encodeURIComponent(ad),
      'X-Dosya-Turu': tur,
      'Cache-Control': 'public, max-age=86400'
    }, cors)
  });
}

async function zipListe(url, cors) {
  const d = await ham(url.searchParams.get('u') || '');
  if (dosyaTuru(d.veri) !== 'zip') throw new Error('Dosya zip değil');
  const zip = zipOku(d.veri);
  const adlar = zip.girdiler.map((g) => g.ad).filter((a) => /\.midi?$/i.test(a));
  return jsonYanit({ adlar: adlar }, 200, cors);
}

// Küçük zip okuyucu (merkez dizinden)
function zipOku(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let son = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { son = i; break; }
  }
  if (son < 0) throw new Error('Zip okunamadı');
  const adet = dv.getUint16(son + 10, true);
  let p = dv.getUint32(son + 16, true);
  const girdiler = [];
  const coz = new TextDecoder();
  for (let i = 0; i < adet; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const yontem = dv.getUint16(p + 10, true);
    const boy = dv.getUint32(p + 20, true);
    const adUz = dv.getUint16(p + 28, true);
    const ekUz = dv.getUint16(p + 30, true);
    const yorumUz = dv.getUint16(p + 32, true);
    const yerel = dv.getUint32(p + 42, true);
    const ad = coz.decode(u8.subarray(p + 46, p + 46 + adUz));
    girdiler.push({ ad: ad, yontem: yontem, boy: boy, yerel: yerel });
    p += 46 + adUz + ekUz + yorumUz;
  }
  async function ac(g) {
    const q = g.yerel;
    const bas = q + 30 + dv.getUint16(q + 26, true) + dv.getUint16(q + 28, true);
    const sikisik = u8.subarray(bas, bas + g.boy);
    if (g.yontem === 0) return sikisik.slice();
    if (g.yontem !== 8) throw new Error('Desteklenmeyen zip sıkıştırması');
    const akis = new Response(new Blob([sikisik]).stream().pipeThrough(new DecompressionStream('deflate-raw')));
    return new Uint8Array(await akis.arrayBuffer());
  }
  return { girdiler: girdiler, ac: ac };
}

/* ---------------- Tanı (indirme sorunlarını görmek için) ---------------- */

async function tani(url, cors) {
  const adres = url.searchParams.get('u') || '';
  if (!siteIzinli(adres)) return jsonYanit({ hata: 'izinsiz site' }, 400, cors);
  const adimlar = [];
  let simdiki = adres;
  for (let i = 0; i < 5; i++) {
    const y = await getir(simdiki, { headers: { Cookie: 'imslpdisclaimeraccepted=yes' }, redirect: 'manual', sure: 15000 });
    const tur = y.headers.get('Content-Type') || '';
    const yer = y.headers.get('Location');
    const adim = { url: simdiki, durum: y.status, tur: tur, yer: yer };
    if (!yer && tur.indexOf('text/html') >= 0) {
      const h = await y.text();
      adim.baslik = etiketSil((h.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '');
      adim.baglantilar = (h.match(/href\s*=\s*["'][^"']*(?:\/files\/|imglnks|\.mid|\.mxl|\.xml|Disclaimer)[^"']*["']/gi) || []).slice(0, 8);
    }
    adimlar.push(adim);
    if (!yer) break;
    simdiki = mutlak(yer, simdiki);
  }
  return jsonYanit({ adimlar: adimlar }, 200, cors);
}

/* ---------------- Kurulum kontrolü ---------------- */

async function durum(cors, ctx) {
  const sonuc = {};
  await Promise.all(Object.keys(KAYNAKLAR).map(async (k) => {
    const t0 = Date.now();
    try {
      const l = await KAYNAKLAR[k].ara('chopin', ctx);
      sonuc[k] = { tamam: true, sonuc: l.length, ms: Date.now() - t0 };
    } catch (e) {
      sonuc[k] = { tamam: false, hata: String((e && e.message) || e), ms: Date.now() - t0 };
    }
  }));
  return jsonYanit(sonuc, 200, Object.assign({ 'Cache-Control': 'no-store' }, cors));
}
