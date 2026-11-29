// ZIP lokal lesen und entpacken – ohne fremde Bibliothek, nur mit zlib.
// Gebraucht fürs Entpacken über FTP (lib/ftp-unzip.js): Dort kann der Server keine Befehle ausführen,
// also lädt die App die ZIP herunter, entpackt sie hier und lädt den Inhalt wieder hoch.
// Unterstützt: „gespeichert“ (0) und „Deflate“ (8), ZIP64 (Dateien/Archive über 4 GB), UTF-8-Namen.
// Sicherheit: Pfade mit „..“ oder absolute Pfade werden abgelehnt, Verknüpfungen übersprungen,
// Prüfsumme (CRC-32) und Größe jeder Datei werden geprüft.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { t } = require('./i18n');

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_LOC64 = 0x07064b50;
const SIG_CEN = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const MAX32 = 0xffffffff;
const MAX16 = 0xffff;

// Ballast von macOS/Windows, den niemand auf dem Ziel haben will
const JUNK_RE = /(^|\/)(__MACOSX(\/|$)|\.DS_Store$|Thumbs\.db$|desktop\.ini$)/i;

const zipError = key => Object.assign(new Error(t(key)), { zip: true });

async function readAt(fh, pos, len) {
  const buf = Buffer.alloc(len);
  let got = 0;
  while (got < len) {
    const { bytesRead } = await fh.read(buf, got, len - got, pos + got);
    if (!bytesRead) break;
    got += bytesRead;
  }
  return buf.subarray(0, got);
}

const u64 = (buf, at) => Number(buf.readBigUInt64LE(at));

// Namen: UTF-8, wenn das Archiv es sagt oder die Bytes gültiges UTF-8 sind (macOS setzt das Zeichen nicht)
function decodeName(raw, utf8Flag) {
  if (utf8Flag) return raw.toString('utf8');
  const s = raw.toString('utf8');
  return s.includes('�') ? raw.toString('latin1') : s;
}

// Sicherer, relativer Pfad mit „/“ – oder null, wenn der Eintrag aus dem Zielordner ausbrechen würde
function safeName(name) {
  let n = String(name).replace(/\\/g, '/');
  const isDir = n.endsWith('/');
  n = n.replace(/^[a-zA-Z]:/, '').replace(/^\/+/, '');
  const parts = n.split('/').filter(s => s && s !== '.');
  if (!parts.length) return null;
  if (parts.some(s => s === '..' || s.includes('\0'))) return null;
  return parts.join('/') + (isDir ? '/' : '');
}

// Inhaltsverzeichnis lesen. Liefert [{ name, dir, method, crc, csize, size, offset, link, encrypted }]
async function listEntries(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const { size: fileSize } = await fh.stat();
    const tailLen = Math.min(fileSize, 22 + MAX16);
    const tail = await readAt(fh, fileSize - tailLen, tailLen);
    let e = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === SIG_EOCD) { e = i; break; }
    if (e < 0) throw zipError('zip.notZip');
    let count = tail.readUInt16LE(e + 10);
    let cdSize = tail.readUInt32LE(e + 12);
    let cdOffset = tail.readUInt32LE(e + 16);

    // ZIP64: Verweis direkt vor dem normalen Ende
    if (e >= 20 && tail.readUInt32LE(e - 20) === SIG_LOC64) {
      const at = u64(tail, e - 20 + 8);
      const z = await readAt(fh, at, 56);
      if (z.length === 56 && z.readUInt32LE(0) === SIG_EOCD64) {
        count = u64(z, 32);
        cdSize = u64(z, 40);
        cdOffset = u64(z, 48);
      }
    }
    if (cdOffset + cdSize > fileSize) throw zipError('zip.broken');

    const cd = await readAt(fh, cdOffset, cdSize);
    const out = [];
    let at = 0;
    for (let i = 0; i < count; i++) {
      if (at + 46 > cd.length || cd.readUInt32LE(at) !== SIG_CEN) throw zipError('zip.broken');
      const flags = cd.readUInt16LE(at + 8);
      const method = cd.readUInt16LE(at + 10);
      const crc = cd.readUInt32LE(at + 16);
      let csize = cd.readUInt32LE(at + 20);
      let size = cd.readUInt32LE(at + 24);
      const nLen = cd.readUInt16LE(at + 28);
      const xLen = cd.readUInt16LE(at + 30);
      const cLen = cd.readUInt16LE(at + 32);
      const madeBy = cd.readUInt16LE(at + 4) >> 8;
      const attr = cd.readUInt32LE(at + 38);
      let offset = cd.readUInt32LE(at + 42);
      const name = decodeName(cd.subarray(at + 46, at + 46 + nLen), flags & 0x800);

      // ZIP64-Zusatzfeld: ersetzt die Werte, die auf 0xFFFFFFFF stehen (in dieser Reihenfolge)
      let x = at + 46 + nLen;
      const xEnd = x + xLen;
      while (x + 4 <= xEnd) {
        const id = cd.readUInt16LE(x);
        const len = cd.readUInt16LE(x + 2);
        if (id === 0x0001) {
          let q = x + 4;
          if (size === MAX32 && q + 8 <= x + 4 + len) { size = u64(cd, q); q += 8; }
          if (csize === MAX32 && q + 8 <= x + 4 + len) { csize = u64(cd, q); q += 8; }
          if (offset === MAX32 && q + 8 <= x + 4 + len) { offset = u64(cd, q); }
        }
        x += 4 + len;
      }

      const unixMode = madeBy === 3 ? attr >>> 16 : 0;
      out.push({
        name, dir: name.endsWith('/') || (unixMode & 0o170000) === 0o040000, method, crc, csize, size, offset,
        link: (unixMode & 0o170000) === 0o120000, encrypted: !!(flags & 1),
      });
      at = xEnd + cLen;
    }
    return out;
  } finally {
    await fh.close();
  }
}

// Was wirklich entpackt wird (ohne Ballast, Verknüpfungen und unsichere Pfade)
function plan(entries) {
  const files = [];
  const dirs = new Set();
  let skipped = 0;
  for (const en of entries) {
    const rel = safeName(en.name);
    if (!rel) { skipped++; continue; }
    if (JUNK_RE.test(rel)) continue; // still weglassen, nicht als „übersprungen“ melden
    if (en.link) { skipped++; continue; }
    const clean = rel.replace(/\/$/, '');
    const parts = clean.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
    if (en.dir) dirs.add(clean);
    else files.push({ ...en, rel: clean });
  }
  return { files, dirs: [...dirs].sort(), skipped, total: files.reduce((s, f) => s + f.size, 0) };
}

// Liegt alles in genau einem Ordner? Dann dessen Name (sonst null) – wie der Finder:
// „Spiel.zip“ mit „Spiel/…“ wird zu „Spiel/…“, nicht „Spiel/Spiel/…“
function singleRoot(p) {
  if (!p.files.length) return null;
  const top = p.files[0].rel.split('/')[0];
  const under = r => r.startsWith(top + '/');
  if (!p.files.every(f => under(f.rel)) || !p.dirs.every(d => d === top || under(d))) return null;
  return top;
}

// Plan ohne den obersten Ordner (Pfade eine Ebene kürzer)
function stripRoot(p, top) {
  const cut = r => r.slice(top.length + 1);
  return { ...p, files: p.files.map(f => ({ ...f, rel: cut(f.rel) })), dirs: p.dirs.filter(d => d !== top).map(cut) };
}

// Prüfsumme und Größe beim Durchlaufen prüfen
function checker(entry) {
  let crc = 0;
  let n = 0;
  const hasCrc = typeof zlib.crc32 === 'function';
  return new Transform({
    transform(chunk, _enc, done) {
      n += chunk.length;
      if (n > entry.size) return done(zipError('zip.broken'));
      if (hasCrc) crc = zlib.crc32(chunk, crc);
      done(null, chunk);
    },
    flush(done) {
      if (n !== entry.size || (hasCrc && crc >>> 0 !== entry.crc >>> 0)) return done(zipError('zip.broken'));
      done();
    },
  });
}

// Eine Datei in target schreiben
async function extractEntry(zipFile, fh, entry, target) {
  if (entry.encrypted) throw zipError('zip.encrypted');
  if (entry.method !== 0 && entry.method !== 8) throw zipError('zip.method');
  const head = await readAt(fh, entry.offset, 30);
  if (head.length < 30 || head.readUInt32LE(0) !== SIG_LOCAL) throw zipError('zip.broken');
  const start = entry.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  const out = fs.createWriteStream(target);
  if (!entry.csize) {
    await pipeline((async function* () {})(), checker(entry), out);
    return;
  }
  const src = fs.createReadStream(zipFile, { start, end: start + entry.csize - 1 });
  const steps = entry.method === 8 ? [src, zlib.createInflateRaw(), checker(entry), out] : [src, checker(entry), out];
  await pipeline(...steps);
}

// Alles nach dest entpacken. opts.check(): wirft beim Abbrechen; opts.onFile(rel)
// Liefert den Plan (files, dirs, skipped, total)
async function extract(zipFile, dest, opts = {}) {
  const p = opts.plan || plan(await listEntries(zipFile));
  // Platz prüfen (fs.statfs gibt es nicht überall)
  if (fsp.statfs) {
    try {
      const s = await fsp.statfs(dest);
      if (p.total > s.bavail * s.bsize) throw zipError('zip.noSpace');
    } catch (err) { if (err.zip) throw err; }
  }
  for (const d of p.dirs) await fsp.mkdir(path.join(dest, ...d.split('/')), { recursive: true });
  const fh = await fsp.open(zipFile, 'r');
  try {
    for (const f of p.files) {
      if (opts.check) opts.check();
      const target = path.join(dest, ...f.rel.split('/'));
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await extractEntry(zipFile, fh, f, target);
      if (opts.onFile) opts.onFile(f.rel);
    }
  } finally {
    await fh.close();
  }
  return p;
}

module.exports = { listEntries, plan, extract, singleRoot, stripRoot, safeName, decodeName, JUNK_RE };
