-- ExploStory Panel (panel/): Admin, Guru and Ibu Bapa.
-- Run once in Supabase > SQL Editor, AFTER schema.sql, multiplayer.sql,
-- leaderboard.sql, patch_kempen.sql and patch_penilaian.sql.
-- NOT tested against a live project yet.
--
-- 1. Security: a player can no longer change their own role (before this, any
--    signed-in student could PATCH profiles.role = 'admin').
-- 2. Roles: student, teacher (needs admin approval), parent, admin.
-- 3. Classes (teacher code -> students join in the game) and parent links
--    (the child makes a one-time code in the game -> parent enters it).
-- 4. Admin functions: every one checks is_admin() and writes admin_log.
--
-- Make yourself admin (run on its own, in the SQL Editor):
--   update public.profiles set role = 'admin', approved = true where username = '<your username>';

-- ================================================================ roles
alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles add constraint profiles_role_check
  check (role in ('student', 'teacher', 'parent', 'admin'));
alter table public.profiles add column if not exists approved boolean not null default true;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where user_id = auth.uid() and role = 'admin');
$$;

-- a teacher counts only once an admin approved them
create or replace function public.is_teacher() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where user_id = auth.uid()
    and (role = 'admin' or (role = 'teacher' and approved)));
$$;

-- role, approved and user_id change only through an admin (or the SQL Editor,
-- where auth.uid() is null)
create or replace function public._guard_profile() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if (new.role is distinct from old.role
      or new.approved is distinct from old.approved
      or new.user_id is distinct from old.user_id)
     and auth.uid() is not null and not public.is_admin() then
    raise exception 'role change not allowed';
  end if;
  return new;
end $$;

drop trigger if exists profiles_guard on public.profiles;
create trigger profiles_guard before update on public.profiles
  for each row execute function public._guard_profile();

-- sign-up: teacher waits for approval, parent is a parent, anything else is a
-- student; nobody signs up as admin
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare r text;
begin
  r := case new.raw_user_meta_data->>'role'
         when 'teacher' then 'teacher'
         when 'parent'  then 'parent'
         else 'student' end;
  insert into public.profiles (user_id, username, role, approved, avatar)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'username', split_part(new.email, '@', 1)),
    r,
    r <> 'teacher',
    coalesce(new.raw_user_meta_data->>'avatar', 'pelajar_1')
  )
  on conflict (user_id) do nothing;
  return new;
end $$;

-- teachers no longer read every student: only their class, through the functions below
drop policy if exists "progress teacher read" on public.player_progress;
drop policy if exists "mastery teacher read"  on public.syllabus_mastery;
drop policy if exists "claims teacher read"   on public.campaign_claims;

-- ================================================================ KSSM topics for Bab 2
-- (the game sends t4_b<bab>_<zone>; Bab 2 rows failed the foreign key before)
insert into public.kssm_topics (topic_id, topic_name) values
  ('t4_b2_2_1', 'Maksud Nasionalisme'),
  ('t4_b2_2_2', 'Perkembangan Idea Nasionalisme di Barat'),
  ('t4_b2_2_3', 'Perkembangan Nasionalisme di Asia'),
  ('t4_b2_2_4', 'Perkembangan Nasionalisme di Asia Tenggara'),
  ('t4_b2_2_5', 'Kesedaran Nasionalisme di Negara Kita'),
  ('t4_b2_2_6', 'Faktor Kemunculan Gerakan Nasionalisme'),
  ('t4_b2_2_7', 'Perkembangan Nasionalisme'),
  ('t4_b2_2_8', 'Kesan Perkembangan Nasionalisme')
on conflict do nothing;

-- ================================================================ tables
create table if not exists public.classes (
  class_id   bigint generated always as identity primary key,
  teacher_id uuid not null references auth.users (id) on delete cascade,
  name       text not null check (char_length(name) between 1 and 40),
  code       text not null unique,
  created_at timestamptz not null default now()
);

create table if not exists public.class_members (
  class_id   bigint not null references public.classes (class_id) on delete cascade,
  student_id uuid not null references auth.users (id) on delete cascade,
  joined_at  timestamptz not null default now(),
  primary key (class_id, student_id)
);

create table if not exists public.parent_links (
  parent_id  uuid not null references auth.users (id) on delete cascade,
  student_id uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (parent_id, student_id)
);

-- one live code per child, used once, 24 hours
create table if not exists public.parent_codes (
  student_id uuid primary key references auth.users (id) on delete cascade,
  code       text not null unique,
  expires_at timestamptz not null
);

create table if not exists public.admin_log (
  id       bigint generated always as identity primary key,
  admin_id uuid references auth.users (id) on delete set null,
  action   text not null,
  target   uuid,              -- no foreign key: the row stays after a delete
  detail   jsonb,
  at       timestamptz not null default now()
);

-- no direct access: only through the functions below
alter table public.classes       enable row level security;
alter table public.class_members enable row level security;
alter table public.parent_links  enable row level security;
alter table public.parent_codes  enable row level security;
alter table public.admin_log     enable row level security;

-- ================================================================ helpers
create or replace function public._my_role() returns text
language sql stable security definer set search_path = public as $$
  select coalesce((select case when role = 'teacher' and not approved then 'pending' else role end
                     from profiles where user_id = auth.uid()), '');
$$;

-- what a teacher or parent sees of one student (no hint log, map, e-mail...)
create or replace function public._student_brief(p_uid uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'user_id',       p.user_id,
    'username',      p.username,
    'display_name',  coalesce(nullif(p.display_name, ''), p.username),
    'skin',          p.skin,
    'negeri',        p.negeri,
    'level',         coalesce(pp.current_level, 1),
    'exp',           coalesce(pp.total_exp, 0),
    'coins',         coalesce(pp.total_coins, 0),
    'updated_at',    pp.updated_at,
    'chapters_done', coalesce(pp.save_data->'chapters_done', '[]'::jsonb),
    'zones',         coalesce(pp.save_data->'zones', '{}'::jsonb),
    'ujian',         coalesce(pp.save_data->'ujian', '[]'::jsonb),
    'battle',        coalesce(pp.save_data->'battle', '{}'::jsonb),
    'warisan',       coalesce(pp.save_data->'warisan', '{}'::jsonb),
    'artifacts',     coalesce(jsonb_array_length(case when jsonb_typeof(pp.save_data->'artifacts') = 'array'
                                                      then pp.save_data->'artifacts' end), 0))
  from profiles p left join player_progress pp on pp.user_id = p.user_id
  where p.user_id = p_uid;
$$;

create or replace function public._admin_log(p_action text, p_target uuid, p_detail jsonb default null) returns void
language sql security definer set search_path = public as $$
  insert into admin_log (admin_id, action, target, detail) values (auth.uid(), p_action, p_target, p_detail);
$$;

-- who am I (the panel decides which view to show)
create or replace function public.panel_me() returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('user_id', user_id, 'username', username, 'role', _my_role(),
                            'display_name', coalesce(nullif(display_name, ''), username))
  from profiles where user_id = auth.uid();
$$;

-- ================================================================ classes (Guru)
-- {status: ok|signin|notteacher, class_id, code}
create or replace function public.create_class(p_name text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c text; id bigint;
begin
  if auth.uid() is null then return jsonb_build_object('status', 'signin'); end if;
  if not is_teacher() then return jsonb_build_object('status', 'notteacher'); end if;
  if char_length(trim(coalesce(p_name, ''))) = 0 then return jsonb_build_object('status', 'short'); end if;
  loop
    c := _rand_digits(6);
    begin
      insert into classes (teacher_id, name, code) values (auth.uid(), left(trim(p_name), 40), c)
        returning class_id into id;
      exit;
    exception when unique_violation then null;
    end;
  end loop;
  return jsonb_build_object('status', 'ok', 'class_id', id, 'code', c);
end $$;

create or replace function public.delete_class(p_class_id bigint) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  delete from classes where class_id = p_class_id and (teacher_id = auth.uid() or is_admin());
  if found and is_admin() then perform _admin_log('delete_class', null, jsonb_build_object('class_id', p_class_id)); end if;
  return found;
end $$;

-- the teacher's classes (an admin passes p_all to see everyone's)
create or replace function public.teacher_classes(p_all boolean default false) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'class_id', c.class_id, 'name', c.name, 'code', c.code, 'created_at', c.created_at,
           'teacher', t.username,
           'members', (select count(*) from class_members m where m.class_id = c.class_id))
           order by c.created_at desc), '[]'::jsonb)
  from classes c join profiles t on t.user_id = c.teacher_id
  where (c.teacher_id = auth.uid() and is_teacher()) or (p_all and is_admin());
$$;

create or replace function public.class_students(p_class_id bigint) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(_student_brief(m.student_id) || jsonb_build_object('joined_at', m.joined_at)
                            order by m.joined_at), '[]'::jsonb)
  from class_members m join classes c on c.class_id = m.class_id
  where m.class_id = p_class_id and ((c.teacher_id = auth.uid() and is_teacher()) or is_admin());
$$;

create or replace function public.remove_student(p_class_id bigint, p_student uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  delete from class_members m using classes c
   where c.class_id = m.class_id and m.class_id = p_class_id and m.student_id = p_student
     and ((c.teacher_id = auth.uid() and is_teacher()) or is_admin());
  return found;
end $$;

-- game: Sertai Kelas. {status: ok|already|notfound|signin|notstudent, name}
create or replace function public.join_class(p_code text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c record;
begin
  if auth.uid() is null then return jsonb_build_object('status', 'signin'); end if;
  if _my_role() <> 'student' then return jsonb_build_object('status', 'notstudent'); end if;
  select * into c from classes where code = trim(p_code);
  if not found then return jsonb_build_object('status', 'notfound'); end if;
  insert into class_members (class_id, student_id) values (c.class_id, auth.uid()) on conflict do nothing;
  if not found then return jsonb_build_object('status', 'already', 'name', c.name); end if;
  return jsonb_build_object('status', 'ok', 'name', c.name);
end $$;

-- game: the classes I am in
create or replace function public.my_classes() returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('class_id', c.class_id, 'name', c.name, 'teacher', t.username)
                            order by m.joined_at), '[]'::jsonb)
  from class_members m join classes c on c.class_id = m.class_id join profiles t on t.user_id = c.teacher_id
  where m.student_id = auth.uid();
$$;

create or replace function public.leave_class(p_class_id bigint) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  delete from class_members where class_id = p_class_id and student_id = auth.uid();
  return found;
end $$;

-- ================================================================ parents (Ibu Bapa)
-- game: Kod Ibu Bapa. {status: ok|signin|notstudent, code, expires_at}
create or replace function public.make_parent_code() returns jsonb
language plpgsql security definer set search_path = public as $$
declare c text; e timestamptz := now() + interval '24 hours';
begin
  if auth.uid() is null then return jsonb_build_object('status', 'signin'); end if;
  if _my_role() <> 'student' then return jsonb_build_object('status', 'notstudent'); end if;
  delete from parent_codes where student_id = auth.uid() or expires_at < now();
  loop
    c := _rand_digits(6);
    begin
      insert into parent_codes (student_id, code, expires_at) values (auth.uid(), c, e);
      exit;
    exception when unique_violation then null;
    end;
  end loop;
  return jsonb_build_object('status', 'ok', 'code', c, 'expires_at', e);
end $$;

-- panel: {status: ok|already|invalid|notparent|signin, name}
create or replace function public.link_child(p_code text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare s uuid; nm text;
begin
  if auth.uid() is null then return jsonb_build_object('status', 'signin'); end if;
  if _my_role() not in ('parent', 'admin') then return jsonb_build_object('status', 'notparent'); end if;
  select student_id into s from parent_codes where code = trim(p_code) and expires_at > now();
  if s is null then return jsonb_build_object('status', 'invalid'); end if;
  delete from parent_codes where student_id = s;   -- one use only
  select coalesce(nullif(display_name, ''), username) into nm from profiles where user_id = s;
  insert into parent_links (parent_id, student_id) values (auth.uid(), s) on conflict do nothing;
  if not found then return jsonb_build_object('status', 'already', 'name', nm); end if;
  return jsonb_build_object('status', 'ok', 'name', nm);
end $$;

create or replace function public.my_children() returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(_student_brief(l.student_id) order by l.created_at), '[]'::jsonb)
  from parent_links l where l.parent_id = auth.uid();
$$;

create or replace function public.unlink_child(p_student uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  delete from parent_links where parent_id = auth.uid() and student_id = p_student;
  return found;
end $$;

-- ================================================================ admin: read
create or replace function public.admin_summary() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r jsonb;
begin
  if not is_admin() then raise exception 'admin only'; end if;
  select jsonb_build_object(
    'total',      (select count(*) from profiles),
    'students',   (select count(*) from profiles where role = 'student'),
    'teachers',   (select count(*) from profiles where role = 'teacher' and approved),
    'pending',    (select count(*) from profiles where role = 'teacher' and not approved),
    'parents',    (select count(*) from profiles where role = 'parent'),
    'admins',     (select count(*) from profiles where role = 'admin'),
    'new_7d',     (select count(*) from profiles where created_at > now() - interval '7 days'),
    'confirmed',  (select count(*) from auth.users where email_confirmed_at is not null),
    'banned',     (select count(*) from auth.users where banned_until > now()),
    'active_7d',  (select count(*) from player_progress where updated_at > now() - interval '7 days'),
    'avg_level',  (select round(avg(current_level), 1) from player_progress),
    'bab1_done',  (select count(*) from player_progress where save_data->'chapters_done' @> '[1]'),
    'bab2_done',  (select count(*) from player_progress where save_data->'chapters_done' @> '[2]'),
    'classes',    (select count(*) from classes),
    'links',      (select count(*) from parent_links),
    'signups',    (select coalesce(jsonb_agg(jsonb_build_object('day', d::date, 'n',
                     (select count(*) from profiles p where p.created_at::date = d::date)) order by d), '[]'::jsonb)
                   from generate_series(current_date - 29, current_date, interval '1 day') d)
  ) into r;
  return r;
end $$;

-- {total, rows}; p_role '' = all
create or replace function public.admin_accounts(p_search text default '', p_role text default '',
                                                 p_limit int default 50, p_offset int default 0) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r jsonb; q text := '%' || lower(coalesce(p_search, '')) || '%';
begin
  if not is_admin() then raise exception 'admin only'; end if;
  with a as (
    select p.user_id, p.username, coalesce(nullif(p.display_name, ''), p.username) display_name,
           p.role, p.approved, p.negeri, p.created_at,
           u.email, u.email_confirmed_at is not null confirmed, u.last_sign_in_at,
           coalesce(u.banned_until > now(), false) banned,
           coalesce(pp.current_level, 1) level, coalesce(pp.total_exp, 0) exp,
           coalesce(pp.total_coins, 0) coins, pp.updated_at,
           coalesce(jsonb_array_length(case when jsonb_typeof(pp.save_data->'chapters_done') = 'array'
                                            then pp.save_data->'chapters_done' end), 0) chapters,
           (select count(*) from jsonb_each(case when jsonb_typeof(pp.save_data->'zones') = 'object'
                                                 then pp.save_data->'zones' else '{}'::jsonb end) z
             where z.value->>'done' = 'true') zones_done
    from profiles p
    join auth.users u on u.id = p.user_id
    left join player_progress pp on pp.user_id = p.user_id
    where (coalesce(p_role, '') = '' or p.role = p_role
           or (p_role = 'pending' and p.role = 'teacher' and not p.approved))
      and (lower(p.username) like q or lower(coalesce(u.email, '')) like q
           or lower(coalesce(p.display_name, '')) like q or lower(coalesce(p.player_code, '')) like q)
  )
  select jsonb_build_object(
    'total', (select count(*) from a),
    'rows',  coalesce((select jsonb_agg(to_jsonb(x)) from
               (select * from a order by created_at desc
                limit least(greatest(p_limit, 1), 500) offset greatest(p_offset, 0)) x), '[]'::jsonb))
  into r;
  return r;
end $$;

create or replace function public.admin_student(p_uid uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r jsonb;
begin
  if not is_admin() then raise exception 'admin only'; end if;
  select jsonb_build_object(
    'profile',  to_jsonb(p) - 'user_id',
    'email',    u.email, 'confirmed', u.email_confirmed_at is not null,
    'created_at', u.created_at, 'last_sign_in_at', u.last_sign_in_at,
    'banned_until', u.banned_until,
    'progress', jsonb_build_object('level', pp.current_level, 'exp', pp.total_exp,
                                   'coins', pp.total_coins, 'updated_at', pp.updated_at),
    'save',     pp.save_data,
    'mastery',  (select coalesce(jsonb_agg(jsonb_build_object('topic', m.topic_id, 'name', t.topic_name,
                   'correct', m.correct_answers, 'wrong', m.incorrect_answers,
                   'pct', round(m.mastery_percentage::numeric, 1)) order by m.topic_id), '[]'::jsonb)
                 from syllabus_mastery m join kssm_topics t on t.topic_id = m.topic_id where m.user_id = p_uid),
    'classes',  (select coalesce(jsonb_agg(jsonb_build_object('class_id', c.class_id, 'name', c.name,
                   'teacher', t.username)), '[]'::jsonb)
                 from class_members cm join classes c on c.class_id = cm.class_id
                 join profiles t on t.user_id = c.teacher_id where cm.student_id = p_uid),
    'own_classes', (select coalesce(jsonb_agg(jsonb_build_object('class_id', c.class_id, 'name', c.name,
                   'code', c.code)), '[]'::jsonb) from classes c where c.teacher_id = p_uid),
    'parents',  (select coalesce(jsonb_agg(jsonb_build_object('user_id', l.parent_id, 'username', pa.username)), '[]'::jsonb)
                 from parent_links l join profiles pa on pa.user_id = l.parent_id where l.student_id = p_uid),
    'children', (select coalesce(jsonb_agg(jsonb_build_object('user_id', l.student_id, 'username', ch.username)), '[]'::jsonb)
                 from parent_links l join profiles ch on ch.user_id = l.student_id where l.parent_id = p_uid),
    'kempen',   (select coalesce(jsonb_agg(jsonb_build_object('kind', k.kind, 'stars', k.stars,
                   'comment', k.comment, 'at', k.created_at)), '[]'::jsonb)
                 from campaign_claims k where k.user_id = p_uid))
  into r
  from profiles p join auth.users u on u.id = p.user_id
  left join player_progress pp on pp.user_id = p.user_id
  where p.user_id = p_uid;
  return r;
end $$;

create or replace function public.admin_parent_links() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not is_admin() then raise exception 'admin only'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('parent_id', l.parent_id, 'parent', pa.username,
            'student_id', l.student_id, 'student', st.username, 'created_at', l.created_at)
            order by l.created_at desc), '[]'::jsonb)
          from parent_links l join profiles pa on pa.user_id = l.parent_id
          join profiles st on st.user_id = l.student_id);
end $$;

create or replace function public.admin_feedback(p_limit int default 200) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not is_admin() then raise exception 'admin only'; end if;
  return jsonb_build_object(
    'ratings', (select coalesce(jsonb_agg(to_jsonb(r) order by r.created_at desc), '[]'::jsonb)
                from (select * from game_ratings order by created_at desc limit p_limit) r),
    'kempen',  (select coalesce(jsonb_agg(jsonb_build_object('username', p.username, 'email', u.email,
                  'kind', k.kind, 'stars', k.stars, 'comment', k.comment, 'at', k.created_at)
                  order by k.created_at desc), '[]'::jsonb)
                from (select * from campaign_claims order by created_at desc limit p_limit) k
                join auth.users u on u.id = k.user_id left join profiles p on p.user_id = k.user_id));
end $$;

create or replace function public.admin_log_list(p_limit int default 200) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not is_admin() then raise exception 'admin only'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('at', l.at, 'admin', a.username, 'action', l.action,
            'target', coalesce(t.username, l.target::text), 'detail', l.detail) order by l.at desc), '[]'::jsonb)
          from (select * from admin_log order by at desc limit p_limit) l
          left join profiles a on a.user_id = l.admin_id
          left join profiles t on t.user_id = l.target);
end $$;

-- ================================================================ admin: change
create or replace function public.admin_set_role(p_uid uuid, p_role text) returns void
language plpgsql security definer set search_path = public as $$
declare old text;
begin
  if not is_admin() then raise exception 'admin only'; end if;
  if p_uid = auth.uid() then raise exception 'not on yourself'; end if;
  if p_role not in ('student', 'teacher', 'parent', 'admin') then raise exception 'bad role'; end if;
  select role into old from profiles where user_id = p_uid;
  update profiles set role = p_role, approved = true where user_id = p_uid;
  perform _admin_log('set_role', p_uid, jsonb_build_object('from', old, 'to', p_role));
end $$;

create or replace function public.admin_approve_teacher(p_uid uuid, p_ok boolean default true) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then raise exception 'admin only'; end if;
  if p_ok then
    update profiles set approved = true where user_id = p_uid and role = 'teacher';
  else  -- rejected: the account stays, as a parent-free plain student
    update profiles set role = 'student', approved = true where user_id = p_uid and role = 'teacher';
  end if;
  perform _admin_log(case when p_ok then 'approve_teacher' else 'reject_teacher' end, p_uid);
end $$;

-- the game keeps whichever save has the newer saved_at, so an admin change
-- stamps now(); it wins the next time the student logs in
create or replace function public.admin_reset_progress(p_uid uuid) returns void
language plpgsql security definer set search_path = public as $$
declare s jsonb;
begin
  if not is_admin() then raise exception 'admin only'; end if;
  select save_data into s from player_progress where user_id = p_uid;
  update player_progress set current_level = 1, total_coins = 0, total_exp = 0, updated_at = now(),
    save_data = jsonb_build_object(
      'version', 1, 'profile', coalesce(s->'profile', '{}'::jsonb),
      'level', 1, 'exp', 0, 'coins', 0, 'prolog_done', false,
      'zones', '{}'::jsonb, 'chapters_done', '[]'::jsonb, 'artifacts', '[]'::jsonb,
      'figures', '[]'::jsonb, 'hint_log', '{}'::jsonb, 'seen', '[]'::jsonb, 'map_pos', '[]'::jsonb,
      'reflection', '', 'player_id', coalesce(s->'player_id', '""'::jsonb),
      'skins_owned', '["sekolah", "melayu"]'::jsonb, 'skin', 'sekolah',
      'battle', '{"played": 0, "wins": 0}'::jsonb, 'ujian', '[]'::jsonb, 'warisan', '{}'::jsonb,
      'saved_at', extract(epoch from now()))
  where user_id = p_uid;
  delete from syllabus_mastery where user_id = p_uid;
  update profiles set total_exp = 0, wins = 0 where user_id = p_uid;
  perform _admin_log('reset_progress', p_uid);
end $$;

create or replace function public.admin_edit_progress(p_uid uuid, p_coins int, p_exp int) returns void
language plpgsql security definer set search_path = public as $$
declare old jsonb;
begin
  if not is_admin() then raise exception 'admin only'; end if;
  select jsonb_build_object('coins', total_coins, 'exp', total_exp) into old from player_progress where user_id = p_uid;
  -- the game works the level out from exp when it loads the save
  update player_progress set
    total_coins = greatest(p_coins, 0), total_exp = greatest(p_exp, 0), updated_at = now(),
    save_data = coalesce(save_data, '{}'::jsonb)
      || jsonb_build_object('coins', greatest(p_coins, 0), 'exp', greatest(p_exp, 0),
                            'saved_at', extract(epoch from now()))
  where user_id = p_uid;
  update profiles set total_exp = greatest(p_exp, 0) where user_id = p_uid;
  perform _admin_log('edit_progress', p_uid, jsonb_build_object('from', old, 'coins', p_coins, 'exp', p_exp));
end $$;

-- p_days null or 0 = unban
create or replace function public.admin_ban(p_uid uuid, p_days int) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then raise exception 'admin only'; end if;
  if p_uid = auth.uid() then raise exception 'not on yourself'; end if;
  if coalesce(p_days, 0) <= 0 then
    update auth.users set banned_until = null where id = p_uid;
    perform _admin_log('unban', p_uid);
  else
    update auth.users set banned_until = now() + make_interval(days => p_days) where id = p_uid;
    delete from auth.sessions where user_id = p_uid;   -- signs them out everywhere
    perform _admin_log('ban', p_uid, jsonb_build_object('days', p_days));
  end if;
end $$;

-- removes the account and everything that hangs off it (on delete cascade)
create or replace function public.admin_delete(p_uid uuid) returns void
language plpgsql security definer set search_path = public as $$
declare nm text;
begin
  if not is_admin() then raise exception 'admin only'; end if;
  if p_uid = auth.uid() then raise exception 'not on yourself'; end if;
  select username into nm from profiles where user_id = p_uid;
  perform _admin_log('delete', p_uid, jsonb_build_object('username', nm));
  delete from auth.users where id = p_uid;
end $$;

-- ================================================================ grants
-- the helpers stay private
revoke execute on function public._student_brief(uuid) from public, anon, authenticated;
revoke execute on function public._admin_log(text, uuid, jsonb) from public, anon, authenticated;
revoke execute on function public._guard_profile() from public, anon, authenticated;
