/**
 * Soundwave catalog audio ingestion - drives the REAL upload/processing pipeline.
 *
 * This script never writes audio URLs, statuses or durations directly into the
 * database. For every seeded track that has a verified public-domain audio
 * asset it performs the same lifecycle the product uses end to end:
 *
 *   1. POST /auth/login                (catalog artist account)
 *   2. POST /uploads/presign           (metadata, TRACK_AUDIO + trackId)
 *   3. PUT  /uploads/local-put/:id     (real binary bytes; public single-use endpoint)
 *   4. POST /uploads/confirm           (server verifies object exists, queues BullMQ job)
 *   5. BullMQ worker runs ffprobe      -> real durationSec + stable audioUrl
 *                                       -> upload READY, track PUBLISHED
 *   6. GET  /uploads/:id + /tracks/:id (verification)
 *   7. GET  /uploads/tracks/:id/audio  (302 -> bytes, playback smoke check)
 *
 * IDEMPOTENT: tracks already PUBLISHED are skipped (unless --force), cached
 * downloads are checksum-verified and reused, so the script is safe to re-run.
 *
 * REQUIREMENTS: the API must be running (npm run start:dev or start:prod)
 * with STORAGE_PROVIDER=local and Redis reachable for the BullMQ worker.
 *
 * Credentials: SEED_CATALOG_PASSWORD (same env var prisma/seed.ts uses).
 * Tokens are kept in memory only and never printed.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const API_URL = (
  process.env.SEED_API_URL ??
  process.env.APP_URL ??
  'http://localhost:3001'
).replace(/\/+$/, '') + '/api/v1';

const DOWNLOAD_TIMEOUT_MS = Number(process.env.SEED_DOWNLOAD_TIMEOUT_MS ?? 90000);
const DOWNLOAD_ATTEMPTS = Number(process.env.SEED_DOWNLOAD_ATTEMPTS ?? 4);
const DOWNLOAD_RETRY_DELAY_MS = Number(process.env.SEED_DOWNLOAD_RETRY_DELAY_MS ?? 5000);

const CATALOG_PATH = path.join(__dirname, 'seed-data', 'catalog.json');
const CACHE_DIR = path.join(os.tmpdir(), 'soundwave-seed-assets');
const POLL_INTERVAL_MS = 2000;
const PROCESS_TIMEOUT_MS = 120000;
const DOWNLOAD_UA =
  'SoundwaveSeedBot/1.0 (https://github.com/saeed-esmaeilzadeh-anari/music-streaming-api_nest)';

type CatalogTrackAudio = {
  commonsPage: string;
  sourceUrl: string;
  sha256: string;
  bytes: number;
  mime: string;
  ext: string;
  license: string;
  expectedDurationSec: number;
};

type CatalogTrack = {
  key: string;
  albumKey: string | null;
  artistKey: string;
  title: string;
  audio: CatalogTrackAudio | null;
};

type CatalogArtist = { key: string; email: string; stageName: string };

type Catalog = {
  reservedEmailDomain: string;
  artists: CatalogArtist[];
  tracks: CatalogTrack[];
};

/** Every successful API response is wrapped by TransformInterceptor: { success, data, ... }. */
interface Envelope<T> {
  success: boolean;
  statusCode: number;
  data: T;
}

const log = (...args: unknown[]) => console.log('[seed-audio]', ...args);
const warn = (...args: unknown[]) => console.warn('[seed-audio:warn]', ...args);

function unwrap<T>(payload: unknown): T | null {
  if (payload !== null && typeof payload === 'object' && 'data' in (payload as Envelope<T>)) {
    return (payload as Envelope<T>).data;
  }
  return (payload as T) ?? null;
}

interface ApiResult<T> {
  status: number;
  data: T | null;
}

async function api<T>(
  method: 'GET' | 'POST' | 'PUT',
  urlPath: string,
  body?: unknown,
  token?: string,
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${API_URL}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await res.text();
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: res.status, data: unwrap<T>(json) };
}

async function login(email: string, password: string): Promise<string> {
  const { status, data } = await api<{ accessToken: string }>('POST', '/auth/login', {
    email,
    password,
  });
  const token = data?.accessToken;
  if (status !== 200 || !token) throw new Error(`Login failed for ${email} (HTTP ${status})`);
  return token;
}

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (c) => h.update(c))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });
}

/**
 * fetch with a hard timeout (AbortSignal) and bounded retries.
 * Wikimedia's CDN occasionally stalls connections mid-transfer after large
 * burst downloads; without a timeout the whole ingestion hangs forever on a
 * dead socket. Every attempt restarts the transfer from scratch (files are
 * buffered in memory and checksum-verified afterwards).
 */
async function fetchResilient(
  url: string,
  init?: RequestInit,
  label = url,
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      return res;
    } catch (err) {
      lastErr = err;
      const reason =
        err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : (err as Error).message;
      if (attempt < DOWNLOAD_ATTEMPTS) {
        warn(`${label}: attempt ${attempt}/${DOWNLOAD_ATTEMPTS} failed (${reason}); retrying`);
        await new Promise((r) => setTimeout(r, DOWNLOAD_RETRY_DELAY_MS * attempt));
      }
    }
  }
  throw new Error(`${label}: all ${DOWNLOAD_ATTEMPTS} attempts failed (${String(lastErr)})`);
}

async function downloadPinned(track: CatalogTrack): Promise<string> {
  const audio = track.audio!;
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const dest = path.join(CACHE_DIR, `${audio.sha256.slice(0, 16)}.${audio.ext}`);

  if (fs.existsSync(dest)) {
    const actual = await sha256File(dest);
    if (actual === audio.sha256) return dest;
    warn(`Cached file for ${track.key} has wrong checksum, re-downloading`);
    fs.unlinkSync(dest);
  }

  log(`downloading ${audio.commonsPage}`);
  const res = await fetchResilient(audio.sourceUrl, { headers: { 'User-Agent': DOWNLOAD_UA } });
  if (!res.ok) {
    throw new Error(`Asset download failed (${res.status}) for ${track.key}: ${audio.sourceUrl}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const actual = crypto.createHash('sha256').update(buf).digest('hex');
  if (actual !== audio.sha256) {
    throw new Error(
      `Checksum mismatch for ${track.key}: expected ${audio.sha256}, got ${actual}. Source: ${audio.commonsPage}`,
    );
  }
  fs.writeFileSync(dest, buf);
  return dest;
}

interface TrackSnapshot {
  id: string;
  title: string;
  status: string;
  audioUrl: string | null;
  durationSec: number | null;
}

async function fetchTrackSnapshot(token: string, trackId: string): Promise<TrackSnapshot | null> {
  const res = await api<TrackSnapshot>('GET', `/tracks/${trackId}`, undefined, token);
  return res.data;
}

interface UploadSnapshot {
  id: string;
  status: string;
  failureReason: string | null;
}

async function waitForProcessing(
  token: string,
  uploadId: string,
): Promise<UploadSnapshot> {
  const deadline = Date.now() + PROCESS_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const res = await api<UploadSnapshot>('GET', `/uploads/${uploadId}`, undefined, token);
    const upload = res.data;
    if (!upload) throw new Error(`Could not read upload ${uploadId}`);
    if (upload.status === 'FAILED') {
      throw new Error(`Upload ${uploadId} FAILED: ${upload.failureReason ?? 'unknown reason'}`);
    }
    if (upload.status === 'READY') return upload;
  }
  throw new Error(`Timed out waiting for upload ${uploadId} to become READY`);
}

/** Follow the stable public URL and confirm real audio bytes come back. */
async function verifyPlayback(trackId: string): Promise<void> {
  const res = await fetchResilient(`${API_URL}/uploads/tracks/${trackId}/audio`, { redirect: 'follow' });
  const buf = Buffer.from(await res.arrayBuffer());
  if (res.status !== 200 || buf.byteLength < 1000) {
    throw new Error(`playback verification failed (HTTP ${res.status}, ${buf.byteLength} bytes)`);
  }
  log(`playback OK: ${buf.byteLength} bytes, content-type ${res.headers.get('content-type') ?? 'unknown'}`);
}

interface TrackListItem {
  id: string;
  title: string;
  status: string;
  audioUrl: string | null;
  artist: { id: string; stageName: string };
}

async function main(): Promise<void> {
  const force = process.argv.includes('--force');
  const catalog: Catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  const password = process.env.SEED_CATALOG_PASSWORD ?? 'Catalog@12345';
  const artistByKey = new Map(catalog.artists.map((a) => [a.key, a]));
  const tokens = new Map<string, string>();

  // Liveness: the API must be reachable - this script drives the HTTP pipeline.
  const health = await fetch(`${API_URL}/health`).catch(() => null);
  if (!health || !health.ok) {
    throw new Error(
      `API is not reachable at ${API_URL}. Start the backend first (npm run start:dev) — ` +
        'this script drives the real HTTP pipeline and never writes audio fields directly.',
    );
  }

  const targets = catalog.tracks.filter((t) => t.audio);
  log(`tracks with verified audio assets: ${targets.length}`);

  let ok = 0;
  let skipped = 0;
  const failed: string[] = [];

  for (const track of targets) {
    try {
      const artist = artistByKey.get(track.artistKey);
      if (!artist) throw new Error(`Unknown artist key ${track.artistKey}`);
      if (!tokens.has(artist.key)) {
        tokens.set(artist.key, await login(artist.email, password));
      }
      const token = tokens.get(artist.key)!;

      // Locate the seeded track by exact title + artist. The public browse API
      // defaults to PUBLISHED-only, so look in both published and draft pools
      // (the seed creates tracks as DRAFT; the pipeline owns the promotion).
      let match: TrackListItem | null = null;
      for (const statusFilter of ['PUBLISHED', 'DRAFT'] as const) {
        const found = await api<{ items: TrackListItem[] }>(
          'GET',
          `/tracks?limit=50&status=${statusFilter}&search=${encodeURIComponent(track.title)}`,
          undefined,
          token,
        );
        const items = found.data?.items ?? [];
        match =
          items.find(
            (i) => i.title === track.title && i.artist?.stageName === artist.stageName,
          ) ?? null;
        if (match) break;
      }
      if (!match) throw new Error(`Track not found via API: "${track.title}". Run prisma/seed.ts first.`);
      const trackId = match.id;

      if (match.status === 'PUBLISHED' && match.audioUrl && !force) {
        try {
          await verifyPlayback(trackId);
          skipped++;
          log(`OK ${track.key}: already PUBLISHED; playback re-verified`);
          continue;
        } catch (err) {
          warn(`${track.key} is PUBLISHED but playback check failed (${(err as Error).message}); re-ingesting`);
        }
      }

      // 1. presign (metadata record). Commons reports Ogg as "application/ogg";
      //    the API (correctly) requires an audio/* MIME for TRACK_AUDIO, so we
      //    normalize it to audio/ogg — same codec, standards-conformant type.
      const uploadMime = track.audio!.mime === 'application/ogg' ? 'audio/ogg' : track.audio!.mime;
      const presign = await api<{ uploadId: string; uploadUrl: string }>(
        'POST',
        '/uploads/presign',
        {
          assetType: 'TRACK_AUDIO',
          originalName: `soundwave-seed-${track.key}.${track.audio!.ext}`,
          mimeType: uploadMime,
          trackId,
        },
        token,
      );
      if (presign.status !== 201 && presign.status !== 200) {
        throw new Error(`presign failed (HTTP ${presign.status})`);
      }
      const { uploadId, uploadUrl } = presign.data!;
      if (!uploadId || !uploadUrl) throw new Error('presign returned no uploadId/uploadUrl');

      // 2. upload the real binary bytes (single-use public local-put endpoint)
      const file = await downloadPinned(track);
      const bytes = fs.readFileSync(file);
      const put = await fetch(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': track.audio!.mime },
        body: new Uint8Array(bytes),
      });
      if (put.status !== 204 && put.status !== 200) {
        throw new Error(`local-put failed (HTTP ${put.status}) for upload ${uploadId}`);
      }

      // 3. confirm -> BullMQ extract-metadata job -> ffprobe -> READY + PUBLISHED
      const confirm = await api<UploadSnapshot>(
        'POST',
        '/uploads/confirm',
        { uploadId, sizeBytes: bytes.byteLength },
        token,
      );
      if (confirm.status !== 200 && confirm.status !== 201) {
        throw new Error(`confirm failed (HTTP ${confirm.status}) for upload ${uploadId}`);
      }

      // 4. poll the upload until the worker finishes
      const upload = await waitForProcessing(token, uploadId);
      if (upload.status !== 'READY') throw new Error(`upload ${uploadId} ended in ${upload.status}`);

      // 5. the worker must have published the track with a real duration
      const snapshot = await fetchTrackSnapshot(token, trackId);
      if (!snapshot || snapshot.status !== 'PUBLISHED') {
        throw new Error(`track ${trackId} did not reach PUBLISHED after processing`);
      }

      // 6. playback smoke test through the stable public URL
      await verifyPlayback(trackId);

      const expected = track.audio!.expectedDurationSec;
      const drift = snapshot.durationSec != null ? Math.abs(snapshot.durationSec - expected) : null;
      log(
        `PUBLISHED ${track.key}: duration=${snapshot.durationSec}s (expected~${expected}s, drift=${drift})`,
      );
      ok++;
    } catch (err) {
      failed.push(track.key);
      warn(`${track.key} FAILED:`, err instanceof Error ? err.message : err);
    }
  }

  log(
    `DONE: ok=${ok}, skipped=${skipped}, failed=${failed.length}${failed.length ? ` [${failed.join(', ')}]` : ''}`,
  );
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
