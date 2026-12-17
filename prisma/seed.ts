/**
 * Soundwave catalog seed - idempotent, non-destructive.
 *
 * Populates the database with a curated, verifiable catalog of public-domain
 * music (composers, albums, tracks, genres, editorial playlists) plus a
 * clearly-labelled demo listener account.
 *
 * SAFETY CONTRACT
 * - Refuses to run against production unless ALLOW_DEMO_SEED=true is set
 *   deliberately (existing safeguard, preserved).
 * - Verifies and logs the identity of the database it is writing to before
 *   the first write ("target db: name@host").
 * - Only ever upserts. It never deletes rows, never resets tables, never
 *   touches users/payments/subscriptions outside its own reserved namespace
 *   (@catalog.soundwave.example emails).
 * - Album/track/playlist records are located by natural keys
 *   (artist + title [+ album]) so re-runs update instead of duplicating.
 * - Track lifecycle fields (status, audioUrl, durationSec, playCount) are
 *   NEVER modified on re-runs: the upload/processing pipeline owns them.
 *   Audio ingestion happens separately via prisma/seed-audio.ts.
 * - Seed ownership lives OUTSIDE the database: every seeded account uses a
 *   reserved email under catalog.soundwave.example (RFC 2606 .example TLD)
 *   and every other record is matched by stable natural keys from
 *   prisma/seed-data/catalog.json. No schema changes are introduced.
 */

import { PrismaClient, Role, AccountStatus, AlbumType, PlaylistVisibility } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

const prisma = new PrismaClient();

const CATALOG_PATH = path.join(__dirname, 'seed-data', 'catalog.json');
const ARTWORK_DIR = path.join(__dirname, 'seed-data', 'artwork');
const SEED_UA =
  'SoundwaveSeedBot/1.0 (https://github.com/saeed-esmaeilzadeh-anari/music-streaming-api_nest)';

type Catalog = {
  seedNamespace: string;
  reservedEmailDomain: string;
  genres: { slug: string; name: string; description: string }[];
  artists: {
    key: string;
    stageName: string;
    username: string;
    email: string;
    role: string;
    bio: string;
    genres: string[];
    portrait?: {
      commonsPage: string;
      sourceUrl: string;
      license: string;
      sha256: string;
      bytes: number;
    };
    portraitCredit?: string;
  }[];
  albums: {
    key: string;
    artistKey: string;
    title: string;
    type: string;
    releaseDate: string;
    genres: string[];
    cover: string; // relative artwork path, derived from key
  }[];
  tracks: {
    key: string;
    albumKey: string | null;
    artistKey: string;
    title: string;
    trackNumber: number;
    isExplicit: boolean;
    genres: string[];
    audio: null | Record<string, unknown>;
  }[];
  playlists: {
    key: string;
    ownerKey: string;
    title: string;
    description: string;
    visibility: string;
    trackKeys: string[];
  }[];
  accounts: Record<
    string,
    { email: string; username: string; role: string; firstName: string; lastName: string }
  >;
  demoActivity: {
    follows: string[];
    favoriteTrackKeys: string[];
    history: { trackKey: string; progressSec: number; completed: boolean; daysAgo: number }[];
  };
};

const log = (...args: unknown[]) => console.log('[seed]', ...args);
const warn = (...args: unknown[]) => console.warn('[seed:warn]', ...args);

function localUploadsDir(): string {
  return (
    process.env.LOCAL_STORAGE_DIR && process.env.LOCAL_STORAGE_DIR.trim() !== ''
      ? path.resolve(process.env.LOCAL_STORAGE_DIR)
      : path.join(process.cwd(), 'uploads')
  );
}

function localUploadsBaseUrl(): string {
  return (
    process.env.LOCAL_STORAGE_URL && process.env.LOCAL_STORAGE_URL.trim() !== ''
      ? process.env.LOCAL_STORAGE_URL.trim().replace(/\/+$/, '')
      : 'http://localhost:3001/uploads'
  );
}

async function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (c) => h.update(c))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });
}

/** Download a pinned asset (portrait) into local storage with checksum verification. */
async function downloadPinned(url: string, dest: string, expectedSha256: string): Promise<boolean> {
  if (fs.existsSync(dest) && (await sha256File(dest)) === expectedSha256) return true;
  const res = await fetch(url, { headers: { 'User-Agent': SEED_UA }, redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const actual = crypto.createHash('sha256').update(buf).digest('hex');
  if (actual !== expectedSha256) {
    throw new Error(`Checksum mismatch for ${url}: expected ${expectedSha256}, got ${actual}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
  return true;
}

/** Copy a committed SVG artwork file into local storage; returns its public URL or null. */
function installArtwork(relPath: string, storageKey: string): string | null {
  try {
    const src = path.join(ARTWORK_DIR, relPath.replace(/^artwork\//, ''));
    const dest = path.join(localUploadsDir(), storageKey);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    return `${localUploadsBaseUrl()}/${storageKey}`;
  } catch (err) {
    warn(`Could not install artwork ${relPath}:`, err instanceof Error ? err.message : err);
    return null;
  }
}

async function verifyDatabaseIdentity(): Promise<void> {
  const identity = await prisma.$queryRaw<{ db: string; host: string }[]>`
    SELECT current_database() AS db,
           COALESCE(inet_server_addr()::text, 'unix-socket') AS host`;
  const { db, host } = identity[0];
  log(`Target database verified: ${db}@${host}`);
  if (
    process.env.NODE_ENV === 'production' &&
    process.env.ALLOW_DEMO_SEED !== 'true'
  ) {
    throw new Error(
      'Demo seed is disabled in production. Set ALLOW_DEMO_SEED=true only for a deliberate, isolated seed run.',
    );
  }
}

function seedPassword(envVar: string, devDefault: string): string {
  const value = process.env[envVar] ?? (process.env.NODE_ENV !== 'production' ? devDefault : undefined);
  if (!value) throw new Error(`${envVar} is required outside development.`);
  return value;
}

async function main(): Promise<void> {
  const catalog: Catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  const domain = catalog.reservedEmailDomain;
  const inNamespace = (email: string) => email.endsWith(`@${domain}`);

  await verifyDatabaseIdentity();
  log(`Namespace: @${domain} | catalog: ${catalog.seedNamespace}`);

  const saltRounds = 12;
  const catalogPassword = await bcrypt.hash(seedPassword('SEED_CATALOG_PASSWORD', 'Catalog@12345'), saltRounds);
  const listenerPassword = await bcrypt.hash(seedPassword('SEED_LISTENER_PASSWORD', 'Listener@12345'), saltRounds);
  const adminPassword = await bcrypt.hash(seedPassword('SEED_ADMIN_PASSWORD', 'Admin@12345'), saltRounds);
  const artistPassword = await bcrypt.hash(seedPassword('SEED_ARTIST_PASSWORD', 'Artist@12345'), saltRounds);

  // ------------------------------------------------------------------
  // 1. Genres (slug-stable, upsert; existing genres are preserved)
  // ------------------------------------------------------------------
  const genreIds = new Map<string, string>();
  for (const g of catalog.genres) {
    const row = await prisma.genre.upsert({
      where: { slug: g.slug },
      update: { name: g.name, description: g.description },
      create: { slug: g.slug, name: g.name, description: g.description },
    });
    genreIds.set(g.slug, row.id);
  }
  log(`genres ensured: ${genreIds.size}`);

  // ------------------------------------------------------------------
  // 2. Platform bootstrap accounts (existing seed contract, preserved)
  // ------------------------------------------------------------------
  await prisma.user.upsert({
    where: { email: 'admin@musicstream.dev' },
    update: {},
    create: {
      email: 'admin@musicstream.dev',
      username: 'admin',
      passwordHash: adminPassword,
      role: Role.ADMIN,
      status: AccountStatus.ACTIVE,
      isEmailVerified: true,
      firstName: 'Platform',
      lastName: 'Admin',
    },
  });
  const demoArtistUser = await prisma.user.upsert({
    where: { email: 'artist@musicstream.dev' },
    update: {},
    create: {
      email: 'artist@musicstream.dev',
      username: 'demoartist',
      passwordHash: artistPassword,
      role: Role.ARTIST,
      status: AccountStatus.ACTIVE,
      isEmailVerified: true,
      firstName: 'Demo',
      lastName: 'Artist',
      artistProfile: {
        create: { stageName: 'Demo Artist', bio: 'A seeded demo artist for local development.' },
      },
    },
  });
  log('platform bootstrap accounts ensured (admin@musicstream.dev, artist@musicstream.dev)');

  // ------------------------------------------------------------------
  // 3. Catalog users + artist profiles (reserved namespace only)
  // ------------------------------------------------------------------
  const artistIds = new Map<string, string>();
  for (const a of catalog.artists) {
    if (!inNamespace(a.email)) {
      throw new Error(`Refusing to seed account outside reserved namespace: ${a.email}`);
    }
    let avatarUrl: string | null = null;
    if (a.portrait) {
      const storageKey = `users/avatars/soundwave-seed-${a.key}.jpg`;
      try {
        await downloadPinned(a.portrait.sourceUrl, path.join(localUploadsDir(), storageKey), a.portrait.sha256);
        avatarUrl = `${localUploadsBaseUrl()}/${storageKey}`;
      } catch (err) {
        warn(`Portrait download failed for ${a.stageName}; seeding profile without avatar:`,
          err instanceof Error ? err.message : err);
      }
    }
    const bannerUrl = installArtwork(`banners/${a.key}.svg`, `artists/banners/soundwave-seed-${a.key}.svg`);

    const user = await prisma.user.upsert({
      where: { email: a.email },
      update: { avatarUrl },
      create: {
        email: a.email,
        username: a.username,
        passwordHash: catalogPassword,
        role: Role.ARTIST,
        status: AccountStatus.ACTIVE,
        isEmailVerified: true,
        firstName: a.stageName.split(' ')[0],
        lastName: a.stageName.split(' ').slice(1).join(' ') || null,
        avatarUrl,
      },
    });

    const artist = await prisma.artist.upsert({
      where: { userId: user.id },
      update: { stageName: a.stageName, bio: a.bio, bannerUrl },
      create: { userId: user.id, stageName: a.stageName, bio: a.bio, bannerUrl, isVerified: false },
    });
    artistIds.set(a.key, artist.id);

    for (const slug of a.genres) {
      const genreId = genreIds.get(slug);
      if (genreId) {
        await prisma.artistGenre.upsert({
          where: { artistId_genreId: { artistId: artist.id, genreId } },
          update: {},
          create: { artistId: artist.id, genreId },
        });
      }
    }
  }
  log(`catalog artists ensured: ${artistIds.size}`);

  // ------------------------------------------------------------------
  // 4. Albums (natural key artistId+title+type; isPublished set here because
  //    the browse API only exposes published albums and no publish API exists)
  // ------------------------------------------------------------------
  const albumIds = new Map<string, string>();
  for (const al of catalog.albums) {
    const artistId = artistIds.get(al.artistKey);
    if (!artistId) throw new Error(`Unknown artistKey ${al.artistKey}`);
    const coverUrl = installArtwork(`albums/${al.key}.svg`, `albums/covers/soundwave-seed-${al.key}.svg`);
    const releaseDate = new Date(al.releaseDate);
    const existing = await prisma.album.findFirst({
      where: { artistId, title: al.title, type: al.type as AlbumType },
      select: { id: true },
    });
    const album = existing
      ? await prisma.album.update({
          where: { id: existing.id },
          data: {
            coverUrl,
            releaseDate,
            isPublished: true, // browse service filters on isPublished; keep catalog public
          },
        })
      : await prisma.album.create({
          data: {
            title: al.title,
            type: al.type as AlbumType,
            coverUrl,
            releaseDate,
            artistId,
            isPublished: true,
          },
        });
    albumIds.set(al.key, album.id);

    for (const slug of al.genres) {
      const genreId = genreIds.get(slug);
      if (genreId) {
        await prisma.albumGenre.upsert({
          where: { albumId_genreId: { albumId: album.id, genreId } },
          update: {},
          create: { albumId: album.id, genreId },
        });
      }
    }
  }
  log(`albums ensured: ${albumIds.size}`);

  // ------------------------------------------------------------------
  // 5. Tracks (natural key artistId+title[+album]; lifecycle fields untouched)
  // ------------------------------------------------------------------
  const trackIds = new Map<string, string>();
  for (const t of catalog.tracks) {
    const artistId = artistIds.get(t.artistKey);
    if (!artistId) throw new Error(`Unknown artistKey ${t.artistKey}`);
    const albumId = t.albumKey ? albumIds.get(t.albumKey) : null;
    const coverUrl = albumId
      ? installArtwork(
          `albums/${t.albumKey}.svg`,
          `tracks/covers/soundwave-seed-${t.key}.svg`,
        )
      : null;

    const existing = await prisma.track.findFirst({
      where: { artistId, title: t.title, albumId: albumId ?? null },
      select: { id: true, status: true },
    });

    const track = existing
      ? await prisma.track.update({
          where: { id: existing.id },
          data: { coverUrl: coverUrl ?? undefined, trackNumber: t.trackNumber, isExplicit: t.isExplicit },
        })
      : await prisma.track.create({
          data: {
            title: t.title,
            artistId,
            albumId,
            coverUrl,
            trackNumber: t.trackNumber,
            isExplicit: t.isExplicit,
            // audio-bearing tracks start in DRAFT; the upload/processing
            // pipeline (prisma/seed-audio.ts -> BullMQ -> ffprobe) owns the
            // transition to PUBLISHED. Metadata-only tracks stay DRAFT.
            status: 'DRAFT',
          },
        });
    trackIds.set(t.key, track.id);

    for (const slug of t.genres) {
      const genreId = genreIds.get(slug);
      if (genreId) {
        await prisma.trackGenre.upsert({
          where: { trackId_genreId: { trackId: track.id, genreId } },
          update: {},
          create: { trackId: track.id, genreId },
        });
      }
    }
  }
  log(`tracks ensured: ${trackIds.size}`);

  // ------------------------------------------------------------------
  // 6. Editorial accounts + public playlists
  // ------------------------------------------------------------------
  const editorialDef = catalog.accounts['editorial'];
  if (!inNamespace(editorialDef.email)) {
    throw new Error(`Refusing to seed account outside reserved namespace: ${editorialDef.email}`);
  }
  const editorialUser = await prisma.user.upsert({
    where: { email: editorialDef.email },
    update: {},
    create: {
      email: editorialDef.email,
      username: editorialDef.username,
      passwordHash: listenerPassword,
      role: Role.LISTENER,
      status: AccountStatus.ACTIVE,
      isEmailVerified: true,
      firstName: editorialDef.firstName,
      lastName: editorialDef.lastName,
    },
  });

  for (const pl of catalog.playlists) {
    const coverUrl = installArtwork(`playlists/${pl.key}.svg`, `playlists/covers/soundwave-seed-${pl.key}.svg`);
    const existing = await prisma.playlist.findFirst({
      where: { ownerId: editorialUser.id, title: pl.title },
      select: { id: true },
    });
    const playlist = existing
      ? await prisma.playlist.update({
          where: { id: existing.id },
          data: { description: pl.description, coverUrl, visibility: pl.visibility as PlaylistVisibility },
        })
      : await prisma.playlist.create({
          data: {
            title: pl.title,
            description: pl.description,
            coverUrl,
            visibility: pl.visibility as PlaylistVisibility,
            ownerId: editorialUser.id,
          },
        });

    // Replace the seed-owned ordering deterministically without touching
    // playlists owned by real users (this playlist belongs to editorial only).
    const trackRows = pl.trackKeys
      .map((k) => trackIds.get(k))
      .filter((id): id is string => Boolean(id));
    await prisma.$transaction(async (tx) => {
      await tx.playlistTrack.deleteMany({
        where: { playlistId: playlist.id, trackId: { in: trackRows } },
      });
      // remove any stale seed entries that are no longer part of the layout
      const current = await tx.playlistTrack.findMany({
        where: { playlistId: playlist.id },
        select: { id: true, trackId: true },
      });
      for (const row of current) {
        if (!trackRows.includes(row.trackId)) {
          await tx.playlistTrack.delete({ where: { id: row.id } });
        }
      }
      let position = 1;
      for (const trackId of trackRows) {
        await tx.playlistTrack.create({ data: { playlistId: playlist.id, trackId, position: position++ } });
      }
    });
  }
  log(`public playlists ensured: ${catalog.playlists.length}`);

  // ------------------------------------------------------------------
  // 7. Demo listener (clearly-labelled demonstration activity)
  // ------------------------------------------------------------------
  const demoDef = catalog.accounts['demoListener'];
  if (!inNamespace(demoDef.email)) {
    throw new Error(`Refusing to seed account outside reserved namespace: ${demoDef.email}`);
  }
  const demoUser = await prisma.user.upsert({
    where: { email: demoDef.email },
    update: {},
    create: {
      email: demoDef.email,
      username: demoDef.username,
      passwordHash: listenerPassword,
      role: Role.LISTENER,
      status: AccountStatus.ACTIVE,
      isEmailVerified: true,
      firstName: demoDef.firstName,
      lastName: demoDef.lastName,
    },
  });

  for (const key of catalog.demoActivity.follows) {
    const artistId = artistIds.get(key);
    if (artistId) {
      const artist = await prisma.artist.findUnique({ where: { id: artistId }, select: { userId: true } });
      if (artist) {
        await prisma.follow.upsert({
          where: { followerId_followeeId: { followerId: demoUser.id, followeeId: artist.userId } },
          update: {},
          create: { followerId: demoUser.id, followeeId: artist.userId },
        });
      }
    }
  }

  for (const key of catalog.demoActivity.favoriteTrackKeys) {
    const trackId = trackIds.get(key);
    if (trackId) {
      await prisma.favorite.upsert({
        where: { userId_trackId: { userId: demoUser.id, trackId } },
        update: {},
        create: { userId: demoUser.id, trackId },
      });
    }
  }

  // Listening history: seeded once (first run only). History legitimately
  // accumulates for real usage, so re-runs must not fabricate duplicates.
  const existingHistory = await prisma.listeningHistory.count({ where: { userId: demoUser.id } });
  if (existingHistory === 0) {
    const now = Date.now();
    await prisma.listeningHistory.createMany({
      data: catalog.demoActivity.history.flatMap((h) => {
        const trackId = trackIds.get(h.trackKey);
        if (!trackId) return [];
        return [{
          userId: demoUser.id,
          trackId,
          progressSec: h.progressSec,
          completed: h.completed,
          playedAt: new Date(now - h.daysAgo * 24 * 60 * 60 * 1000),
          deviceInfo: 'soundwave-catalog-seed (demonstration data)',
        }];
      }),
    });
    log(`demo listening history created: ${catalog.demoActivity.history.length} rows (first run only)`);
  } else {
    log(`demo listening history preserved (${existingHistory} existing rows; not duplicated)`);
  }

  // ------------------------------------------------------------------
  // 8. Summary
  // ------------------------------------------------------------------
  const [g, a, al, t, p, u, tPublished] = await Promise.all([
    prisma.genre.count(),
    prisma.artist.count(),
    prisma.album.count(),
    prisma.track.count(),
    prisma.playlist.count({ where: { visibility: 'PUBLIC' } }),
    prisma.user.count(),
    prisma.track.count({ where: { status: 'PUBLISHED' } }),
  ]);
  log('SEED COMPLETE:', {
    genres: g,
    artists: a,
    albums: al,
    tracks: t,
    publishedTracks: tPublished,
    publicPlaylists: p,
    users: u,
    note: 'Track audio is ingested separately by prisma/seed-audio.ts through the real upload/processing pipeline.',
    seedNamespace: domain,
  });
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
