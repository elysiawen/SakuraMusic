/**
 * 数据库结构定义。
 * 全部使用 `create table if not exists` 与 `create index if not exists`，
 * 因此启动时执行本脚本是幂等的，可直接作为迁移使用。
 */
export const SCHEMA_SQL = `
create table if not exists users (
  id            bigserial primary key,
  username      text        not null,
  password_hash text        not null,
  nickname      text        not null,
  avatar        text,
  role          text        not null default 'user',
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create unique index if not exists users_username_key on users (lower(username));
-- 管理后台的禁用标记：非空即表示账号被管理员停用，登录与已登录请求都会被拒绝。
alter table users add column if not exists disabled_at timestamptz;

create table if not exists sessions (
  id         bigserial   primary key,
  user_id    bigint      not null references users(id) on delete cascade,
  token_hash text        not null unique,
  user_agent text,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists sessions_user_idx on sessions (user_id);

-- 第三方凭据统一加密保存在本表（AES-256-GCM）。
create table if not exists credentials (
  id              bigserial   primary key,
  user_id         bigint      not null references users(id) on delete cascade,
  platform        text        not null,
  iv              bytea       not null,
  tag             bytea       not null,
  ciphertext      bytea       not null,
  profile         jsonb       not null default '{}'::jsonb,
  status          text        not null default 'active',
  last_error      text,
  last_checked_at timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create unique index if not exists credentials_user_platform_key on credentials (user_id, platform);

create table if not exists playlists (
  id          bigserial   primary key,
  user_id     bigint      not null references users(id) on delete cascade,
  name        text        not null,
  description text        not null default '',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists playlists_user_idx on playlists (user_id, created_at desc);

create table if not exists playlist_tracks (
  id          bigserial   primary key,
  playlist_id bigint      not null references playlists(id) on delete cascade,
  platform    text        not null,
  track_id    text        not null,
  track_mid   text,
  numeric_id  text,
  title       text        not null,
  artists     text        not null default '',
  album       text        not null default '',
  cover       text,
  duration_ms integer     not null default 0,
  position    integer     not null default 0,
  added_at    timestamptz not null default now()
);
create index if not exists playlist_tracks_idx on playlist_tracks (playlist_id, position);

/*
 * 后补的三列：歌手与专辑的 id / platform。
 *
 * 原先只存了歌手名文本与专辑名，于是从歌单里读回来的曲目缺 artist.id / album.id，
 * 前端「歌手」「专辑」两个链接的判据（name 之外还要有 id 与 platform）不成立，
 * 只能渲染成纯文本、点不动。收藏与播放历史是同一套列，一并补。
 *
 * add column if not exists 让老库同样能升上来 —— 本文件本来就是幂等的迁移脚本。
 * 老数据补不了 id（当初就没存），重新加一次歌即会有；这里不做回填。
 */
alter table playlist_tracks add column if not exists artists_json   jsonb;
alter table playlist_tracks add column if not exists album_id       text;
alter table playlist_tracks add column if not exists album_platform text;

create table if not exists favorites (
  id          bigserial   primary key,
  user_id     bigint      not null references users(id) on delete cascade,
  platform    text        not null,
  track_id    text        not null,
  track_mid   text,
  numeric_id  text,
  title       text        not null,
  artists     text        not null default '',
  album       text        not null default '',
  cover       text,
  duration_ms integer     not null default 0,
  created_at  timestamptz not null default now()
);
create unique index if not exists favorites_unique on favorites (user_id, platform, track_id);

alter table favorites add column if not exists artists_json   jsonb;
alter table favorites add column if not exists album_id       text;
alter table favorites add column if not exists album_platform text;

-- 播放历史：**每次播放一行**（原始事件流）。
--
-- 表里保留全部播放事件，而不是「一首歌一行」——统计（今日/本周播放量、热门榜）
-- 必须按事件时间算，一旦把同一首歌的历史合并成一行并覆盖 played_at，
-- 按时间窗口统计就会把这首歌的全部历史次数都算进窗口内（实测会虚高数倍）。
--
-- 「历史列表里同一首歌只出现一次」是**展示层**的需求，由 listHistory 的
-- distinct on 完成（见 services/library.ts），不靠删数据实现。
create table if not exists play_history (
  id          bigserial   primary key,
  user_id     bigint      not null references users(id) on delete cascade,
  platform    text        not null,
  track_id    text        not null,
  track_mid   text,
  numeric_id  text,
  title       text        not null,
  artists     text        not null default '',
  album       text        not null default '',
  cover       text,
  duration_ms integer     not null default 0,
  played_at   timestamptz not null default now()
);
create index if not exists play_history_idx on play_history (user_id, played_at desc);

-- 列表查询要按「用户 + 曲目」分组取最新一条（distinct on），这条索引正好覆盖。
--
-- 末尾的 id desc 不能省：它是同一秒内重复播放同一首歌时的 tie-break，
-- 保证「取哪一行」是确定的。而索引必须把 id 也带上，否则 order by 的列
-- 与索引不一致，规划器只能退化成全表扫 + 排序 —— 实测 5 万行时慢近 10 倍
-- （703ms -> 73ms）。
create index if not exists play_history_track_idx
  on play_history (user_id, platform, track_id, played_at desc, id desc);

alter table play_history add column if not exists artists_json   jsonb;
alter table play_history add column if not exists album_id       text;
alter table play_history add column if not exists album_platform text;

-- 两人一起听的历史累计时长（跨房间、跨会话）。
--
-- 刻意按「用户对」记账，而不是挂在房间上：房间是易失的内存对象（空了即销毁、网关重启即清空），
-- 而「我们俩一共一起听过多久」是个长期数据，必须活过房间本身。
-- 一对用户只有一行：user_a 恒为较小的 id、user_b 恒为较大的，谁开的房间都落在同一行上。
create table if not exists together_durations (
  user_a     bigint      not null references users(id) on delete cascade,
  user_b     bigint      not null references users(id) on delete cascade,
  seconds    bigint      not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_a, user_b)
);

-- 一起听的**明细**：一次「房间 + 用户对」一行，供以后做历史/统计（「哪天一起听的」「每次多久」）。
--
-- 与上面的累计值是**两套独立的账**：这张表只增明细，写失败也不影响累计（见 services/roomStats.ts）。
-- 所以将来不想要明细了，直接 drop table together_sessions 即可，累计值一点不受影响。
--
-- 主键是 (房间码, 用户对)：同一个房间里换了人就是新的一对、新的一行；
-- 同一对在同一房间反复进出则累加到同一行（那本来就是同一次「一起听」）。
create table if not exists together_sessions (
  room_code  text        not null,
  user_a     bigint      not null references users(id) on delete cascade,
  user_b     bigint      not null references users(id) on delete cascade,
  started_at timestamptz not null,
  seconds    bigint      not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (room_code, user_a, user_b)
);
create index if not exists together_sessions_pair_idx
  on together_sessions (user_a, user_b, started_at desc);

-- 云端偏好：跨设备同步用。本机偏好存在浏览器的 localStorage，两者是同一份 JSON。
--
-- 刻意用 key-value 而不是给每个设置项加列：网关不解释 value 的语义，
-- 以后新增设置项（平台开关、播放行为……）都不需要改表，也不用写迁移。
create table if not exists user_preferences (
  user_id    bigint      not null references users(id) on delete cascade,
  key        text        not null,
  value      jsonb       not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, key)
);

-- 会员共享（账号级，独立于「一起听」房间）：一次性邀请码。
--
-- 邀请码只在这里存 sha256，明文只在生成的那一次响应里出现 —— 即使库被拖走也拿不到能用的码。
-- claimed_by 记下领取人：码是一次性的，领过即作废；expires_at 默认 7 天。
create table if not exists vip_share_invites (
  id            bigserial   primary key,
  code_hash     text        not null unique,
  owner_user_id bigint      not null references users(id) on delete cascade,
  platform      text        not null,
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null,
  claimed_by    bigint      references users(id) on delete set null,
  claimed_at    timestamptz
);
create index if not exists vip_share_invites_owner_idx
  on vip_share_invites (owner_user_id, created_at desc);

-- 已生效的授权：供方把某个平台的会员借给受方，撤销 = 删行。
--
-- (grantee_user_id, platform) 唯一：每个人每个平台只能有一个供方，
-- 否则「这首该借谁的会员」就没有唯一答案了。
create table if not exists vip_shares (
  id              bigserial   primary key,
  owner_user_id   bigint      not null references users(id) on delete cascade,
  grantee_user_id bigint      not null references users(id) on delete cascade,
  platform        text        not null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create unique index if not exists vip_shares_grantee_platform_key
  on vip_shares (grantee_user_id, platform);
create index if not exists vip_shares_owner_idx
  on vip_shares (owner_user_id, created_at desc);

-- 扫码登录：网页 / 桌面端创建一次性二维码，手机端已登录账号扫码并确认。
--
-- token 只存 sha256：二维码里是明文，库里是哈希，库被拖走也换不了登录态。
-- 状态机 pending → scanned → confirmed → consumed；过期按 expires_at 现算，不依赖定时任务。
create table if not exists qr_login_requests (
  token_hash   text        primary key,
  user_id      bigint      references users(id) on delete cascade,
  status       text        not null default 'pending',
  user_agent   text        not null default '',
  ip           text        not null default '',
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  scanned_at   timestamptz,
  confirmed_at timestamptz
);
create index if not exists qr_login_requests_expires_idx on qr_login_requests (expires_at);
`;
