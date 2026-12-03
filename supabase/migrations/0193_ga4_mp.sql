-- 0193: GA4 の購入をサーバーから送る（Measurement Protocol。同梱モジュール ga4、メンテナの決定 2026-12-03、docs/ga4.md）。
--   ブラウザの完了画面だけで送ると、後で払うコンビニ払い・銀行振込や、決済の後に戻らなかったお客様の購入が GA4 に入らない。
--   注文が確定したとき（hooks の order.created）に同梱の受け手（src/modules/ga4/mp.ts）がサーバーから purchase を、
--   取り消し（order.cancelled）で refund を送る。
--
--   1. API シークレット（GA4 のデータストリームごと = ショップごと）は shop_secret_boxes に暗号文だけを置く（purpose = 'ga4_mp'）。
--      CLAUDE.md §1-5 の例外 (d)（メンテナの決定 2026-12-03）: LINE のチャネルアクセストークンと同じ作り（Worker がサイトの秘密から作った鍵で
--      AES-GCM、追加認証データはショップと用途）。漏れてもできるのはその GA4 にイベントを送り込むことだけ（データは読めない）。
--   2. お客様の GA4 の client_id・session_id（ブラウザの _ga の Cookie から。個人情報ではない仮の番号）を予約に残す（reservations.ga_client）。
--      Worker は予約に配送先を付けるとき（attach_reservation_customer）の customer の analytics の鍵で渡し、トリガーがこの列へ移す
--      （customer は確定のときに消すので、そこには残さない）。形の違う値は捨てる。
--   3. ga4_order_facts（service_role）: 送る材料（注文番号・金額の内訳・明細・client_id・測定 ID）。氏名・メール・住所は返さない。

-- 1. 秘密の用途
alter table shop_secret_boxes drop constraint shop_secret_boxes_purpose_check;
alter table shop_secret_boxes add constraint shop_secret_boxes_purpose_check check (purpose in ('line_messaging', 'ga4_mp'));

create or replace function shop_secret_save(p_shop_id uuid, p_purpose text, p_secret_box text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if not banto_shop_perm(p_shop_id, 'integrations') then raise exception 'shop_not_found' using errcode = '42501'; end if;
  if p_purpose not in ('line_messaging', 'ga4_mp') then raise exception 'invalid_purpose'; end if;
  if p_secret_box is null then
    delete from shop_secret_boxes where shop_id = p_shop_id and purpose = p_purpose;
    return true;
  end if;
  insert into shop_secret_boxes (shop_id, purpose, secret_box) values (p_shop_id, p_purpose, p_secret_box)
  on conflict (shop_id, purpose) do update set secret_box = excluded.secret_box, updated_at = now();
  return true;
end;
$$;
revoke execute on function shop_secret_save(uuid, text, text) from public, anon;
grant execute on function shop_secret_save(uuid, text, text) to authenticated;

-- 2. 予約の GA4 の client_id
alter table reservations add column ga_client jsonb;

create or replace function banto_reservation_ga_client()
returns trigger
language plpgsql
set search_path = public
as $$
declare v jsonb; v_client text; v_session text;
begin
  if new.customer is null or not (new.customer ? 'analytics') then return new; end if;
  v := new.customer->'analytics';
  new.customer := new.customer - 'analytics';
  if jsonb_typeof(v) <> 'object' then return new; end if;
  v_client := v->>'client_id';
  v_session := v->>'session_id';
  if v_client is null or v_client !~ '^[0-9]{1,20}\.[0-9]{1,20}$' then return new; end if;
  new.ga_client := jsonb_build_object('client_id', v_client)
    || case when v_session ~ '^[0-9]{1,20}$' then jsonb_build_object('session_id', v_session) else '{}'::jsonb end;
  return new;
end;
$$;
create trigger reservations_ga_client before insert or update of customer on reservations
  for each row execute function banto_reservation_ga_client();
revoke execute on function banto_reservation_ga_client() from public, anon, authenticated;

-- 3. 送る材料
create or replace function ga4_order_facts(p_order_id uuid, p_shop_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare v_o orders%rowtype; v_settings jsonb;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'ga4_order_facts: service_role only' using errcode = '42501';
  end if;
  select * into v_o from orders where id = p_order_id and shop_id = p_shop_id;
  if not found then return null; end if;
  select settings into v_settings from shops where id = p_shop_id;
  return jsonb_build_object(
    'number', v_o.number, 'status', v_o.status, 'created_at', v_o.created_at, 'total_jpy', v_o.total_jpy,
    'shipping_jpy', coalesce(v_o.shipping_jpy, 0), 'fee_jpy', coalesce(v_o.fee_jpy, 0), 'discount_jpy', coalesce(v_o.discount_jpy, 0),
    'coupons', coalesce((select jsonb_agg(d->>'code') from jsonb_array_elements(case when jsonb_typeof(v_o.discounts) = 'array' then v_o.discounts else '[]'::jsonb end) d
                          where coalesce(d->>'code', '') <> ''), '[]'::jsonb),
    'shipping_tax_rate', v_o.shipping_tax_rate, 'tax_rounding', v_o.tax_rounding,
    'measurement_id', v_settings->'analytics'->>'ga4_id',
    -- サーバーから送り始めた時刻（管理画面が入れる）。それより前の注文の取り消しは送らない（購入をサーバーから送っていない）
    'mp_since', v_settings->'analytics'->>'mp_since',
    'enabled', coalesce(v_settings->'modules'->'ga4' = 'true'::jsonb, false) and coalesce(v_settings->'analytics'->'mp' = 'true'::jsonb, false),
    'ga', (select r.ga_client from reservations r where r.id = v_o.reservation_id and r.shop_id = p_shop_id),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'sku', coalesce(k.code, ''), 'name', coalesce(i.item_name, pr.name, ''), 'variant', coalesce(i.item_variant, k.name),
               'brand', pr.brand, 'category', cat.name,
               'price', i.unit_price_jpy, 'qty', i.qty, 'discount_jpy', i.discount_jpy, 'tax_rate', i.tax_rate) order by i.id)
        from (select * from order_items where order_id = v_o.id order by id limit 200) i
        left join skus k on k.id = i.sku_id
        left join products pr on pr.id = k.product_id
        left join categories cat on cat.id = pr.category_id), '[]'::jsonb));
end;
$$;
revoke execute on function ga4_order_facts(uuid, uuid) from public, anon, authenticated;
grant execute on function ga4_order_facts(uuid, uuid) to service_role;

insert into banto_migrations (version) values ('0193_ga4_mp');
