// ZIP über FTP entpacken. Ein FTP-Server kann keine Befehle ausführen (anders als SSH, lib/sftp-extra.js),
// darum: ZIP in einen temporären Ordner herunterladen, hier entpacken (lib/zip-read.js) und den Inhalt
// in einen neuen Ordner neben der ZIP hochladen. Es wird nie etwas überschrieben.
// Liegt in der ZIP alles in einem einzigen Ordner, kommt genau dieser Ordner neben die ZIP (wie im Finder).
// Herunter- und Hochladen laufen über die Übertragungsliste (lib/transfers.js): Fortschritt, Abbrechen.
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');
const { t } = require('./i18n');
const { listEntries, plan, extract, singleRoot, stripRoot } = require('./zip-read');

const posix = path.posix;
const p = fn => new Promise((res, rej) => fn((e, r) => e ? rej(e) : res(r)));

function register({ ipcMain, getSftp, sftpError, transfers }) {
  async function exists(sftp, file) {
    try { await p(cb => sftp.lstat(file, cb)); return true; } catch { return false; }
  }

  // Fehler: eigene Texte (ZIP, Abbrechen) bleiben, FTP-Fehler werden verständlich gemacht
  const clean = (err, name) => (err?.zip || transfers.isCancel(err) ? err : sftpError(err, name));

  ipcMain.handle('archive:unpack-ftp', async (_e, tabId, file) => {
    const sftp = await getSftp(tabId);
    const dir = posix.dirname(file);
    const base = posix.basename(file);
    if (!/\.zip$/i.test(base)) throw new Error(t('ftpUnzip.onlyZip'));
    let size;
    try { size = (await p(cb => sftp.stat(file, cb))).size; } catch (err) { throw sftpError(err, base); }

    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 's3cure-unzip-'));
    try {
      // 1. Herunterladen
      const localZip = path.join(tmp, 'archive.zip');
      const down = transfers.start(tabId, 'download', base, {});
      down.setTotal(size);
      try { await down.copy('get', sftp, file, localZip, base, { size }); } catch (err) { down.finish(err); throw clean(err, base); }
      try { await down.finish(); } catch (err) { throw clean(err, base); }

      // 2. Inhalt ansehen, Zielordner wählen (nie einen vorhandenen)
      let pl;
      try { pl = plan(await listEntries(localZip)); } catch (err) { throw clean(err, base); }
      if (!pl.files.length) throw new Error(t('ftpUnzip.empty'));
      const top = singleRoot(pl);
      if (top) pl = stripRoot(pl, top);
      const stem = top || base.slice(0, -4) || t('sftpExtra.archiveDefault');
      let target = posix.join(dir, stem);
      for (let i = 2; await exists(sftp, target); i++) target = posix.join(dir, `${stem} (${i})`);

      // 3. Entpacken und 4. Hochladen – ein Auftrag „Hochladen“, der beim Entpacken „vorbereitet“
      const up = transfers.start(tabId, 'upload', posix.basename(target), { remoteDir: dir });
      try {
        up.setTotal(pl.total);
        const out = path.join(tmp, 'content');
        await fsp.mkdir(out);
        await extract(localZip, out, { plan: pl, check: up.check });
        await fsp.rm(localZip, { force: true }); // Platz sparen
        up.check();
        await p(cb => sftp.mkdir(target, cb));
        for (const d of pl.dirs) {
          up.check();
          try { await p(cb => sftp.mkdir(posix.join(target, d), cb)); } catch { /* gibt es schon */ }
        }
        for (const f of pl.files) {
          await up.copy('put', sftp, path.join(out, ...f.rel.split('/')), posix.join(target, f.rel), posix.basename(f.rel), { size: f.size });
        }
      } catch (err) { up.finish(err); throw clean(err, base); }
      try { await up.finish(); } catch (err) { throw clean(err, base); }
      return { folder: target, files: pl.files.length, skipped: pl.skipped };
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  });
}

module.exports = { register };
