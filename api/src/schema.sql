CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  display_name  text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS refresh_tokens_user_idx ON refresh_tokens(user_id);

CREATE TABLE IF NOT EXISTS user_games (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  igdb_id    integer NOT NULL,
  status     text CHECK (status IN ('wishlist','backlog','playing','completed','dropped')),
  rating     smallint CHECK (rating BETWEEN 1 AND 10),
  note       text,
  favorite   boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, igdb_id)
);
CREATE INDEX IF NOT EXISTS user_games_status_idx ON user_games(user_id, status);

CREATE TABLE IF NOT EXISTS igdb_cache (
  key        text PRIMARY KEY,
  body       jsonb NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS igdb_cache_exp_idx ON igdb_cache(expires_at);

CREATE TABLE IF NOT EXISTS translations (
  game_id    integer NOT NULL,
  lang       text NOT NULL,
  summary    text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, lang)
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_at timestamptz;

CREATE TABLE IF NOT EXISTS game_comments (
  id         bigserial PRIMARY KEY,
  game_id    integer NOT NULL,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS game_comments_game_idx ON game_comments(game_id, created_at DESC);

CREATE TABLE IF NOT EXISTS user_achievements (
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code        text NOT NULL,
  unlocked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, code)
);

CREATE TABLE IF NOT EXISTS comment_likes (
  comment_id bigint NOT NULL REFERENCES game_comments(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (comment_id, user_id)
);

CREATE TABLE IF NOT EXISTS friendships (
  requester  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  addressee  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status     text NOT NULL CHECK (status IN ('pending', 'accepted')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (requester, addressee),
  CHECK (requester <> addressee)
);
CREATE INDEX IF NOT EXISTS friendships_addressee_idx ON friendships(addressee);

-- ===================== 0.5.0 =====================
ALTER TABLE users ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'user';
ALTER TABLE users ADD COLUMN IF NOT EXISTS banned_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS ban_reason text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS library_public boolean NOT NULL DEFAULT true;
ALTER TABLE users ADD COLUMN IF NOT EXISTS featured_achievements text[] NOT NULL DEFAULT '{}';
ALTER TABLE users ADD COLUMN IF NOT EXISTS ach_initialized boolean NOT NULL DEFAULT false;

ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS used_at timestamptz;

-- statuses: "wishlist" is gone (merged into "backlog"), "wont_play" is new
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_games_status_check') THEN
    ALTER TABLE user_games DROP CONSTRAINT user_games_status_check;
  END IF;
END $$;
UPDATE user_games SET status = 'backlog' WHERE status = 'wishlist';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_games_status_v2') THEN
    ALTER TABLE user_games ADD CONSTRAINT user_games_status_v2
      CHECK (status IN ('backlog','playing','completed','dropped','wont_play'));
  END IF;
END $$;

ALTER TABLE user_games ADD COLUMN IF NOT EXISTS added_at timestamptz;
ALTER TABLE user_games ADD COLUMN IF NOT EXISTS completed_at timestamptz;
ALTER TABLE user_games ADD COLUMN IF NOT EXISTS rated_at timestamptz;
UPDATE user_games SET added_at = updated_at WHERE added_at IS NULL;
UPDATE user_games SET completed_at = updated_at WHERE completed_at IS NULL AND status = 'completed';
UPDATE user_games SET rated_at = updated_at WHERE rated_at IS NULL AND rating IS NOT NULL;
ALTER TABLE user_games ALTER COLUMN added_at SET DEFAULT now();
CREATE INDEX IF NOT EXISTS user_games_added_idx ON user_games(user_id, added_at);

CREATE TABLE IF NOT EXISTS activity_days (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day     date NOT NULL,
  PRIMARY KEY (user_id, day)
);

-- what we know about a game (filled whenever the catalog returns it); used by the "Explorer" achievement
CREATE TABLE IF NOT EXISTS game_meta (
  game_id      integer PRIMARY KEY,
  name         text,
  release_year integer,
  platform_ids integer[] NOT NULL DEFAULT '{}',
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS platform_info (
  id           integer PRIMARY KEY,
  name         text NOT NULL,
  short        text,
  family       text,
  generation   integer,
  logo         text,
  release_year integer,
  games        integer,
  custom       boolean NOT NULL DEFAULT false,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE SEQUENCE IF NOT EXISTS custom_game_seq START 900000001;
CREATE TABLE IF NOT EXISTS custom_games (
  id           integer PRIMARY KEY DEFAULT nextval('custom_game_seq'),
  name         text NOT NULL,
  name_norm    text NOT NULL,
  summary      text,
  release_date date,
  cover_url    text,
  genres       text[] NOT NULL DEFAULT '{}',
  developers   text[] NOT NULL DEFAULT '{}',
  platforms    jsonb NOT NULL DEFAULT '[]',
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS custom_games_norm_idx ON custom_games(name_norm);

CREATE TABLE IF NOT EXISTS game_extra_platforms (
  game_id       integer NOT NULL,
  platform_id   integer NOT NULL,
  platform_name text NOT NULL,
  added_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, platform_id)
);

CREATE TABLE IF NOT EXISTS ru_translations (
  id            bigserial PRIMARY KEY,
  game_id       integer NOT NULL,
  studio        text NOT NULL,
  platform_name text,
  version       text,
  url           text,
  svaga         boolean NOT NULL DEFAULT false,
  added_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ru_translations_game_idx ON ru_translations(game_id);

CREATE TABLE IF NOT EXISTS password_resets (
  user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code_hash  text NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts   integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- achievements: definitions are mirrored from the server code at startup
CREATE TABLE IF NOT EXISTS achievements (
  code     text PRIMARY KEY,
  category text NOT NULL,
  secret   boolean NOT NULL DEFAULT false,
  season   text
);
CREATE TABLE IF NOT EXISTS achievement_levels (
  code text NOT NULL REFERENCES achievements(code) ON DELETE CASCADE,
  tier smallint NOT NULL,
  goal integer NOT NULL,
  sp   integer NOT NULL,
  PRIMARY KEY (code, tier)
);
CREATE TABLE IF NOT EXISTS achievement_events (
  id         bigserial PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code       text NOT NULL,
  tier       smallint NOT NULL,
  sp         integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, code, tier)
);
CREATE INDEX IF NOT EXISTS achievement_events_user_idx ON achievement_events(user_id, created_at);
CREATE TABLE IF NOT EXISTS user_points (
  user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  sp         integer NOT NULL DEFAULT 0,
  level      integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notifications (
  id         bigserial PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       text NOT NULL,
  payload    jsonb NOT NULL DEFAULT '{}',
  read_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications(user_id, id DESC);

INSERT INTO platform_info (id, name, short, family, custom, release_year)
VALUES (8000001, 'Java ME (J2ME)', 'Java ME', 'Mobile', true, 2000),
       (8000002, 'Symbian', 'Symbian', 'Mobile', true, 2000)
ON CONFLICT (id) DO NOTHING;

-- Svaga ID: sign-in with Google / Yandex / VK
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;

CREATE TABLE IF NOT EXISTS identities (
  provider   text NOT NULL,
  subject    text NOT NULL,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email      text,
  name       text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, subject)
);
CREATE INDEX IF NOT EXISTS identities_user_idx ON identities(user_id);

CREATE TABLE IF NOT EXISTS oauth_states (
  state      text PRIMARY KEY,
  provider   text NOT NULL,
  mode       text NOT NULL,
  user_id    uuid,
  verifier   text,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash  text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

-- Play time reported by Svaga Emulator (seconds per user and game).
CREATE TABLE IF NOT EXISTS user_playtime (
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  igdb_id     integer NOT NULL,
  seconds     bigint NOT NULL DEFAULT 0,
  sessions    integer NOT NULL DEFAULT 0,
  last_played timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, igdb_id)
);
CREATE INDEX IF NOT EXISTS user_playtime_game_idx ON user_playtime(igdb_id, seconds DESC);

-- News written by the creator (feed tab "News").
CREATE TABLE IF NOT EXISTS news (
  id         bigserial PRIMARY KEY,
  author     uuid REFERENCES users(id) ON DELETE SET NULL,
  title      text NOT NULL,
  body       text NOT NULL DEFAULT '',
  image_url  text,
  game_id    integer,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS news_created_idx ON news(created_at DESC);

-- 0.9.0: mobile catalog sync, collection, Steam, RetroAchievements
ALTER TABLE custom_games ADD COLUMN IF NOT EXISTS source text;
ALTER TABLE custom_games ADD COLUMN IF NOT EXISTS ext_id text;
CREATE UNIQUE INDEX IF NOT EXISTS custom_games_ext_idx ON custom_games(source, ext_id);

CREATE TABLE IF NOT EXISTS sync_state (
  key  text PRIMARY KEY,
  data jsonb NOT NULL DEFAULT '{}',
  at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS user_collection (
  id          bigserial PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  game_id     integer NOT NULL,
  platform    text,
  region      text,
  has_cart    boolean NOT NULL DEFAULT true,
  has_box     boolean NOT NULL DEFAULT false,
  has_manual  boolean NOT NULL DEFAULT false,
  sealed      boolean NOT NULL DEFAULT false,
  condition   text CHECK (condition IN ('mint','good','fair','poor')),
  price       numeric(12,2),
  currency    text,
  acquired_on date,
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS user_collection_user_idx ON user_collection(user_id, game_id);

CREATE TABLE IF NOT EXISTS user_steam (
  user_id     uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  steam_id    text NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS user_ra (
  user_id   uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  ra_user   text NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  cache     jsonb,
  cached_at timestamptz
);

-- 0.9.1: per-game Svaga Emulator button and optional download (set by the Creator)
CREATE TABLE IF NOT EXISTS game_emulator (
  game_id    integer PRIMARY KEY,
  enabled    boolean NOT NULL DEFAULT true,
  rom_url    text,
  rom_name   text,
  note       text,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 0.10.0: franchise/collection names of games (for themed achievements), themed and seasonal challenges
ALTER TABLE game_meta ADD COLUMN IF NOT EXISTS tags text[];
CREATE TABLE IF NOT EXISTS challenges (
  id          serial PRIMARY KEY,
  slug        text UNIQUE,
  kind        text NOT NULL DEFAULT 'theme' CHECK (kind IN ('theme','season')),
  title       text NOT NULL,
  description text,
  emoji       text NOT NULL DEFAULT '🎮',
  color_a     text NOT NULL DEFAULT '#3EE0FF',
  color_b     text NOT NULL DEFAULT '#4F7CFF',
  metric      text NOT NULL DEFAULT 'completed' CHECK (metric IN ('completed','library','rated')),
  pattern     text,
  game_ids    integer[] NOT NULL DEFAULT '{}',
  goals       integer[] NOT NULL DEFAULT '{1,3,5,10,20}',
  sp          integer NOT NULL DEFAULT 100,
  starts_at   timestamptz,
  ends_at     timestamptz,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- 0.12: daily quiz, game lists
CREATE TABLE IF NOT EXISTS quiz_days (
  day       date PRIMARY KEY,
  game_id   integer NOT NULL,
  name      text NOT NULL,
  image     text NOT NULL,
  fx        real NOT NULL DEFAULT 0.5,
  fy        real NOT NULL DEFAULT 0.5,
  year      integer,
  platform  text,
  genre     text,
  developer text
);
CREATE TABLE IF NOT EXISTS quiz_results (
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day         date NOT NULL,
  attempts    integer NOT NULL DEFAULT 0,
  guesses     integer[] NOT NULL DEFAULT '{}',
  solved      boolean NOT NULL DEFAULT false,
  finished    boolean NOT NULL DEFAULT false,
  points      integer NOT NULL DEFAULT 0,
  finished_at timestamptz,
  PRIMARY KEY (user_id, day)
);
CREATE INDEX IF NOT EXISTS quiz_results_day_idx ON quiz_results(day);
CREATE TABLE IF NOT EXISTS user_lists (
  id          bigserial PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title       text NOT NULL,
  description text,
  public      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS user_lists_user_idx ON user_lists(user_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS user_list_items (
  list_id  bigint NOT NULL REFERENCES user_lists(id) ON DELETE CASCADE,
  game_id  integer NOT NULL,
  position integer NOT NULL DEFAULT 0,
  note     text,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (list_id, game_id)
);
CREATE TABLE IF NOT EXISTS list_likes (
  list_id    bigint NOT NULL REFERENCES user_lists(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (list_id, user_id)
);

-- 1.1: retro bingo, profile frames and backgrounds, comeback reminders
CREATE TABLE IF NOT EXISTS bingo_progress (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  season     text NOT NULL,
  lines      integer NOT NULL DEFAULT 0,
  cells      integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, season)
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS frame text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_bg text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_comeback boolean NOT NULL DEFAULT true;

-- 1.2: time to beat (seconds) from IGDB; a row with nulls = IGDB has nothing for the game
CREATE TABLE IF NOT EXISTS game_ttb (
  game_id    integer PRIMARY KEY,
  hastily    integer,
  normally   integer,
  completely integer,
  votes      integer NOT NULL DEFAULT 0,
  fetched_at timestamptz NOT NULL DEFAULT now()
);

-- 1.0 final: nickname badge, season pass
ALTER TABLE users ADD COLUMN IF NOT EXISTS badge text;
CREATE TABLE IF NOT EXISTS season_progress (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  season     text NOT NULL,
  xp         integer NOT NULL DEFAULT 0,
  level      integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, season)
);
CREATE INDEX IF NOT EXISTS season_progress_top_idx ON season_progress(season, xp DESC);
-- the pass now starts on 1 December 2026; progress counted before that (old quarter keys) is dropped
DELETE FROM season_progress WHERE season LIKE '%Q%';
-- The season pass starts on 1 December 2026 (Moscow). Everything it gave before that is taken back:
-- the "Season regular" achievement, level-up notifications and the season rewards that were equipped.
DELETE FROM achievement_events WHERE code = 'seasonpass' AND created_at < '2026-11-30 21:00+00';
DELETE FROM notifications WHERE created_at < '2026-11-30 21:00+00'
  AND (kind IN ('season_level', 'season_start') OR (kind = 'achievement' AND payload->>'code' = 'seasonpass'));
UPDATE users SET badge = NULL WHERE badge IN ('spark', 'comet', 'crown', 'trophy')
  AND NOT EXISTS (SELECT 1 FROM season_progress s WHERE s.user_id = users.id AND s.season NOT LIKE '%Q%');
UPDATE users SET frame = NULL WHERE frame IN ('season', 'champion')
  AND NOT EXISTS (SELECT 1 FROM season_progress s WHERE s.user_id = users.id AND s.season NOT LIKE '%Q%');
UPDATE users SET profile_bg = NULL WHERE profile_bg = 'season'
  AND NOT EXISTS (SELECT 1 FROM season_progress s WHERE s.user_id = users.id AND s.season NOT LIKE '%Q%');
-- Bingo also opens on 1 December 2026: cards filled before that and what they gave are taken back
DELETE FROM bingo_progress WHERE season LIKE '%Q%';
DELETE FROM achievement_events WHERE code IN ('bingo', 'blackout') AND created_at < '2026-11-30 21:00+00';
DELETE FROM notifications WHERE created_at < '2026-11-30 21:00+00'
  AND (kind IN ('bingo_line', 'bingo_full') OR (kind = 'achievement' AND payload->>'code' IN ('bingo', 'blackout')));
UPDATE users SET frame = NULL WHERE frame = 'rainbow' AND NOT EXISTS (SELECT 1 FROM bingo_progress b WHERE b.user_id = users.id);
UPDATE users SET profile_bg = NULL WHERE profile_bg = 'bingo' AND NOT EXISTS (SELECT 1 FROM bingo_progress b WHERE b.user_id = users.id);
UPDATE users SET badge = NULL WHERE badge = 'bingo' AND NOT EXISTS (SELECT 1 FROM bingo_progress b WHERE b.user_id = users.id);

-- Svaga Life: one hero save per Svaga ID account
CREATE TABLE IF NOT EXISTS life_state (
  user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  state      jsonb NOT NULL,
  summary    jsonb NOT NULL DEFAULT '{}'::jsonb,
  rev        integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Svaga Life: a boss fought by up to five friends
CREATE TABLE IF NOT EXISTS life_party (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title       text NOT NULL,
  emoji       text NOT NULL DEFAULT '🐉',
  hp          integer NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  deadline    timestamptz NOT NULL,
  defeated_at timestamptz
);
CREATE TABLE IF NOT EXISTS life_party_member (
  party_id  uuid NOT NULL REFERENCES life_party(id) ON DELETE CASCADE,
  user_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  base_xp   integer NOT NULL,
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (party_id, user_id)
);
CREATE INDEX IF NOT EXISTS life_party_member_user_idx ON life_party_member(user_id);

-- the platform a game was completed on (one of the game's platforms, by name)
ALTER TABLE user_games ADD COLUMN IF NOT EXISTS completed_on text;

-- 1.0 (December): events (The Game Awards predictions), news comments and likes, the creator's queue of user games
CREATE TABLE IF NOT EXISTS event_predictions (
  event       text NOT NULL,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id text NOT NULL,
  nominee_id  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event, user_id, category_id)
);
CREATE TABLE IF NOT EXISTS event_results (
  event       text NOT NULL,
  category_id text NOT NULL,
  nominee_id  text NOT NULL,
  decided_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event, category_id)
);
CREATE TABLE IF NOT EXISTS event_nominee_games (
  event      text NOT NULL,
  nominee_id text NOT NULL,
  game_id    integer NOT NULL,
  PRIMARY KEY (event, nominee_id)
);
CREATE TABLE IF NOT EXISTS event_achievements (
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event       text NOT NULL,
  code        text NOT NULL,
  unlocked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, event, code)
);
CREATE TABLE IF NOT EXISTS news_likes (
  news_id    bigint NOT NULL REFERENCES news(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (news_id, user_id)
);
CREATE TABLE IF NOT EXISTS news_comments (
  id         bigserial PRIMARY KEY,
  news_id    bigint NOT NULL REFERENCES news(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS news_comments_news_idx ON news_comments(news_id, created_at);
CREATE TABLE IF NOT EXISTS news_comment_likes (
  comment_id bigint NOT NULL REFERENCES news_comments(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (comment_id, user_id)
);
ALTER TABLE custom_games ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;

-- Svaga Movies and Svaga Books
CREATE TABLE IF NOT EXISTS media_http_cache (
  key        text PRIMARY KEY,
  data       jsonb NOT NULL,
  fetched_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS media_custom (
  id         text PRIMARY KEY,
  kind       text NOT NULL CHECK (kind IN ('movies','books')),
  user_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  data       jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS media_library (
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('movies','books')),
  item_id     text NOT NULL,
  status      text CHECK (status IN ('backlog','playing','completed','dropped','wont_play')),
  rating      smallint CHECK (rating BETWEEN 1 AND 10),
  notes       text,
  favorite    boolean NOT NULL DEFAULT false,
  progress    integer NOT NULL DEFAULT 0,
  total       integer,
  started_at  date,
  finished_at date,
  title       text,
  cover       text,
  year        integer,
  type        text,
  genres      jsonb,
  people      jsonb,
  size        integer,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, kind, item_id)
);
CREATE INDEX IF NOT EXISTS media_library_item_idx ON media_library(kind, item_id);
CREATE INDEX IF NOT EXISTS media_library_updated_idx ON media_library(kind, updated_at DESC);
CREATE TABLE IF NOT EXISTS media_reviews (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       text NOT NULL,
  item_id    text NOT NULL,
  rating     smallint,
  text       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, kind, item_id)
);
CREATE INDEX IF NOT EXISTS media_reviews_item_idx ON media_reviews(kind, item_id);
CREATE TABLE IF NOT EXISTS media_review_likes (
  review_id uuid NOT NULL REFERENCES media_reviews(id) ON DELETE CASCADE,
  user_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (review_id, user_id)
);
CREATE TABLE IF NOT EXISTS media_shelves (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       text NOT NULL,
  name       text NOT NULL,
  emoji      text NOT NULL DEFAULT '📚',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS media_shelf_items (
  shelf_id uuid NOT NULL REFERENCES media_shelves(id) ON DELETE CASCADE,
  item_id  text NOT NULL,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (shelf_id, item_id)
);
CREATE TABLE IF NOT EXISTS media_goals (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind    text NOT NULL,
  year    integer NOT NULL,
  target  integer NOT NULL,
  PRIMARY KEY (user_id, kind, year)
);

-- Svaga Vault
CREATE TABLE IF NOT EXISTS vault_settings (
  key   text PRIMARY KEY,
  value jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS vault_members (
  user_id      uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  role         text NOT NULL DEFAULT 'newbie' CHECK (role IN ('creator','admin','moderator','member','newbie')),
  invited_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  invites_left integer NOT NULL DEFAULT 0,
  banned       boolean NOT NULL DEFAULT false,
  joined_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS vault_invites (
  code       text PRIMARY KEY,
  created_by uuid REFERENCES users(id) ON DELETE CASCADE,
  role       text NOT NULL DEFAULT 'newbie',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  used_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  used_at    timestamptz
);
CREATE TABLE IF NOT EXISTS vault_requests (
  user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  message    text,
  status     text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at timestamptz
);
CREATE TABLE IF NOT EXISTS vault_files (
  sha256      text PRIMARY KEY,
  md5         text NOT NULL,
  crc32       text NOT NULL,
  size        bigint NOT NULL,
  ext         text NOT NULL,
  platform    text NOT NULL,
  uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vault_files_crc_idx ON vault_files(crc32, size);
CREATE TABLE IF NOT EXISTS vault_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sha256        text NOT NULL REFERENCES vault_files(sha256),
  title         text NOT NULL,
  platform      text NOT NULL,
  region        text,
  version       text,
  filename      text,
  kind          text NOT NULL DEFAULT 'personal' CHECK (kind IN ('personal','open')),
  status        text NOT NULL DEFAULT 'private' CHECK (status IN ('private','pending','approved')),
  license       text,
  license_note  text,
  reject_reason text,
  description   text,
  developer     text,
  genre         text,
  year          integer,
  igdb_id       integer,
  owner         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  downloads     integer NOT NULL DEFAULT 0,
  proposed_at   timestamptz,
  reviewed_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS vault_items_open_uq ON vault_items(sha256) WHERE kind = 'open';
CREATE UNIQUE INDEX IF NOT EXISTS vault_items_owner_uq ON vault_items(owner, sha256);
CREATE INDEX IF NOT EXISTS vault_items_lib_idx ON vault_items(kind, status, platform);
CREATE TABLE IF NOT EXISTS vault_favorites (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id uuid NOT NULL REFERENCES vault_items(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, item_id)
);
CREATE TABLE IF NOT EXISTS vault_downloads (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id uuid NOT NULL REFERENCES vault_items(id) ON DELETE CASCADE,
  at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vault_downloads_user_idx ON vault_downloads(user_id, at DESC);
CREATE TABLE IF NOT EXISTS vault_collections (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title       text NOT NULL,
  description text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS vault_collection_entries (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  collection_id uuid NOT NULL REFERENCES vault_collections(id) ON DELETE CASCADE,
  item_id       uuid REFERENCES vault_items(id) ON DELETE SET NULL,
  title         text,
  note          text,
  photo         text,
  platform      text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE vault_members ADD COLUMN IF NOT EXISTS can_download boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS vault_uploads (
  id         uuid PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename   text NOT NULL,
  ext        text NOT NULL,
  platform   text NOT NULL,
  size       bigint NOT NULL,
  sha256     text NOT NULL,
  md5        text NOT NULL,
  crc32      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS media_episodes (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id    text NOT NULL,
  season     integer NOT NULL,
  episode    integer NOT NULL,
  watched_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, item_id, season, episode)
);

-- 1.0.1: "Legacy Mobile Device" (IGDB 55) is merged into Java ME (8000001)
INSERT INTO game_extra_platforms (game_id, platform_id, platform_name)
  SELECT game_id, 8000001, 'Java ME (J2ME)' FROM game_meta WHERE 55 = ANY(platform_ids)
  ON CONFLICT DO NOTHING;
INSERT INTO game_extra_platforms (game_id, platform_id, platform_name, added_by, created_at)
  SELECT game_id, 8000001, 'Java ME (J2ME)', added_by, created_at FROM game_extra_platforms WHERE platform_id = 55
  ON CONFLICT DO NOTHING;
DELETE FROM game_extra_platforms WHERE platform_id = 55;
UPDATE game_meta SET platform_ids = array_remove(platform_ids, 55)
    || CASE WHEN 8000001 = ANY(platform_ids) THEN '{}'::int[] ELSE '{8000001}'::int[] END
  WHERE 55 = ANY(platform_ids);
UPDATE user_games SET completed_on = regexp_replace(completed_on, '(^|\n)Legacy Mobile Device(\n|$)', '\1Java ME (J2ME)\2', 'g')
  WHERE completed_on LIKE '%Legacy Mobile Device%';
UPDATE user_collection SET platform = 'Java ME (J2ME)' WHERE platform = 'Legacy Mobile Device';
UPDATE custom_games SET platforms = (
    SELECT coalesce(jsonb_agg(DISTINCT x), '[]'::jsonb) FROM (
      SELECT CASE WHEN (p->>'id')::int = 55 THEN '{"id": 8000001, "name": "Java ME (J2ME)"}'::jsonb ELSE p END AS x
        FROM jsonb_array_elements(platforms) p) q)
  WHERE platforms @> '[{"id": 55}]';

-- 1.0.1: community statistics are computed in the background and kept here
CREATE TABLE IF NOT EXISTS community_stats (
  key  text PRIMARY KEY,
  data jsonb NOT NULL,
  at   timestamptz NOT NULL DEFAULT now()
);

-- 1.0.1: when play time was added, for "My year" (hours per year and the longest game of the year)
CREATE TABLE IF NOT EXISTS playtime_log (
  user_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  igdb_id  integer NOT NULL,
  seconds  bigint NOT NULL,
  at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS playtime_log_user_idx ON playtime_log(user_id, at);
CREATE OR REPLACE FUNCTION svaga_playtime_log() RETURNS trigger AS $$
DECLARE d bigint;
BEGIN
  d := NEW.seconds - CASE WHEN TG_OP = 'UPDATE' THEN OLD.seconds ELSE 0 END;
  IF d > 0 THEN
    INSERT INTO playtime_log (user_id, igdb_id, seconds, at)
    VALUES (NEW.user_id, NEW.igdb_id, d, CASE WHEN TG_OP = 'INSERT' THEN least(NEW.last_played, now()) ELSE now() END);
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS user_playtime_log ON user_playtime;
CREATE TRIGGER user_playtime_log AFTER INSERT OR UPDATE OF seconds ON user_playtime
  FOR EACH ROW EXECUTE FUNCTION svaga_playtime_log();
-- hours entered before the log existed are counted on the day they were last played
INSERT INTO playtime_log (user_id, igdb_id, seconds, at)
  SELECT p.user_id, p.igdb_id, p.seconds, p.last_played FROM user_playtime p
   WHERE NOT EXISTS (SELECT 1 FROM playtime_log l WHERE l.user_id = p.user_id AND l.igdb_id = p.igdb_id);

-- 1.0.1: "remind me when it comes out" on a game page
CREATE TABLE IF NOT EXISTS release_follows (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  game_id    integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, game_id)
);
CREATE INDEX IF NOT EXISTS release_follows_game_idx ON release_follows(game_id);

-- 1.0.1: public web profile (off until the player turns it on; the link is random and can be replaced)
ALTER TABLE users ADD COLUMN IF NOT EXISTS web_public boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS web_slug text;
CREATE UNIQUE INDEX IF NOT EXISTS users_web_slug_idx ON users(web_slug) WHERE web_slug IS NOT NULL;

-- 1.0.1: speedrun.com records per game (cached)
CREATE TABLE IF NOT EXISTS speedrun_cache (
  game_id integer PRIMARY KEY,
  data    jsonb NOT NULL,
  at      timestamptz NOT NULL DEFAULT now()
);

-- 1.0.1: private messages between friends, blocks and reports
CREATE TABLE IF NOT EXISTS messages (
  id         bigserial PRIMARY KEY,
  sender     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body       text NOT NULL DEFAULT '',
  game_id    integer,
  hidden     boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at    timestamptz
);
CREATE INDEX IF NOT EXISTS messages_pair_idx ON messages(sender, recipient, id DESC);
CREATE INDEX IF NOT EXISTS messages_recipient_idx ON messages(recipient, id DESC);
CREATE TABLE IF NOT EXISTS user_blocks (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, blocked_id)
);
CREATE TABLE IF NOT EXISTS message_reports (
  message_id bigint NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  reporter   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason     text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, reporter)
);

-- 1.0.1: moderation queue (reports on comments; reviewed translations; closed message reports)
CREATE TABLE IF NOT EXISTS content_reports (
  id         bigserial PRIMARY KEY,
  kind       text NOT NULL,
  target_id  bigint NOT NULL,
  reporter   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason     text,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  UNIQUE (kind, target_id, reporter)
);
ALTER TABLE message_reports ADD COLUMN IF NOT EXISTS resolved_at timestamptz;
ALTER TABLE ru_translations ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;
UPDATE ru_translations SET reviewed_at = created_at WHERE reviewed_at IS NULL AND created_at < timestamptz '2026-12-03 00:00:00+03';

-- 1.0.1: invite a friend
ALTER TABLE users ADD COLUMN IF NOT EXISTS invite_code text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS invited_by uuid REFERENCES users(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_invite_code_idx ON users(invite_code) WHERE invite_code IS NOT NULL;

-- 1.0.1: games deleted by the creator or a moderator (catalog games are hidden, player-added ones removed)
CREATE TABLE IF NOT EXISTS hidden_games (
  game_id   integer PRIMARY KEY,
  name      text,
  reason    text,
  hidden_by uuid REFERENCES users(id) ON DELETE SET NULL,
  hidden_at timestamptz NOT NULL DEFAULT now()
);

-- 1.0.1: profile SP that is not an achievement (season pass past level 30: every 5000 XP)
CREATE TABLE IF NOT EXISTS sp_bonus (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source     text NOT NULL,
  idx        integer NOT NULL,
  sp         integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, source, idx)
);

-- dates of prediction events set by the Creator (a show's date is announced late)
CREATE TABLE IF NOT EXISTS event_schedule (
  event       text PRIMARY KEY,
  lock_at     timestamptz NOT NULL,
  ceremony_at timestamptz NOT NULL
);

-- signing in on the PC app with a code confirmed on the phone
CREATE TABLE IF NOT EXISTS device_logins (
  code        text PRIMARY KEY,
  poll_hash   text NOT NULL UNIQUE,
  name        text NOT NULL,
  user_id     uuid REFERENCES users(id) ON DELETE CASCADE,
  approved_at timestamptz,
  expires_at  timestamptz NOT NULL
);

-- Telegram: the Mini App account link (also a row in identities) and bot notifications
CREATE TABLE IF NOT EXISTS telegram_links (
  user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tg_id      bigint NOT NULL,
  lang       text NOT NULL DEFAULT 'ru',
  notify     boolean NOT NULL DEFAULT false,
  blocked_at timestamptz
);
CREATE INDEX IF NOT EXISTS telegram_links_tg_idx ON telegram_links(tg_id);

ALTER TABLE news_comment_likes ADD COLUMN IF NOT EXISTS created_at timestamptz;
ALTER TABLE news_comment_likes ALTER COLUMN created_at SET DEFAULT now();
-- 1.0.2: when a friendship was accepted (daily statistics and "My events")
ALTER TABLE friendships ADD COLUMN IF NOT EXISTS accepted_at timestamptz;
CREATE INDEX IF NOT EXISTS comment_likes_user_idx ON comment_likes(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS list_likes_user_idx ON list_likes(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS news_likes_user_idx ON news_likes(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS game_comments_user_idx ON game_comments(user_id, created_at DESC);
-- sign-in on a PC / the web / Svaga Life through Google or VK in the browser: the device code to confirm
ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS device_code text;
ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS ret text;

-- the app's secret for its own sign-in code (a caught svagaarchive:// link alone is useless)
ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS app_challenge text;
ALTER TABLE oauth_codes ADD COLUMN IF NOT EXISTS app_challenge text;

-- days a player opened an app (no content, only the day and which app): returns after 7/30 days for the creator panel
CREATE TABLE IF NOT EXISTS user_days (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day     date NOT NULL,
  app     text NOT NULL,
  PRIMARY KEY (user_id, day, app)
);
CREATE INDEX IF NOT EXISTS user_days_day_idx ON user_days(day);

-- reports and ideas sent from the apps
CREATE TABLE IF NOT EXISTS feedback (
  id         bigserial PRIMARY KEY,
  user_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  app        text NOT NULL,
  version    text,
  device     text,
  kind       text NOT NULL,
  body       text NOT NULL,
  log        text,
  status     text NOT NULL DEFAULT 'new',
  note       text,
  created_at timestamptz NOT NULL DEFAULT now(),
  done_at    timestamptz
);
CREATE INDEX IF NOT EXISTS feedback_status_idx ON feedback(status, created_at DESC);

-- which sections of the apps are opened: a counter per day, app and section, with no player attached
CREATE TABLE IF NOT EXISTS section_views (
  day     date NOT NULL,
  app     text NOT NULL,
  section text NOT NULL,
  n       integer NOT NULL DEFAULT 0,
  PRIMARY KEY (day, app, section)
);

-- e-mail confirmation: a code is sent on registration; accounts made before this was added count as confirmed
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'email_verified_at') THEN
    ALTER TABLE users ADD COLUMN email_verified_at timestamptz;
    UPDATE users SET email_verified_at = created_at;
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS email_confirms (
  user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code_hash  text NOT NULL,
  email      text NOT NULL,
  attempts   integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- «Журнал»: every publication gets the next number (№ 001, № 002…), a category, and long pieces can be split into parts
ALTER TABLE news ADD COLUMN IF NOT EXISTS issue_no integer;
ALTER TABLE news ADD COLUMN IF NOT EXISTS category text;
ALTER TABLE news ADD COLUMN IF NOT EXISTS parts_title text;
ALTER TABLE news ADD COLUMN IF NOT EXISTS part_no integer;
ALTER TABLE news ADD COLUMN IF NOT EXISTS updated_at timestamptz;
UPDATE news n SET issue_no = x.no FROM (SELECT id, row_number() OVER (ORDER BY created_at, id) AS no FROM news) x
 WHERE n.id = x.id AND n.issue_no IS NULL AND NOT EXISTS (SELECT 1 FROM news WHERE issue_no IS NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS news_issue_idx ON news(issue_no);

-- 1.0.3: retro bingo balance — which tasks each player has done, and the Creator's task swaps for a season
ALTER TABLE bingo_progress ADD COLUMN IF NOT EXISTS done_ids text[] NOT NULL DEFAULT '{}';
ALTER TABLE bingo_progress ADD COLUMN IF NOT EXISTS progress jsonb NOT NULL DEFAULT '{}';
CREATE TABLE IF NOT EXISTS bingo_swaps (
  season     text NOT NULL,
  task_id    text NOT NULL,
  with_id    text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (season, task_id)
);

-- 1.0.3: the order of events inside a game world (story order) of a series, set by the Creator
CREATE TABLE IF NOT EXISTS story_orders (
  key_norm   text PRIMARY KEY,
  title      text NOT NULL,
  games      text[] NOT NULL DEFAULT '{}',
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 1.0.3: starter games added by the server itself (so a game the Creator deleted does not come back)
CREATE TABLE IF NOT EXISTS seed_applied (
  key        text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- New Year calendar doors (one row per opened door)
CREATE TABLE IF NOT EXISTS holiday_doors (
  user_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  season    text NOT NULL,
  day       integer NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, season, day)
);

-- Svaga Movies / Books 1.1: points, achievements, quests, quiz, bingo, wheel, cosmetics, New Year calendar
CREATE TABLE IF NOT EXISTS media_bonus (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind    text NOT NULL,
  source  text NOT NULL,
  idx     integer NOT NULL DEFAULT 0,
  sp      integer NOT NULL,
  at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, kind, source, idx)
);
CREATE TABLE IF NOT EXISTS media_days (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind    text NOT NULL,
  day     date NOT NULL,
  PRIMARY KEY (user_id, kind, day)
);
CREATE TABLE IF NOT EXISTS media_flair (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       text NOT NULL,
  frame      text,
  background text,
  badge      text,
  PRIMARY KEY (user_id, kind)
);
CREATE TABLE IF NOT EXISTS media_doors (
  user_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind      text NOT NULL,
  season    text NOT NULL,
  day       integer NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, kind, season, day)
);
CREATE TABLE IF NOT EXISTS media_quiz_days (
  kind      text NOT NULL,
  day       date NOT NULL,
  questions jsonb NOT NULL,
  PRIMARY KEY (kind, day)
);
CREATE TABLE IF NOT EXISTS media_quiz_answers (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind    text NOT NULL,
  day     date NOT NULL,
  idx     integer NOT NULL,
  choice  integer NOT NULL,
  correct boolean NOT NULL,
  PRIMARY KEY (user_id, kind, day, idx)
);
CREATE TABLE IF NOT EXISTS media_wheel (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind    text NOT NULL,
  day     date NOT NULL,
  prize   integer NOT NULL,
  PRIMARY KEY (user_id, kind, day)
);

-- Svaga Movies / Books sign in on their own: which app the browser returns to
ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS app text;

-- Movies / Books: the player's own tags on library entries, and which alerts the phone already got
ALTER TABLE media_library ADD COLUMN IF NOT EXISTS tags jsonb;
CREATE TABLE IF NOT EXISTS media_alerts_sent (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key     text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

-- Movies / Books 1.0: watching or reading together with a friend, pages by day
CREATE TABLE IF NOT EXISTS media_together (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind       text NOT NULL,
  user_a     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, user_a, user_b)
);
CREATE TABLE IF NOT EXISTS media_together_items (
  room_id  uuid NOT NULL REFERENCES media_together(id) ON DELETE CASCADE,
  item_id  text NOT NULL,
  title    text NOT NULL,
  cover    text,
  year     integer,
  added_by uuid NOT NULL,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, item_id)
);
CREATE TABLE IF NOT EXISTS media_together_votes (
  room_id uuid NOT NULL,
  item_id text NOT NULL,
  user_id uuid NOT NULL,
  vote    smallint NOT NULL CHECK (vote IN (-1, 1)),
  PRIMARY KEY (room_id, item_id, user_id),
  FOREIGN KEY (room_id, item_id) REFERENCES media_together_items(room_id, item_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS media_pages (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id text NOT NULL,
  day     date NOT NULL,
  pages   integer NOT NULL,
  PRIMARY KEY (user_id, item_id, day)
);
CREATE TABLE IF NOT EXISTS media_settings (
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        text NOT NULL,
  daily_pages integer,
  PRIMARY KEY (user_id, kind)
);

CREATE TABLE IF NOT EXISTS media_oscar (
  year       int PRIMARY KEY,
  data       jsonb NOT NULL DEFAULT '[]'::jsonb,
  text       text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS media_oscar_picks (
  year     int NOT NULL,
  user_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category text NOT NULL,
  item_id  text NOT NULL,
  PRIMARY KEY (year, user_id, category)
);

-- MAX Mini App: explicit Svaga ID link, independent from Telegram identity.
CREATE TABLE IF NOT EXISTS max_links (
  user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  max_id     text NOT NULL UNIQUE,
  lang       text NOT NULL DEFAULT 'ru',
  created_at timestamptz NOT NULL DEFAULT now()
);
