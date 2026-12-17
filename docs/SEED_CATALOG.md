# Soundwave Demo Catalog Seed

Populates Soundwave with a curated, **verified, legally usable** initial music
catalog: six classical composers, nine albums/singles, 25 fully-playable
public-domain tracks plus 2 metadata-only drafts, nine genres, three public
editorial playlists and a clearly-labelled demo listener account.

The catalog data lives in [`prisma/seed-data/catalog.json`](../prisma/seed-data/catalog.json).
Every third-party asset (audio recordings, portraits) is documented with its
source, license and SHA-256 checksum in
[`prisma/seed-data/ASSET_PROVENANCE.md`](../prisma/seed-data/ASSET_PROVENANCE.md).

## How it works

| Script | What it does | Writes audio fields? |
|---|---|---|
| `npm run prisma:seed` | Upserts genres, catalog accounts + artist profiles, albums (published), tracks (DRAFT), playlists, demo listener activity. Installs committed SVG artwork into local storage. | No |
| `npm run prisma:seed:audio` | For each track with a verified asset: downloads + checksum-verifies the file, logs in as the catalog artist, then drives the **real** upload pipeline: `presign → local-put → confirm → BullMQ → ffprobe → READY/PUBLISHED`, and smoke-tests playback. | Never directly — the pipeline owns `audioUrl`, `durationSec`, `status` |

## Requirements

- PostgreSQL + Redis running (the BullMQ worker and cache need Redis).
- `STORAGE_PROVIDER=local` (default) — assets are stored under
  `LOCAL_STORAGE_DIR` (default `./uploads`) and served from
  `LOCAL_STORAGE_URL` (default `http://localhost:3001/uploads`).
- `ffprobe` on PATH (the track-processing worker shells out to it).
- The API running for `prisma:seed:audio` (it uses the HTTP endpoints).

## Usage (local development)

```bash
# 1. configure (see .env.example)
cp .env.example .env
# edit DATABASE_URL, REDIS_HOST/PORT, JWT secrets, and (optionally)
# SEED_CATALOG_PASSWORD / SEED_LISTENER_PASSWORD

# 2. schema + seed the catalog metadata
npx prisma migrate deploy
npm run prisma:seed

# 3. start the API (BullMQ worker lives in the API process)
npm run start:dev

# 4. in a second terminal: ingest audio through the real pipeline
npm run prisma:seed:audio
```

## Idempotency & safety

- **Re-run safe**: genres use stable slugs; accounts use reserved emails under
  `catalog.soundwave.example`; albums/tracks/playlists are matched by natural
  keys (artist + title [+ album]) so a second run updates instead of duplicating.
- **Non-destructive**: the seed never deletes user data, never resets tables,
  and never modifies accounts outside its reserved email namespace.
- **Lifecycle ownership**: the seed never writes `audioUrl`, `durationSec`,
  `playCount` or track `status` for existing rows; those fields belong to the
  upload/processing pipeline (or to real usage).
- **No fabricated popularity**: `playCount` and `monthlyListeners` stay at
  their genuine defaults of 0.
- **Production guard preserved**: in production the seed refuses to run unless
  `ALLOW_DEMO_SEED=true` is set deliberately; the target database identity is
  logged before any write.

## Demo accounts (development only)

| Account | Purpose | Credential env var |
|---|---|---|
| `beethoven@catalog.soundwave.example` … `grieg@catalog.soundwave.example` | Catalog artist ownership accounts (required by the schema; they own the tracks so the upload pipeline can be driven with real permissions) | `SEED_CATALOG_PASSWORD` |
| `editorial@catalog.soundwave.example` | Owns the public editorial playlists | `SEED_LISTENER_PASSWORD` |
| `listener@catalog.soundwave.example` | Demo listener whose favorites/follows/listening history drive personalized recommendations | `SEED_LISTENER_PASSWORD` |

Passwords are read from env vars with development-only defaults
(`Catalog@12345`, `Listener@12345`); outside development they are required and
defaults are refused. Existing platform bootstrap accounts
(`admin@musicstream.dev`, `artist@musicstream.dev`) are unchanged.

## Known limitations

- Audio is served as the original Ogg Vorbis / FLAC recordings for fidelity.
  Chromium/Firefox/Edge play both; Safari supports FLAC but **not** Ogg Vorbis.
  (No transcoding was added — the upload pipeline intentionally does not
  transcode, and we did not want to silently modify the licensed assets.)
- Artwork upload is implemented for the local storage provider (files are
  written into `LOCAL_STORAGE_DIR` using the same key layout the storage
  provider uses). For S3 deployments the artwork files would need a one-time
  upload through the configured storage provider.
- Two tracks (Beethoven — Symphony No. 9 “Ode to Joy”; Mozart — Requiem
  “Lacrimosa”) are seeded as **metadata-only drafts** because no verifiable
  public-domain recording was available from the audited sources at seed time.
  They will never appear publicly until real audio is ingested.
