const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { listEntries, plan, extract, safeName } = require('../../lib/zip-read');

// Kleiner ZIP-Ersteller für die Tests. entries: [{ name, data?, store?, mode?, utf8? }]
function makeZip(entries, { badCrc = false } = {}) {
  const locals = [];
  const cens = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = Buffer.from(e.data || '');
    const method = e.store || e.name.endsWith('/') ? 0 : 8;
    const comp = method === 8 ? zlib.deflateRawSync(data) : data;
    const crc = badCrc ? 1 : zlib.crc32(data);
    const flags = e.utf8 === false ? 0 : 0x800;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(e.mode ? 0x031e : 20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flags, 8);
    ch.writeUInt16LE(method, 10); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(((e.mode || 0) << 16) >>> 0, 38); ch.writeUInt32LE(offset, 42);
    locals.push(lh, name, comp);
    cens.push(ch, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(cens);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'zip-test-')); }
function writeZip(dir, entries, opts) { const f = path.join(dir, 'a.zip'); fs.writeFileSync(f, makeZip(entries, opts)); return f; }

test('zip-read: sichere Pfade', () => {
  assert.equal(safeName('ordner/datei.txt'), 'ordner/datei.txt');
  assert.equal(safeName('/abs/datei'), 'abs/datei');
  assert.equal(safeName('C:\\win\\x.txt'), 'win/x.txt');
  assert.equal(safeName('./a/./b/'), 'a/b/');
  assert.equal(safeName('../boese'), null);
  assert.equal(safeName('a/../../boese'), null);
  assert.equal(safeName(''), null);
});

test('zip-read: entpackt Deflate, Gespeichertes, Ordner und Umlaute', async () => {
  const dir = tmpDir();
  try {
    const big = 'Hallo Welt\n'.repeat(50000);
    const zip = writeZip(dir, [
      { name: 'spiel/' },
      { name: 'spiel/PARAM.SFO', data: 'abc', store: true },
      { name: 'spiel/USRDIR/EBOOT.BIN', data: big },
      { name: 'Größe.txt', data: 'ü' },
      { name: 'leer.txt', data: '' },
    ]);
    const out = path.join(dir, 'out');
    fs.mkdirSync(out);
    const p = await extract(zip, out);
    assert.equal(p.files.length, 4);
    assert.equal(fs.readFileSync(path.join(out, 'spiel', 'PARAM.SFO'), 'utf8'), 'abc');
    assert.equal(fs.readFileSync(path.join(out, 'spiel', 'USRDIR', 'EBOOT.BIN'), 'utf8'), big);
    assert.equal(fs.readFileSync(path.join(out, 'Größe.txt'), 'utf8'), 'ü');
    assert.equal(fs.statSync(path.join(out, 'leer.txt')).size, 0);
    assert.deepEqual(p.dirs, ['spiel', 'spiel/USRDIR']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('zip-read: lässt Ballast, Verknüpfungen und Ausbrüche weg', async () => {
  const dir = tmpDir();
  try {
    const zip = writeZip(dir, [
      { name: 'ok.txt', data: '1' },
      { name: '__MACOSX/._ok.txt', data: 'x' },
      { name: 'ordner/.DS_Store', data: 'x' },
      { name: '../../ausbruch.txt', data: 'x' },
      { name: 'link', data: '/etc/passwd', mode: 0o120777 },
    ]);
    const p = plan(await listEntries(zip));
    assert.deepEqual(p.files.map(f => f.rel), ['ok.txt']);
    assert.equal(p.skipped, 2); // Ausbruch + Verknüpfung; Ballast zählt nicht
    const out = path.join(dir, 'out');
    fs.mkdirSync(out);
    await extract(zip, out, { plan: p });
    assert.ok(!fs.existsSync(path.join(dir, 'ausbruch.txt')));
    assert.ok(!fs.existsSync(path.join(out, '__MACOSX')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('zip-read: erkennt beschädigte und falsche Dateien', async () => {
  const dir = tmpDir();
  try {
    const bad = writeZip(dir, [{ name: 'a.txt', data: 'hallo' }], { badCrc: true });
    const out = path.join(dir, 'out');
    fs.mkdirSync(out);
    await assert.rejects(extract(bad, out), /beschädigt|damaged/);
    const notZip = path.join(dir, 'b.zip');
    fs.writeFileSync(notZip, 'kein zip');
    await assert.rejects(listEntries(notZip), /keine gültige ZIP|not a valid ZIP/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ftp-unzip: lädt herunter, entpackt in neuen Ordner und lädt hoch', async () => {
  const root = tmpDir(); // spielt den FTP-Server
  try {
    fs.mkdirSync(path.join(root, 'games'));
    fs.mkdirSync(path.join(root, 'games', 'Spiel')); // gibt es schon -> neuer Name „Spiel (2)“
    fs.writeFileSync(path.join(root, 'games', 'Spiel.zip'), makeZip([{ name: 'Spiel/EBOOT.BIN', data: 'x'.repeat(100000) }, { name: 'liesmich.txt', data: 'hi' }]));
    const real = r => path.join(root, r);
    const cb = (fn, done) => { try { done(null, fn()); } catch (e) { done(Object.assign(e, { code: e.code === 'ENOENT' ? 2 : 4 })); } };
    const ftp = {
      isFtp: true,
      stat: (f, done) => cb(() => fs.statSync(real(f)), done),
      lstat: (f, done) => cb(() => fs.lstatSync(real(f)), done),
      mkdir: (f, done) => cb(() => fs.mkdirSync(real(f)), done),
      unlink: (f, done) => cb(() => fs.unlinkSync(real(f)), done),
      fastGet: (r, l, opts, done) => cb(() => fs.copyFileSync(real(r), l), done),
      fastPut: (l, r, opts, done) => cb(() => fs.copyFileSync(l, real(r)), done),
    };
    const transfers = require('../../lib/transfers').create(() => {}, { getSftp: async () => ftp });
    const handlers = {};
    require('../../lib/ftp-unzip').register({ ipcMain: { handle: (n, fn) => { handlers[n] = fn; } }, getSftp: async () => ftp, sftpError: e => e, transfers });
    const r = await handlers['archive:unpack-ftp'](null, 't1', '/games/Spiel.zip');
    assert.equal(r.folder, '/games/Spiel (2)');
    assert.equal(r.files, 2);
    // Alles in einem Ordner: dieser Ordner kommt direkt neben die ZIP (kein „Spiel/Spiel“)
    fs.writeFileSync(path.join(root, 'games', 'Neu.zip'), makeZip([{ name: 'BLES0001/' }, { name: 'BLES0001/USRDIR/EBOOT.BIN', data: 'e' }, { name: '__MACOSX/BLES0001/._x', data: 'm' }]));
    const r2 = await handlers['archive:unpack-ftp'](null, 't1', '/games/Neu.zip');
    assert.equal(r2.folder, '/games/BLES0001');
    assert.equal(fs.readFileSync(real('games/BLES0001/USRDIR/EBOOT.BIN'), 'utf8'), 'e');
    assert.equal(fs.readFileSync(real('games/Spiel (2)/Spiel/EBOOT.BIN'), 'utf8').length, 100000);
    assert.equal(fs.readFileSync(real('games/Spiel (2)/liesmich.txt'), 'utf8'), 'hi');
    assert.deepEqual(fs.readdirSync(real('games/Spiel')), []); // vorhandener Ordner unberührt
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
