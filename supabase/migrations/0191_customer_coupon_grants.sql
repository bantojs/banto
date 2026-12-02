-- 0191: 会員ごとの発行済みのクーポン（メンテナの決定 2026-12-02、docs/coupons.md「会員のクーポンを見る」）。
--   運営者が会員の詳細で「この人がどのクーポンを持っていて、使ったか」を見る。AI 用 API からも同じ中身を読む。
--   - 索引 coupon_grants_customer_all: 会員ごとに状態を問わず新しい順（0019 の索引は使えるものだけ）
--   - banto_customer_coupon_grants: 中身（新しい順・キーセット）。表示の状態は member_coupons（会員のマイクーポン）と同じ基準で決める:
--       available / held / used / revoked に加えて、使える状態のままでも期限を過ぎたものは expired、キャンペーンが止まっていれば inactive
--   - customer_coupon_grants: 管理画面（項目 customers。注文の番号は項目 orders もある人だけ）
--   - api_customer_coupons: AI 用 API（coupons:read。モジュールが ON のショップだけ。注文は orders:read もあるときだけ）
--   書き込みは増やさない（取り消しは今までの coupon_grant_revoke / api_coupon_grant_revoke、項目 marketing / coupons:write）

create index if not exists coupon_grants_customer_all on coupon_grants (shop_id, customer_id, created_at desc, id desc) where customer_id is not null;

create or replace function banto_customer_coupon_grants(p_shop_id uuid, p_customer_id uuid, p_limit integer, p_before jsonb, p_orders boolean)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 100);
  v_at timestamptz;
  v_id uuid;
  v_rows jsonb;
  v_next jsonb;
begin
  if p_before is not null then
    begin
      v_at := (p_before->>'created_at')::timestamptz;
      v_id := (p_before->>'id')::uuid;
    exception when others then
      raise exception 'invalid_cursor' using errcode = '22023';
    end;
    if v_at is null or v_id is null then raise exception 'invalid_cursor' using errcode = '22023'; end if;
  end if;
  select coalesce(jsonb_agg(r order by ord), '[]'::jsonb) into v_rows
    from (
      select row_number() over (order by g.created_at desc, g.id desc) as ord,
             jsonb_build_object(
               'id', g.id, 'code', g.code, 'status', g.status,
               'state', case
                 when g.status <> 'available' then g.status
                 when not c.active then 'inactive'
                 when (g.expires_at is not null and g.expires_at <= now()) or (c.ends_at is not null and c.ends_at <= now()) then 'expired'
                 else 'available' end,
               'campaign', jsonb_build_object('id', c.id, 'name', c.name, 'kind', c.kind, 'value', c.value, 'active', c.active),
               'expires_at', coalesce(g.expires_at, c.ends_at),
               'created_at', g.created_at, 'used_at', g.used_at,
               'order', case when p_orders and g.status in ('held', 'used') then
                 (select jsonb_build_object('id', o.id, 'number', o.number) from orders o
                   where o.shop_id = p_shop_id and o.reservation_id = g.reservation_id and g.reservation_id is not null) end
             ) as r
        from coupon_grants g join coupon_campaigns c on c.id = g.campaign_id
       where g.shop_id = p_shop_id and g.customer_id = p_customer_id
         and (v_at is null or (g.created_at, g.id) < (v_at, v_id))
       order by g.created_at desc, g.id desc
       limit v_limit + 1) t;
  if jsonb_array_length(v_rows) > v_limit then
    v_rows := v_rows - v_limit;
    v_next := jsonb_build_object('created_at', v_rows->(v_limit - 1)->'created_at', 'id', v_rows->(v_limit - 1)->'id');
  end if;
  return jsonb_build_object('items', v_rows, 'next', v_next);
end;
$$;
revoke execute on function banto_customer_coupon_grants(uuid, uuid, integer, jsonb, boolean) from public, anon, authenticated;

-- 管理画面: 会員の詳細（項目 customers。ほかのショップの会員・無い会員は空）
create or replace function customer_coupon_grants(p_shop_id uuid, p_customer_id uuid, p_limit integer default 50, p_before jsonb default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not banto_shop_perm(p_shop_id, 'customers') then raise exception 'shop_not_found' using errcode = '42501'; end if;
  return banto_customer_coupon_grants(p_shop_id, p_customer_id, p_limit, p_before, banto_shop_perm(p_shop_id, 'orders'));
end;
$$;
revoke execute on function customer_coupon_grants(uuid, uuid, integer, jsonb) from public, anon;
grant execute on function customer_coupon_grants(uuid, uuid, integer, jsonb) to authenticated;

-- AI 用 API: GET /api/v1/customers/{id}/coupons（coupons:read。会員が無ければ not_found）
create or replace function api_customer_coupons(p_token_hash text, p_customer_id uuid, p_limit integer default 50, p_before jsonb default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare v_tok api_tokens;
begin
  v_tok := banto_api_coupons_require(p_token_hash, 'coupons:read');
  if not exists (select 1 from customers where shop_id = v_tok.shop_id and id = p_customer_id) then raise exception 'not_found'; end if;
  return banto_customer_coupon_grants(v_tok.shop_id, p_customer_id, p_limit, p_before, 'orders:read' = any(v_tok.scopes));
end;
$$;
revoke execute on function api_customer_coupons(text, uuid, integer, jsonb) from public, anon, authenticated;
grant execute on function api_customer_coupons(text, uuid, integer, jsonb) to service_role;

insert into banto_migrations (version) values ('0191_customer_coupon_grants');
