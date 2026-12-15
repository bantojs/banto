-- Banto 0195_security_hardening_7: 守りの締め直し 7（v0.14.0 のコードとセキュリティの見直し）
-- 前方専用。
--
-- 1. 運営者が積む hooks（enqueue_hook、管理画面の JWT）から、お知らせの受け取り方の印 notice_mail_only（0194）も外す。
--    今までは notice_line_only・line_fallback・fallback_of だけを外していたので、項目 orders のスタッフが order.shipped に
--    notice_mail_only を付けて積むと、LINE の知らせが止まり、お客様が選んだ「LINE だけ」も効かなくなった（積むときのトリガーは印があれば決め直さない）。
-- 2. 支払い方法の手数料（0170）: 0 円の注文の手数料は 0（reservation_payment_fee_check）。Worker は 0 円で手数料 0 と計算するのに、
--    DB は決まりの一律・最初の段の額を求めていたので、KOMOJU に手数料のあるショップでは 100% 引きのクーポンの注文がいつも確定できなかった。
-- 3. 会員のメールアドレスの変更（0166）の記録（変えた後のアドレスを平文で持つ）を、2 日を過ぎたら Cron（member_login_cleanup）で消す。
-- 4. AI 用 API の注文の JSON を組み立てる関数（api_order_json・banto_order_pii）と会員のクーポンの中身（banto_customer_coupon_grants）は、
--    service_role からも直接は呼ばせない（api_* と管理画面の関数の中からだけ。api_tryon_json・api_inquiry_json と同じ）。

create or replace function enqueue_hook(p_shop_id uuid, p_event text, p_payload jsonb)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare v_perm text;
begin
  if p_event is null or p_event !~ '^[a-z_]+\.[a-z_]+$' then
    raise exception 'invalid_event';
  end if;
  if auth.role() is distinct from 'service_role' then
    v_perm := case p_event when 'product.updated' then 'catalog' when 'order.shipped' then 'orders' end;
    if v_perm is null then
      raise exception 'event_not_permitted' using errcode = '42501';
    end if;
    if not banto_shop_perm(p_shop_id, v_perm) then
      raise exception 'shop_not_found' using errcode = '42501';
    end if;
    -- お知らせの受け取り方の印は Banto だけが付ける（運営者の積む知らせで、お客様あてのメール・LINE を止めたり配り直しの枠を取ったりさせない。
    -- 0194 の notice_mail_only も。積むときのトリガーは印がもうあれば決め直さないので、ここで外す）
    p_payload := coalesce(p_payload, '{}'::jsonb) - 'notice_line_only' - 'notice_mail_only' - 'line_fallback' - 'fallback_of';
    -- ペイロードの id は、あるなら uuid の形（大文字でもよい）で、そのショップの行だけ（別のショップの商品・無い注文で受け手を動かさない。
    -- ハイフンの無い形・{…} の形は、受け手が uuid に直して読むと確かめをすり抜けるので受けない）
    if p_payload->>'order_id' is not null and (lower(p_payload->>'order_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        or not exists (select 1 from orders o where o.shop_id = p_shop_id and o.id::text = lower(p_payload->>'order_id'))) then
      raise exception 'invalid_payload' using detail = 'order_id';
    end if;
    if p_payload->>'product_id' is not null and (lower(p_payload->>'product_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        or not exists (select 1 from products p where p.shop_id = p_shop_id and p.id::text = lower(p_payload->>'product_id'))) then
      raise exception 'invalid_payload' using detail = 'product_id';
    end if;
    if p_payload->>'customer_id' is not null and (lower(p_payload->>'customer_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        or not exists (select 1 from customers c where c.shop_id = p_shop_id and c.id::text = lower(p_payload->>'customer_id'))) then
      raise exception 'invalid_payload' using detail = 'customer_id';
    end if;
  end if;
  return banto_enqueue_hook_internal(p_shop_id, p_event, p_payload);
end;
$$;

create or replace function reservation_payment_fee_check(p_reservation_id uuid, p_shop_id uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare v_res reservations%rowtype; v_settings jsonb; v_amount integer; v_fee integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'reservation_payment_fee_check: service_role only' using errcode = '42501';
  end if;
  select * into v_res from reservations where id = p_reservation_id and shop_id = p_shop_id and status = 'pending' for update;
  if not found then raise exception 'reservation_not_found' using detail = p_reservation_id::text; end if;
  if coalesce(v_res.payment_method, '') !~ '^komoju:[a-z_]{1,40}$' then
    raise exception 'amount_mismatch' using detail = 'payment_method';
  end if;
  select settings into v_settings from shops where id = p_shop_id;
  select greatest(0, coalesce(sum((e->>'qty')::integer * (e->>'unit_price_jpy')::integer), 0) + v_res.shipping_jpy - v_res.discount_jpy)
    into v_amount from jsonb_array_elements(v_res.items) e;
  -- 0 円の注文は支払いが無いので手数料も無い（Worker の komojuChoice と同じ。決まりの一律・最初の段の額を求めない）
  v_fee := case when v_amount = 0 then 0 else banto_payment_fee(v_settings, v_res.payment_method, v_amount) end;
  if v_fee is null or v_fee <> v_res.fee_jpy then
    raise exception 'amount_mismatch' using detail = format('payment_fee=%s expected=%s', v_res.fee_jpy, coalesce(v_fee::text, 'unavailable'));
  end if;
  update reservations set fee_checked = true where id = p_reservation_id;
  return v_fee;
end;
$$;
revoke execute on function reservation_payment_fee_check(uuid, uuid) from public, anon, authenticated;
grant execute on function reservation_payment_fee_check(uuid, uuid) to service_role;

create or replace function member_login_cleanup()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare v_n integer; v_m integer; v_h integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'member_login_cleanup: service_role only' using errcode = '42501';
  end if;
  delete from member_login_challenges where created_at < now() - interval '2 days';
  get diagnostics v_n = row_count;
  delete from member_login_failures where created_at < now() - interval '2 days';
  get diagnostics v_m = row_count;
  delete from member_handoffs where created_at < now() - interval '1 day';
  get diagnostics v_h = row_count;
  -- メールアドレスの変更（0166）: 変えた後のアドレスを平文で持つので、回数の制限に要る 1 日を過ぎたら消す
  -- （始めた本人が次に変えるまで残っていた。使われていたアドレスなら、ほかの会員のアドレス）
  delete from member_email_changes where created_at < now() - interval '2 days';
  update customers set legacy_password_hash = null, legacy_password_expires_at = null
   where legacy_password_expires_at is not null and legacy_password_expires_at < now();
  return v_n + v_m + v_h;
end;
$$;
revoke execute on function member_login_cleanup() from public, anon, authenticated;
grant execute on function member_login_cleanup() to service_role;

-- 引数の違う定義（api_order_json は版ごとに引数が増えた）もまとめて
do $$
declare r record;
begin
  for r in select p.oid::regprocedure as fn from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname in ('api_order_json', 'banto_order_pii', 'banto_customer_coupon_grants')
  loop
    execute format('revoke execute on function %s from public, anon, authenticated, service_role', r.fn);
  end loop;
end;
$$;

insert into banto_migrations (version) values ('0195_security_hardening_7');
