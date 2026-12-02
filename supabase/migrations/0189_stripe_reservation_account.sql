-- 0189: Stripe Connect の決済ページを作ったアカウントを予約に残す（docs/plugins.md「Stripe」）。
--   ショップの接続先を変えた直後に届いた「前のアカウントの通知」でも、その予約の決済ページをそのアカウントで作ったのが Banto なら、
--   ふつうの確定の道を通す（今までは接続先と違えば確定せず返金の道へ進み、同じ通知のもう 1 本が確定と並ぶと、注文と返金の両方が起きえた）。
--   - reservations.stripe_account: 決済ページを作った接続済みアカウント（acct_…）。API キー方式（自分のアカウント）では null
--   - reservation_set_stripe_account: 書くのは service_role だけ。未確定（pending）で、まだ無い予約だけ（あとから付け替えさせない）
--   - reservation_stripe_account: 読むのは service_role だけ（Webhook が接続先と違う通知を受けたときに引く）

alter table reservations add column if not exists stripe_account text
  check (stripe_account is null or stripe_account ~ '^acct_[A-Za-z0-9]{1,100}$');

create or replace function reservation_set_stripe_account(p_reservation_id uuid, p_shop_id uuid, p_account text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare v_n integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'reservation_set_stripe_account: service_role only' using errcode = '42501';
  end if;
  update reservations set stripe_account = p_account
   where id = p_reservation_id and shop_id = p_shop_id and status = 'pending' and stripe_account is null;
  get diagnostics v_n = row_count;
  return v_n > 0;
end;
$$;
revoke execute on function reservation_set_stripe_account(uuid, uuid, text) from public, anon, authenticated;
grant execute on function reservation_set_stripe_account(uuid, uuid, text) to service_role;

create or replace function reservation_stripe_account(p_reservation_id uuid, p_shop_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'reservation_stripe_account: service_role only' using errcode = '42501';
  end if;
  return (select stripe_account from reservations where id = p_reservation_id and shop_id = p_shop_id);
end;
$$;
revoke execute on function reservation_stripe_account(uuid, uuid) from public, anon, authenticated;
grant execute on function reservation_stripe_account(uuid, uuid) to service_role;

insert into banto_migrations (version) values ('0189_stripe_reservation_account');
