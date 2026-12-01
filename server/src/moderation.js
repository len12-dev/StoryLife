import { readFileSync, existsSync, openAsBlob } from 'node:fs';

/**
 * Moderation of shared (non-private) stories.
 *
 * Private stories are end-to-end encrypted: the server cannot see them, so they can't be scanned.
 * They are only ever visible to their author.
 *
 * Shared stories go through, in order:
 *   1. a local hash blocklist (MODERATION_HASHLIST: one SHA-256 per line), e.g. hashes of content you already removed;
 *   2. an optional external scanner (MODERATION_WEBHOOK_URL), e.g. a small service wrapping Microsoft PhotoDNA,
 *      Thorn Safer or a classifier. It receives the raw file (POST, Content-Type = media type) and must answer
 *      JSON {"verdict": "ok" | "review" | "block"}.
 * Without a webhook, MODERATION_DEFAULT decides ("ok" = visible right away, "review" = waits for an admin).
 * Users can report stories; MODERATION_REPORT_THRESHOLD reports hide a story until an admin reviews it.
 */
export function createModerator(cfg, log) {
  const listFile = cfg.hashlist;
  let hashes = new Set();
  const loadList = () => {
    if (listFile && existsSync(listFile)) {
      hashes = new Set(readFileSync(listFile, 'utf8').split(/\s+/).map((h) => h.trim().toLowerCase()).filter(Boolean));
    }
  };
  loadList();

  async function scan(path, type, sha256) {
    if (hashes.has(sha256)) return 'blocked';
    if (!cfg.webhook) return cfg.default === 'review' ? 'review' : 'ok';
    try {
      const res = await fetch(cfg.webhook, {
        method: 'POST',
        headers: { 'content-type': type, 'x-storylife-sha256': sha256, ...(cfg.webhookToken ? { authorization: `Bearer ${cfg.webhookToken}` } : {}) },
        body: await openAsBlob(path),
        signal: AbortSignal.timeout(120_000)
      });
      const { verdict } = await res.json();
      return verdict === 'block' ? 'blocked' : verdict === 'ok' ? 'ok' : 'review';
    } catch (e) {
      log.error({ err: e }, 'moderation webhook failed, story kept for manual review');
      return 'review';
    }
  }

  /** When an admin blocks a story, teach the scanner (PDQ sidecar: POST /add) so re-uploads are caught. */
  async function learn(path, type, label) {
    if (!cfg.webhook || !/\/scan$/.test(cfg.webhook)) return;
    try {
      await fetch(cfg.webhook.replace(/\/scan$/, '/add'), {
        method: 'POST',
        headers: { 'content-type': type, 'x-label': label, ...(cfg.webhookToken ? { authorization: `Bearer ${cfg.webhookToken}` } : {}) },
        body: await openAsBlob(path), signal: AbortSignal.timeout(120_000)
      });
    } catch (e) { log.error({ err: e }, 'could not add blocked story to the PDQ list'); }
  }

  return { scan, learn, reload: loadList, isKnownBad: (h) => hashes.has(h) };
}
