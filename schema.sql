-- CorgiWorld — Supabase schema
-- Run this in: Supabase dashboard -> SQL Editor -> New query
-- Re-running is safe (everything uses IF NOT EXISTS / CREATE OR REPLACE / DROP IF EXISTS)
-- -------------------------------------------------------------

-- 1. Profiles (one row per user)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text unique not null check (char_length(username) between 2 and 20),
  avatar   text,                  -- base64 data URL (PNG/JPEG ~<= 80KB after canvas resize)
  is_admin boolean not null default false,
  created_at timestamptz not null default now()
);

-- For existing installs: add columns if upgrading from the old schema.
alter table public.profiles add column if not exists avatar   text;
alter table public.profiles add column if not exists is_admin boolean not null default false;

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

-- Profiles: anyone can read, owner can write (RLS).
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

-- 4. SECURITY HARDENING
-- 4a. Column-level grants: revoke any client-side UPDATE on is_admin.
--     Even though our RLS update policy lets users edit their own row,
--     this column-level revoke means anon/authenticated can't change
--     is_admin even by sneaking it into an UPDATE. Only service_role
--     (used in the SQL editor and server-side admin tasks) can flip it.
revoke update (is_admin) on public.profiles from anon, authenticated;
revoke insert (is_admin) on public.profiles from anon, authenticated;

-- 4b. Defense-in-depth: trigger that rejects is_admin changes if the
--     request didn't come from service_role. Belt + suspenders, since
--     a future PostgREST or grant change could otherwise re-open this.
create or replace function public.protect_admin_flag()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  jwt_role text;
begin
  -- Allow if is_admin didn't change
  if (tg_op = 'INSERT' and new.is_admin is false) then
    return new;
  end if;
  if (tg_op = 'UPDATE' and new.is_admin is not distinct from old.is_admin) then
    return new;
  end if;
  -- Otherwise, only service_role may change it
  begin
    jwt_role := current_setting('request.jwt.claims', true)::json ->> 'role';
  exception when others then
    jwt_role := null;
  end;
  if jwt_role is null or jwt_role = 'service_role' then
    return new;
  end if;
  raise exception 'is_admin can only be set by service_role (run via Supabase SQL editor).' ;
end;
$$;

drop trigger if exists protect_admin_flag on public.profiles;
create trigger protect_admin_flag
  before insert or update on public.profiles
  for each row execute function public.protect_admin_flag();

-- 4c. Limit avatar size at the database level to stop someone from
--     spamming a 5MB base64 string into the column.
alter table public.profiles drop constraint if exists avatar_size;
alter table public.profiles
  add constraint avatar_size check (avatar is null or char_length(avatar) <= 200000);

-- 5. Convenience view: per-user aggregates
-- We DROP first instead of using CREATE OR REPLACE because re-runs that
-- add or reorder columns (e.g. inserting `is_admin`) are otherwise rejected
-- by Postgres with "cannot change name of view column ... to ...".
drop view if exists public.user_stats cascade;
create view public.user_stats as
select
  p.id as user_id,
  p.username,
  p.is_admin,
  count(s.*) as games,
  coalesce(sum(s.correct), 0) as total_correct,
  coalesce(sum(s.asked), 0) as total_asked,
  coalesce(max(s.best_streak), 0) as longest_streak,
  coalesce(max(s.score), 0) as best_score
from public.profiles p
left join public.scores s on s.user_id = p.id
group by p.id, p.username, p.is_admin;

grant select on public.user_stats to anon, authenticated;

-- 6. ADMIN PROMOTION
-- Run this ONCE, after the user above has signed up at least once.
-- It uses auth.users to find the right id by email, so you don't need
-- to copy-paste a UUID by hand.
update public.profiles
   set is_admin = true
 where id in (
   select id from auth.users where lower(email) = lower('17kshv@gmail.com')
 );

-- 7. Reminders
-- a) Supabase dashboard -> Authentication -> Providers -> Email
--    Turn OFF "Confirm email" if you want instant signup.
-- b) The anon key goes in config.js. The service_role key and the
--    Postgres password MUST stay server-only.
-- c) Re-run this whole file any time you add new admin emails or
--    bump the schema. It's idempotent.
