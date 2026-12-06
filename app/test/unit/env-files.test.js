// .env auf dem Server lesen/speichern/zurückholen (lib/env-files.js): die erzeugten Shell-Befehle laufen hier echt in sh.
// Rechte-Fälle (Datei für den Benutzer nicht lesbar) brauchen einen normalen Benutzer: als root sind alle Dateien lesbar,
// dort werden sie übersprungen. sudo ist eine Attrappe: sie „erhebt“ nur, indem sie die Datei kurz freigibt.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const envFiles = require('../../lib/env-files');

const NO_SH = process.platform === 'win32';
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
const opts = { skip: NO_SH && 'braucht sh' };
const rights = { skip: (NO_SH && 'braucht sh') || (IS_ROOT && 'als root sind alle Dateien lesbar') };

const STAMP = '20260101-000000';
const ENV_TEXT = 'DISCORD_TOKEN=abc\nSESSION_SECRET=xyz\n';

// Arbeitsordner mit HOME, Zieldatei und Attrappe für sudo. sudoMode: 'ok' (geht ohne Passwort) oder 'password' (geht nicht)
function setup(mode = 0o600, sudoMode = 'password') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3env-'));
  const home = path.join(dir, 'home'); fs.mkdirSync(home);
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, ENV_TEXT, { mode });
  fs.chmodSync(file, mode);
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  const log = path.join(dir, 'sudo.log');
  fs.writeFileSync(path.join(bin, 'sudo'), [
    '#!/bin/sh',
    'printf "%s\\n" "$*" >> "$SUDO_LOG"',                  // nicht echo: das nimmt ein führendes -n als Option
    '[ "$1" = -n ] && shift',
    sudoMode === 'ok' ? '' : 'exit 1',
    '[ "$1" = true ] && exit 0',
    '[ -n "$TARGET" ] && chmod u+rw "$TARGET"',          // „Administratorrechte“: Datei kurz freigeben …
    '"$@"; rc=$?',
    '[ -n "$TARGET" ] && chmod "$TARGET_MODE" "$TARGET"',  // … und wieder zusperren
    'exit $rc',
  ].join('\n') + '\n', { mode: 0o755 });
  const run = cmd => {
    const r = spawnSync('sh', ['-c', cmd], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, SUDO_LOG: log, TARGET: file, TARGET_MODE: mode.toString(8) },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const sudoCalls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  const backups = () => {
    const d = path.join(home, '.s3cure', 'env-backups');
    return fs.existsSync(d) ? fs.readdirSync(d).filter(n => n !== '.next') : [];
  };
  const backupPath = n => path.join(home, '.s3cure', 'env-backups', n);
  const mtime = () => Math.floor(fs.statSync(file).mtimeMs / 1000);
  const read = () => { fs.chmodSync(file, 0o600); const t = fs.readFileSync(file, 'utf8'); fs.chmodSync(file, mode); return t; };
  return { dir, home, file, run, sudoCalls, backups, backupPath, mtime, read, done: () => { try { fs.chmodSync(file, 0o600); } catch {} fs.rmSync(dir, { recursive: true, force: true }); } };
}
const parseRead = out => { const [m, b64 = ''] = out.split('\n'); return { mtime: Number(m), text: Buffer.from(b64.trim(), 'base64').toString('utf8') }; };

test('.env lesen: lesbare Datei kommt ohne sudo vollständig an', opts, () => {
  const s = setup(0o644);
  try {
    const r = s.run(envFiles.readCmd(s.file));
    assert.equal(r.code, 0);
    assert.deepEqual(parseRead(r.out), { mtime: s.mtime(), text: ENV_TEXT });
    assert.deepEqual(s.sudoCalls(), []);
  } finally { s.done(); }
});

test('.env lesen: fehlende Datei gibt „missing“ und Exit 2', opts, () => {
  const s = setup();
  try {
    const r = s.run(envFiles.readCmd(path.join(s.dir, 'gibt-es-nicht')));
    assert.equal(r.code, 2);
    assert.match(r.err, /missing/);
  } finally { s.done(); }
});

test('.env lesen: nicht lesbar und sudo braucht Passwort -> Fehler @@denied statt leerem Text', rights, () => {
  const s = setup(0o000, 'password');
  try {
    const r = s.run(envFiles.readCmd(s.file));
    assert.equal(r.code, 4);
    assert.match(r.err, /@@denied/);
    assert.equal(r.out, '', 'keine Ausgabe, die wie eine leere Datei aussieht');
  } finally { s.done(); }
});

test('.env lesen: nicht lesbar, aber sudo ohne Passwort -> wird mit sudo -n gelesen', rights, () => {
  const s = setup(0o000, 'ok');
  try {
    const r = s.run(envFiles.readCmd(s.file));
    assert.equal(r.code, 0);
    assert.equal(parseRead(r.out).text, ENV_TEXT);
    assert.ok(s.sudoCalls().some(c => /^-n sh -c /.test(c)), 'sudo -n sh -c …');
  } finally { s.done(); }
});

test('.env speichern: Backup + neuer Inhalt, Rechte bleiben, kein sudo bei eigener Datei', opts, () => {
  const s = setup(0o640);
  try {
    const r = s.run(envFiles.writeCmd(s.file, 'A=1\n', s.mtime(), STAMP));
    assert.equal(r.code, 0, r.err);
    assert.equal(fs.readFileSync(s.file, 'utf8'), 'A=1\n');
    assert.equal(fs.statSync(s.file).mode & 0o777, 0o640);
    const b = s.backups();
    assert.equal(b.length, 1);
    assert.equal(fs.readFileSync(s.backupPath(b[0]), 'utf8'), ENV_TEXT);
    assert.equal(fs.statSync(s.backupPath(b[0])).mode & 0o777, 0o600, 'Backup nur für den Benutzer lesbar');
    assert.deepEqual(s.sudoCalls(), []);
  } finally { s.done(); }
});

test('.env speichern: inzwischen geänderte Datei wird nicht überschrieben', opts, () => {
  const s = setup(0o644);
  try {
    const r = s.run(envFiles.writeCmd(s.file, 'A=1\n', s.mtime() - 100, STAMP));
    assert.equal(r.code, 3);
    assert.match(r.out, /@@changed/);
    assert.equal(fs.readFileSync(s.file, 'utf8'), ENV_TEXT);
    assert.deepEqual(s.backups(), []);
  } finally { s.done(); }
});

test('.env speichern: nicht lesbar und kein sudo -> Datei und Backup-Ordner bleiben unberührt', rights, () => {
  const s = setup(0o000, 'password');
  try {
    const r = s.run(envFiles.writeCmd(s.file, 'A=1\n', s.mtime(), STAMP));
    assert.equal(r.code, 4);
    assert.match(r.err, /@@denied/);
    assert.equal(s.read(), ENV_TEXT);
    assert.deepEqual(s.backups(), []);
  } finally { s.done(); }
});

test('.env speichern: lesbar, aber nicht beschreibbar -> mit sudo -n, Besitzer-Rechte bleiben', rights, () => {
  const s = setup(0o400, 'ok');
  try {
    const r = s.run(envFiles.writeCmd(s.file, 'A=1\n', s.mtime(), STAMP));
    assert.equal(r.code, 0, r.err);
    assert.equal(s.read(), 'A=1\n');
    assert.equal(fs.statSync(s.file).mode & 0o777, 0o400, 'Rechte wie vorher');
    const b = s.backups();
    assert.equal(b.length, 1);
    assert.equal(fs.readFileSync(s.backupPath(b[0]), 'utf8'), ENV_TEXT);
    assert.equal(fs.statSync(s.backupPath(b[0])).uid, process.getuid(), 'Backup gehört dem Benutzer, nicht root');
    assert.ok(s.sudoCalls().some(c => /^-n tee /.test(c)), 'sudo -n tee …');
  } finally { s.done(); }
});

test('.env zurückholen: aktueller Stand wird vorher gesichert, Backup eingespielt', opts, () => {
  const s = setup(0o644);
  try {
    assert.equal(s.run(envFiles.writeCmd(s.file, 'NEU=1\n', s.mtime(), STAMP)).code, 0);
    const [old] = s.backups();
    const r = s.run(envFiles.restoreCmd(s.file, old, '20260101-000001'));
    assert.equal(r.code, 0, r.err);
    assert.equal(fs.readFileSync(s.file, 'utf8'), ENV_TEXT);
    assert.equal(s.backups().length, 2, 'der Stand vor dem Zurückholen ist selbst gesichert');
  } finally { s.done(); }
});

test('.env zurückholen: fremde Namen und Pfade werden abgelehnt', opts, () => {
  const f = '/srv/app/.env';
  assert.throws(() => envFiles.restoreCmd(f, 'srv_other_.env.20260101-000000'));
  assert.throws(() => envFiles.restoreCmd(f, '../etc/passwd'));
  assert.throws(() => envFiles.restoreCmd('relativ/.env', 'x'));
  assert.throws(() => envFiles.readCmd('relativ/.env'));
});

test('.env: Pfad mit Anführungszeichen und Leerzeichen wird sicher übergeben', opts, () => {
  const s = setup(0o644);
  try {
    const odd = path.join(s.dir, `mein "o'dd" ordner`);
    fs.mkdirSync(odd);
    fs.writeFileSync(path.join(odd, '.env'), 'X=1\n');
    const r = s.run(envFiles.readCmd(path.join(odd, '.env')));
    assert.equal(r.code, 0, r.err);
    assert.equal(parseRead(r.out).text, 'X=1\n');
  } finally { s.done(); }
});
