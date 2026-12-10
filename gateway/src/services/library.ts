/**
 * Sakura 本地音乐库：歌单、收藏与播放历史。
 * 这些数据独立于两个上游平台，用户不绑定任何第三方账号也能使用。
 */
import { execute, one, query } from '../db';
import { badRequest, notFound } from '../lib/errors';
import type { Platform, UnifiedTrack } from '../upstream/types';
import { formatArtists, isPlatform, trackKey } from '../upstream/types';

interface TrackRow {
  platform: string;
  track_id: string;
  track_mid: string | null;
  numeric_id: string | null;
  title: string;
  artists: string;
  album: string;
  cover: string | null;
  duration_ms: number;
  /** 后补的三列：歌手与专辑的 id / platform。老数据是 null，只有名字可用。 */
  artists_json: unknown;
  album_id: string | null;
  album_platform: string | null;
}

/** 从请求体解析统一歌曲对象，做必要的字段校验。 */
export function parseTrackInput(input: unknown): UnifiedTrack {
  const raw = (input ?? {}) as Record<string, any>;
  const sources = Array.isArray(raw.sources) ? raw.sources : [];
  const source = sources[0] as Record<string, any> | undefined;
  const platform = source?.platform ?? raw.platform;
  const id = String(source?.id ?? raw.id ?? '');
  if (!isPlatform(platform) || !id) {
    throw badRequest('歌曲信息不完整，缺少平台或歌曲 ID');
  }
  const artists = Array.isArray(raw.artists)
    ? raw.artists
        .map((item: any) => ({
          name: String(item?.name ?? item ?? '').trim(),
          // id / platform 是「进歌手页」的钥匙：客户端带着就存下来，否则以后没法把名字变回链接。
          id: item?.id ? String(item.id) : undefined,
          platform: isPlatform(item?.platform) ? item.platform : undefined,
        }))
        .filter((item: { name: string }) => item.name)
    : [];

  return {
    key: String(raw.key ?? trackKey(platform, id)),
    title: String(raw.title ?? '').trim() || '未知歌曲',
    artists: artists.length > 0 ? artists : [{ name: '未知歌手' }],
    album: {
      name: String(raw.album?.name ?? ''),
      cover: raw.album?.cover ? String(raw.album.cover) : undefined,
      id: raw.album?.id ? String(raw.album.id) : undefined,
      platform: isPlatform(raw.album?.platform) ? raw.album.platform : undefined,
    },
    durationMs: Number(raw.durationMs) || 0,
    sources: [
      {
        platform,
        id,
        mid: source?.mid ? String(source.mid) : undefined,
        numericId: source?.numericId ? String(source.numericId) : undefined,
      },
    ],
    vip: Boolean(raw.vip),
  };
}

/** jsonb 列取值：驱动一般已解析成数组，兼容一下"被当成字符串存进来"的情况。 */
function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value) {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * 歌手的 id / platform 取自后补的 artists_json；
 * 老数据没有这一列，就退回「按 / 拆名字」——只是没有 id，前端点不进歌手页。
 */
function artistsFromRow(row: TrackRow): UnifiedTrack['artists'] {
  const artists = asArray(row.artists_json)
    .map((item) => item as { name?: unknown; id?: unknown; platform?: unknown })
    .map((item) => ({
      name: String(item?.name ?? '').trim(),
      id: item?.id ? String(item.id) : undefined,
      platform: isPlatform(item?.platform) ? item.platform : undefined,
    }))
    .filter((item) => item.name);

  if (artists.length > 0) return artists;
  return row.artists
    ? row.artists.split(' / ').map((name) => ({ name }))
    : [{ name: '未知歌手' }];
}

/**
 * 专辑同理：id 是后补的，老数据没有就只给名字（前端会渲染成纯文本）。
 * platform 缺省时按曲目自己的平台补 —— 专辑与曲目同平台是这个库里的常态。
 */
function albumFromRow(row: TrackRow): UnifiedTrack['album'] {
  const platform = isPlatform(row.album_platform) ? (row.album_platform as Platform) : undefined;
  return {
    name: row.album,
    cover: row.cover ?? undefined,
    id: row.album_id ?? undefined,
    platform: row.album_id ? (platform ?? (row.platform as Platform)) : undefined,
  };
}

function rowToTrack(row: TrackRow): UnifiedTrack {
  const platform = row.platform as Platform;
  return {
    key: trackKey(platform, row.track_id),
    title: row.title,
    artists: artistsFromRow(row),
    album: albumFromRow(row),
    durationMs: row.duration_ms,
    sources: [
      {
        platform,
        id: row.track_id,
        mid: row.track_mid ?? undefined,
        numericId: row.numeric_id ?? undefined,
      },
    ],
  };
}

/** 写入用的列顺序，与下面几条 INSERT 的字段列表严格对应（12 列）。 */
function trackColumns(track: UnifiedTrack): unknown[] {
  const source = track.sources[0];
  return [
    source.platform,
    source.id,
    source.mid ?? null,
    source.numericId ?? null,
    track.title,
    formatArtists(track.artists),
    track.album.name,
    track.album.cover ?? null,
    track.durationMs,
    // 歌手与专辑的 id / platform：前端靠它们把名字变成能点进详情页的链接。
    JSON.stringify(track.artists.map(({ name, id, platform }) => ({ name, id, platform }))),
    track.album.id ?? null,
    track.album.platform ?? null,
  ];
}

/* ------------------------------ 歌单 ------------------------------ */

/**
 * 歌单描述的长度上限。
 *
 * 与前端输入框的 `maxlength` 对齐（歌单弹窗里的描述文本域）——
 * 两边不一致的话，界面能填进去的内容会被服务端悄悄截掉。
 */
const PLAYLIST_DESCRIPTION_MAX = 800;

export interface PlaylistRow {
  id: string;
  name: string;
  description: string;
  trackCount: number;
  cover: string | null;
  createdAt: string;
  updatedAt: string;
}

export async function listPlaylists(userId: string): Promise<PlaylistRow[]> {
  const rows = await query<{
    id: string;
    name: string;
    description: string;
    cover: string | null;
    track_count: string;
    created_at: Date;
    updated_at: Date;
  }>(
    `select p.id, p.name, p.description,
            -- 歌单本身没有封面字段：默认用「最近加进来那首歌」的封面。
            -- position 是追加递增的，所以按 added_at 倒序取；同一批（时间戳相同）再按 id 兜底，
            -- 带上 id 是为了结果稳定，不至于每次查询换一张。该曲目没有封面就往前找最近一首有封面的。
            (select t.cover from playlist_tracks t
              where t.playlist_id = p.id and t.cover is not null
              order by t.added_at desc, t.id desc limit 1) as cover,
            (select count(*) from playlist_tracks t where t.playlist_id = p.id)::text as track_count,
            p.created_at, p.updated_at
       from playlists p
      where p.user_id = $1
      order by p.created_at desc`,
    [userId],
  );
  return rows.map((row) => ({
    id: String(row.id),
    name: row.name,
    description: row.description,
    cover: row.cover,
    trackCount: Number(row.track_count),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  }));
}

async function assertPlaylistOwner(userId: string, playlistId: string): Promise<void> {
  const row = await one<{ id: string }>('select id from playlists where id = $1 and user_id = $2', [
    playlistId,
    userId,
  ]);
  if (!row) throw notFound('歌单不存在');
}

export async function createPlaylist(
  userId: string,
  input: { name: string; description?: string },
): Promise<PlaylistRow> {
  const name = String(input.name ?? '').trim();
  if (!name || name.length > 60) throw badRequest('歌单名称需为 1-60 位字符');
  const row = await one<{ id: string }>(
    `insert into playlists (user_id, name, description) values ($1, $2, $3) returning id`,
    [userId, name, String(input.description ?? '').slice(0, PLAYLIST_DESCRIPTION_MAX)],
  );
  if (!row) throw badRequest('创建歌单失败');
  const items = await listPlaylists(userId);
  const created = items.find((item) => item.id === String(row.id));
  if (!created) throw badRequest('创建歌单失败');
  return created;
}

export async function updatePlaylist(
  userId: string,
  playlistId: string,
  input: { name?: string; description?: string },
): Promise<void> {
  await assertPlaylistOwner(userId, playlistId);
  const name = input.name === undefined ? null : String(input.name).trim();
  if (name !== null && (!name || name.length > 60)) throw badRequest('歌单名称需为 1-60 位字符');
  await execute(
    `update playlists
        set name = coalesce($3, name),
            description = coalesce($4, description),
            updated_at = now()
      where id = $1 and user_id = $2`,
    [
      playlistId,
      userId,
      name,
      input.description === undefined
        ? null
        : String(input.description).slice(0, PLAYLIST_DESCRIPTION_MAX),
    ],
  );
}

export async function deletePlaylist(userId: string, playlistId: string): Promise<void> {
  await assertPlaylistOwner(userId, playlistId);
  await execute('delete from playlists where id = $1 and user_id = $2', [playlistId, userId]);
}

export interface PlaylistDetail {
  playlist: PlaylistRow;
  items: UnifiedTrack[];
}

export async function getPlaylist(userId: string, playlistId: string): Promise<PlaylistDetail> {
  await assertPlaylistOwner(userId, playlistId);
  const playlists = await listPlaylists(userId);
  const playlist = playlists.find((item) => item.id === String(playlistId));
  if (!playlist) throw notFound('歌单不存在');

  const rows = await query<TrackRow>(
    `select platform, track_id, track_mid, numeric_id, title, artists, album, cover, duration_ms,
            artists_json, album_id, album_platform
       from playlist_tracks
      where playlist_id = $1
      order by position, id`,
    [playlistId],
  );
  return { playlist, items: rows.map(rowToTrack) };
}

export async function addTrackToPlaylist(
  userId: string,
  playlistId: string,
  track: UnifiedTrack,
): Promise<{ added: boolean; trackCount: number }> {
  await assertPlaylistOwner(userId, playlistId);
  const source = track.sources[0];

  const existing = await one<{ id: string }>(
    'select id from playlist_tracks where playlist_id = $1 and platform = $2 and track_id = $3',
    [playlistId, source.platform, source.id],
  );
  if (existing) return { added: false, trackCount: await countPlaylistTracks(playlistId) };

  const [
    platform,
    trackId,
    mid,
    numericId,
    title,
    artists,
    album,
    cover,
    durationMs,
    artistsJson,
    albumId,
    albumPlatform,
  ] = trackColumns(track);
  const position =
    (await one<{ max: string | null }>(
      'select max(position)::text as max from playlist_tracks where playlist_id = $1',
      [playlistId],
    ))?.max ?? null;

  await execute(
    `insert into playlist_tracks
       (playlist_id, platform, track_id, track_mid, numeric_id, title, artists, album, cover, duration_ms,
        artists_json, album_id, album_platform, position)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      playlistId,
      platform,
      trackId,
      mid,
      numericId,
      title,
      artists,
      album,
      cover,
      durationMs,
      artistsJson,
      albumId,
      albumPlatform,
      position === null ? 0 : Number(position) + 1,
    ],
  );
  await execute('update playlists set updated_at = now() where id = $1', [playlistId]);
  return { added: true, trackCount: await countPlaylistTracks(playlistId) };
}

/**
 * 批量写入曲目（供「从平台导入歌单」使用）。
 *
 * 逐首走 `addTrackToPlaylist` 的话，每首都要查两次库（是否已存在、当前最大 position）——
 * 导入一张几百首的歌单就是上千次往返，既慢又没必要。这里只查两次：一次取已存在的 key、
 * 一次取 position 起点，然后按块多行 INSERT。
 *
 * 去重口径与单首版一致（`platform + track_id`）；平台歌单里偶有重复，同一批只保留首次出现。
 */
export async function addTracksToPlaylist(
  userId: string,
  playlistId: string,
  tracks: UnifiedTrack[],
): Promise<{ added: number; skipped: number; trackCount: number }> {
  await assertPlaylistOwner(userId, playlistId);

  const existing = await query<{ platform: string; track_id: string }>(
    'select platform, track_id from playlist_tracks where playlist_id = $1',
    [playlistId],
  );
  const seen = new Set(existing.map((row) => `${row.platform}:${row.track_id}`));

  const fresh: UnifiedTrack[] = [];
  let skipped = 0;
  for (const track of tracks) {
    const source = track.sources[0];
    const key = source ? `${source.platform}:${source.id}` : '';
    if (!key || seen.has(key)) {
      skipped += 1;
      continue;
    }
    seen.add(key);
    fresh.push(track);
  }

  if (fresh.length > 0) {
    const max = await one<{ max: string | null }>(
      'select max(position)::text as max from playlist_tracks where playlist_id = $1',
      [playlistId],
    );
    const first = max?.max === null || max?.max === undefined ? 0 : Number(max.max) + 1;

    // 每行 14 个参数（playlist_id + 12 个曲目列 + position）；200 行 = 2800，远低于 65535 上限。
    const COLUMNS = 14;
    const CHUNK = 200;
    for (let start = 0; start < fresh.length; start += CHUNK) {
      const chunk = fresh.slice(start, start + CHUNK);
      const values: unknown[] = [];
      const rows = chunk.map((track, index) => {
        const base = index * COLUMNS;
        values.push(playlistId, ...trackColumns(track), first + index);
        return `(${Array.from({ length: COLUMNS }, (_, offset) => `$${base + offset + 1}`).join(', ')})`;
      });
      await execute(
        `insert into playlist_tracks
           (playlist_id, platform, track_id, track_mid, numeric_id, title, artists, album, cover, duration_ms,
            artists_json, album_id, album_platform, position)
         values ${rows.join(', ')}`,
        values,
      );
    }
    await execute('update playlists set updated_at = now() where id = $1', [playlistId]);
  }

  return { added: fresh.length, skipped, trackCount: await countPlaylistTracks(playlistId) };
}

async function countPlaylistTracks(playlistId: string): Promise<number> {
  const row = await one<{ count: string }>(
    'select count(*)::text as count from playlist_tracks where playlist_id = $1',
    [playlistId],
  );
  return Number(row?.count ?? 0);
}

export async function removeTrackFromPlaylist(
  userId: string,
  playlistId: string,
  platform: Platform,
  trackId: string,
): Promise<number> {
  await assertPlaylistOwner(userId, playlistId);
  await execute('delete from playlist_tracks where playlist_id = $1 and platform = $2 and track_id = $3', [
    playlistId,
    platform,
    trackId,
  ]);
  await execute('update playlists set updated_at = now() where id = $1', [playlistId]);
  return countPlaylistTracks(playlistId);
}

/* ------------------------------ 收藏 ------------------------------ */

export async function listFavorites(userId: string, limit = 500): Promise<UnifiedTrack[]> {
  const rows = await query<TrackRow>(
    `select platform, track_id, track_mid, numeric_id, title, artists, album, cover, duration_ms,
            artists_json, album_id, album_platform
       from favorites where user_id = $1 order by created_at desc limit $2`,
    [userId, limit],
  );
  return rows.map(rowToTrack);
}

export async function toggleFavorite(
  userId: string,
  track: UnifiedTrack,
  favorite: boolean,
): Promise<{ favorite: boolean }> {
  const source = track.sources[0];
  if (favorite) {
    const [
      platform,
      trackId,
      mid,
      numericId,
      title,
      artists,
      album,
      cover,
      durationMs,
      artistsJson,
      albumId,
      albumPlatform,
    ] = trackColumns(track);
    await execute(
      `insert into favorites
         (user_id, platform, track_id, track_mid, numeric_id, title, artists, album, cover, duration_ms,
          artists_json, album_id, album_platform)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       on conflict (user_id, platform, track_id) do nothing`,
      [
        userId,
        platform,
        trackId,
        mid,
        numericId,
        title,
        artists,
        album,
        cover,
        durationMs,
        artistsJson,
        albumId,
        albumPlatform,
      ],
    );
    return { favorite: true };
  }
  await execute('delete from favorites where user_id = $1 and platform = $2 and track_id = $3', [
    userId,
    source.platform,
    source.id,
  ]);
  return { favorite: false };
}

/** 返回已收藏歌曲的 key 集合，供前端标记红心状态。 */
export async function favoriteKeys(userId: string): Promise<string[]> {
  const rows = await query<{ platform: string; track_id: string }>(
    'select platform, track_id from favorites where user_id = $1',
    [userId],
  );
  return rows.filter((row) => isPlatform(row.platform)).map((row) => trackKey(row.platform as Platform, row.track_id));
}

/* ------------------------------ 播放历史 ------------------------------ */

export async function listHistory(
  userId: string,
  limit = 100,
): Promise<Array<UnifiedTrack & { playedAt: string }>> {
  // 同一首歌只出现一次：`distinct on` 按 (platform, track_id) 取每组最新一条，
  // 再按 played_at 排序。这样反复播放只会让这首歌顶到最前面，
  // 而表里仍然保留全部播放事件（统计要按事件时间算，见 recordPlay 的注释）。
  const rows = await query<TrackRow & { played_at: Date }>(
    `select platform, track_id, track_mid, numeric_id, title, artists, album, cover, duration_ms, played_at,
            artists_json, album_id, album_platform
       from (
         select distinct on (platform, track_id) *
           from play_history
          where user_id = $1
          order by platform, track_id, played_at desc, id desc
       ) latest
      order by played_at desc
      limit $2`,
    [userId, limit],
  );
  return rows.map((row) => ({ ...rowToTrack(row), playedAt: new Date(row.played_at).toISOString() }));
}

export async function recordPlay(userId: string, track: UnifiedTrack): Promise<void> {
  const [
    platform,
    trackId,
    mid,
    numericId,
    title,
    artists,
    album,
    cover,
    durationMs,
    artistsJson,
    albumId,
    albumPlatform,
  ] = trackColumns(track);
  // 每次播放插一行（原始事件流）。
  //
  // 刻意**不**在这里做「一首歌一行」的合并：统计要按事件时间算，
  // 一旦把历史合并成一行并覆盖 played_at，按时间窗口统计就会把这歌的全部
  // 历史次数都算进窗口内（今日播放量会虚高数倍）。
  // 「列表里同一首歌只出现一次」交给 listHistory 的 distinct on。
  await execute(
    `insert into play_history
       (user_id, platform, track_id, track_mid, numeric_id, title, artists, album, cover, duration_ms,
        artists_json, album_id, album_platform)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      userId,
      platform,
      trackId,
      mid,
      numericId,
      title,
      artists,
      album,
      cover,
      durationMs,
      artistsJson,
      albumId,
      albumPlatform,
    ],
  );
}

export async function clearHistory(userId: string): Promise<void> {
  await execute('delete from play_history where user_id = $1', [userId]);
}
