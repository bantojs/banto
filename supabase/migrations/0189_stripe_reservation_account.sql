-- 0189: Stripe Connect の決済ページ（Checkout Session）と、それを作ったアカウントを予約に残す（docs/upgrade.md「変更ごとの注意」）。
--   ショップの接続先を変えた直後に届いた「前のアカウントの通知」でも、Banto がその予約のために作った決済ページの通知なら、
--   ふつうの確定の道を通す（今までは接続先と違えば確定せず返金の道へ進み、同じ通知のもう 1 本が確定と並ぶと、注文と返金の両方が起きえた）。
--   アカウントだけでなく決済ページの ID も合わせる: 前のアカウントの持ち主が自分で作った決済ページ（metadata を真似たもの）では確定させない。
--   - reservations.stripe_account / stripe_session: 決済ページを作った接続済みアカウント（acct_…）と決済ページの ID（cs_…）。
--     API キー方式（自分のアカウント）では null
--   - reservation_set_stripe_session: 書くのは service_role だけ。未確定（pending）で、まだ無い予約だけ（あとから付け替えさせない）
--   - reservation_stripe_session: 読むのは service_role だけ（Webhook が接続先と違う通知を受けたときに引く）

alter table reservations add column if not exists stripe_account text
  check (stripe_account is null or stripe_account ~ '^acct_[A-Za-z0-9]{1,100}$');
alter table reservations add column if not exists stripe_session text
  check (stripe_session is null or stripe_session ~ '^cs_[A-Za-z0-9_]{1,200}$');

create or replace function reservation_set_stripe_session(p_reservation_id uuid, p_shop_id uuid, p_account text, p_session text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare v_n integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'reservation_set_stripe_session: service_role only' using errcode = '42501';
  end if;
  if p_account is null or p_session is null then
    raise exception 'invalid_stripe_session' using errcode = '22023';
  end if;
  update reservations set stripe_account = p_account, stripe_session = p_session
   where id = p_reservation_id and shop_id = p_shop_id and status = 'pending' and stripe_account is null and stripe_session is null;
  get diagnostics v_n = row_count;
  return v_n > 0;
end;
$$;
revoke execute on function reservation_set_stripe_session(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function reservation_set_stripe_session(uuid, uuid, text, text) to service_role;

-- 予約の決済ページとアカウント（{account, session}。無ければ null）
create or replace function reservation_stripe_session(p_reservation_id uuid, p_shop_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare v_r reservations%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'reservation_stripe_session: service_role only' using errcode = '42501';
  end if;
  select * into v_r from reservations where id = p_reservation_id and shop_id = p_shop_id;
  if not found or v_r.stripe_account is null or v_r.stripe_session is null then
    return null;
  end if;
  return jsonb_build_object('account', v_r.stripe_account, 'session', v_r.stripe_session);
end;
$$;
revoke execute on function reservation_stripe_session(uuid, uuid) from public, anon, authenticated;
grant execute on function reservation_stripe_session(uuid, uuid) to service_role;

insert into banto_migrations (version) values ('0189_stripe_reservation_account');
