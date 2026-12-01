import archiver from 'archiver';
import { createWriteStream, statSync } from 'node:fs';
import { join } from 'node:path';

const ext = (type) => (type.split('/')[1] || 'bin').split(';')[0].replace('jpeg', 'jpg').replace('quicktime', 'mov');

/**
 * Bundles every story not yet archived into one zip the user can download,
 * so nobody feels forced to subscribe to keep their memories.
 * Photos/videos are already compressed (JPEG/HEIC/MP4), so they are stored as-is
 * (recompressing them would cost CPU for ~0% gain); the JSON index is deflated.
 */
export function buildArchive(db, dataDir, userId, log) {
  const stories = db.prepare('SELECT * FROM stories WHERE user_id = ? AND archive_id IS NULL ORDER BY created_at').all(userId);
  if (!stories.length) return null;
  const file = `${userId}-${Date.now()}.zip`;
  const { lastInsertRowid: archiveId } = db.prepare(
    'INSERT INTO archives (user_id, file, story_count, created_at) VALUES (?, ?, ?, ?)'
  ).run(userId, file, stories.length, Date.now());
  const mark = db.prepare('UPDATE stories SET archive_id = ? WHERE id = ?');
  db.transaction(() => stories.forEach((s) => mark.run(archiveId, s.id)))();
  db.prepare('UPDATE users SET uploaded_since_archive = 0 WHERE id = ?').run(userId);

  const out = join(dataDir, 'archives', file);
  const output = createWriteStream(out);
  const zip = archiver('zip', { zlib: { level: 9 } });
  const fail = (e) => { log.error(e); db.prepare("UPDATE archives SET status = 'failed' WHERE id = ?").run(archiveId); };
  zip.on('error', fail);
  output.on('close', () => {
    db.prepare("UPDATE archives SET status = 'ready', size = ? WHERE id = ?").run(statSync(out).size, archiveId);
  });
  zip.pipe(output);
  for (const s of stories) {
    const name = `${new Date(s.created_at).toISOString().slice(0, 10)}/${s.visibility}/${s.id}.${ext(s.type)}`;
    zip.file(join(dataDir, 'media', s.id), { name, store: true });
  }
  zip.append(JSON.stringify(stories.map(({ user_id, archive_id, ...s }) => s), null, 2), { name: 'stories.json' });
  zip.finalize().catch(fail);
  return Number(archiveId);
}
