-- Atlas — Supabase schema
-- Run this in: Supabase dashboard -> SQL Editor -> New query
-- -------------------------------------------------------------

-- 1. Profiles (one row per user)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text unique not null check (char_length(username) between 2 and 20),
  created_at timestamptz not null default now()
);

-- 2. Scores (one row per completed game)
create table if not exists public.scores (
  id bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  mode text not null,
  difficulty text not null,
  score int not null,
  correct int not null,
  asked int not null,
  best_streak int not null,
  created_at timestamptz not null default now()
);
create index if not exists scores_user_idx on public.scores (user_id, created_at desc);
create index if not exists scores_lb_idx on public.scores (mode, score desc);

-- 3. Row Level Security
alter table public.profiles enable row level security;
alter table public.scores  enable row level security;

-- Profiles: anyone can read (for leaderboard usernames), owner can write.
drop policy if exists "profiles are public" on public.profiles;
create policy "profiles are public"
  on public.profiles for select using (true);

drop policy if exists "users insert own profile" on public.profiles;
create policy "users insert own profile"
  on public.profiles for insert with check (auth.uid() = id);

drop policy if exists "users update own profile" on public.profiles;
create policy "users update own profile"
  on public.profiles for update using (auth.uid() = id);

-- Scores: anyone can read (leaderboard), owner inserts only.
drop policy if exists "scores are public" on public.scores;
create policy "scores are public"
  on public.scores for select using (true);

drop policy if exists "users insert own scores" on public.scores;
create policy "users insert own scores"
  on public.scores for insert with check (auth.uid() = user_id);

-- 4. Convenience view: per-user aggregates
create or replace view public.user_stats as
select
  p.id as user_id,
  p.username,
  count(s.*) as games,
  coalesce(sum(s.correct), 0) as total_correct,
  coalesce(sum(s.asked), 0) as total_asked,
  coalesce(max(s.best_streak), 0) as longest_streak,
  coalesce(max(s.score), 0) as best_score
from public.profiles p
left join public.scores s on s.user_id = p.id
group by p.id, p.username;

grant select on public.user_stats to anon, authenticated;

-- 5. Reminders
-- a) Supabase dashboard -> Authentication -> Providers -> Email
--    If you want instant signup without email confirmation,
--    turn OFF "Confirm email" there.
-- b) The anon key goes in config.js. The service_role key and
--    Postgres password MUST stay server-only. Rotate the password
--    you shared in chat.
