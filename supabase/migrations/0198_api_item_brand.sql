-- 0198: AI 用 API の注文・お店で試着の明細に、商品のブランド（brand）を足す。お店で試着の明細には商品の ID（product_id）も（メンテナの決定 2026-12-24）
-- 業務システムが申し込み・注文から倉庫のピッキングリストを作るとき、EC のブランド名を出せるようにする（0174・0175 の画像と同じ考え方）。
--   - brand: その SKU の商品の products.brand（空白だけ・未登録は null）。今の値で、写しは残さない
--   - product_id: お店で試着の明細にも（注文の明細には前からある）
--   - どちらも商品の情報なので orders:read のまま。一覧にも付く。今ある項目は変えない（足すだけ）
-- 関数の形（引数）は変えないので、呼んでいる関数（api_orders_list・api_tryon_requests_list・取得・状態の変更など）はそのまま。

create or replace function api_order_json(p_order orders, p_contact boolean, p_address boolean, p_note boolean, p_images boolean)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'id', p_order.id, 'number', p_order.number, 'status', p_order.status, 'total_jpy', p_order.total_jpy, 'shipping_jpy', p_order.shipping_jpy,
    'discount_jpy', p_order.discount_jpy,
    'discounts', (select coalesce(jsonb_agg(jsonb_build_object('code', d->>'code', 'name', d->>'name', 'amount_jpy', (d->>'amount_jpy')::integer)), '[]'::jsonb)
                    from jsonb_array_elements(coalesce(p_order.discounts, '[]'::jsonb)) d),
    'payment_provider', p_order.payment_provider, 'payment_ref', p_order.payment_ref, 'customer_id', p_order.customer_id,
    'shipped_at', p_order.shipped_at, 'created_at', p_order.created_at, 'updated_at', p_order.updated_at,
    'payment_status', p_order.payment_status, 'paid_at', p_order.paid_at, 'cancel_reason', p_order.cancel_reason, 'fee_jpy', p_order.fee_jpy,
    'tracking', case when p_order.tracking_number is null then null
      else jsonb_build_object('carrier', coalesce(p_order.tracking_carrier, 'other'), 'number', p_order.tracking_number) end,
    'tags', to_jsonb(p_order.tags),
    'customer', case
      when p_contact and p_address then jsonb_build_object(
        'email', p_order.customer_email, 'name', p_order.customer_name, 'shipping_address', p_order.shipping_address)
      when p_contact then jsonb_build_object(
        'name', p_order.customer_name, 'email', p_order.customer_email, 'phone', p_order.shipping_address->>'phone', 'prefecture', p_order.shipping_address->>'state')
      when p_address then jsonb_build_object(
        'name', p_order.customer_name,
        'shipping_address', case when p_order.shipping_address is null then null else jsonb_strip_nulls(jsonb_build_object(
          'name', p_order.shipping_address->'name', 'postal_code', p_order.shipping_address->'postal_code', 'country', p_order.shipping_address->'country',
          'state', p_order.shipping_address->'state', 'city', p_order.shipping_address->'city',
          'line1', p_order.shipping_address->'line1', 'line2', p_order.shipping_address->'line2')) end)
      else jsonb_build_object('masked', true, 'prefecture', p_order.shipping_address->>'state') end,
    'items', (select coalesce(jsonb_agg(jsonb_build_object(
                 'sku_id', oi.sku_id, 'sku_code', k.code, 'sku_name', k.name, 'product_id', k.product_id, 'product_name', p.name, 'brand', nullif(btrim(p.brand), ''),
                 'qty', oi.qty, 'unit_price_jpy', oi.unit_price_jpy, 'discount_jpy', oi.discount_jpy,
                 -- SKU の選択肢を商品の軸の順に（軸に無い鍵は後ろに鍵の順）。表示名はショップの名前の表、無ければ key
                 'options', (select coalesce(jsonb_agg(jsonb_build_object('key', e.key, 'name', coalesce(s.option_names->>e.key, e.key), 'value', e.value #>> '{}')
                                     order by coalesce((select ax.ord from jsonb_array_elements(case when jsonb_typeof(p.option_axes) = 'array' then p.option_axes else '[]'::jsonb end)
                                                         with ordinality ax(a, ord) where ax.a->>'key' = e.key limit 1), 1000), e.key), '[]'::jsonb)
                                from jsonb_each(case when jsonb_typeof(k.options) = 'object' then k.options else '{}'::jsonb end) e))
               || case when p_images then jsonb_build_object(
                 -- 画像の候補（並べ順のまま）。どれを 1 枚目にするかは Worker の firstImageForSku（src/products/images.ts）が決め、
                 -- 置き場の鍵を MEDIA_BASE_URL の URL に直して image にし、image_candidates は外へ返さない
                 'image_candidates', (select coalesce(jsonb_agg(jsonb_build_object('options', i.options, 'storage_key', i.storage_key, 'thumb_key', i.thumb_key,
                                                                         'width', i.width, 'height', i.height) order by i.sort_order, i.created_at, i.id), '[]'::jsonb)
                              from product_images i where i.product_id = k.product_id))
                 else '{}'::jsonb end
               order by oi.id), '[]'::jsonb)
                from order_items oi left join skus k on k.id = oi.sku_id left join products p on p.id = k.product_id
                left join shops s on s.id = p_order.shop_id
               where oi.order_id = p_order.id)
  ) || case when p_note then jsonb_build_object('note', p_order.note) else '{}'::jsonb end;
$$;
revoke execute on function api_order_json(orders, boolean, boolean, boolean, boolean) from public, anon, authenticated;

create or replace function api_tryon_json(p_r tryon_requests, p_contact boolean, p_address boolean, p_note boolean, p_images boolean)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', p_r.id, 'number', p_r.number, 'status', p_r.status, 'store_id', p_r.store_id,
    'store_name', (select name from stores where id = p_r.store_id),
    'visit_date', p_r.visit_date, 'hold_until', p_r.hold_until, 'customer_id', p_r.customer_id, 'restocked', p_r.restocked,
    'created_at', p_r.created_at, 'updated_at', p_r.updated_at, 'closed_at', p_r.closed_at,
    'items', (select coalesce(jsonb_agg(jsonb_build_object('sku_id', t.sku_id, 'sku_code', k.code, 'product_id', k.product_id, 'product_name', p.name, 'sku_name', k.name,
                                                           'brand', nullif(btrim(p.brand), ''),
                                                           'qty', t.qty, 'unit_price_jpy', t.unit_price_jpy,
                 -- SKU の選択肢を商品の軸の順に（軸に無い鍵は後ろに鍵の順）。表示名はショップの名前の表、無ければ key（0174 の注文と同じ）
                 'options', (select coalesce(jsonb_agg(jsonb_build_object('key', e.key, 'name', coalesce(s.option_names->>e.key, e.key), 'value', e.value #>> '{}')
                                     order by coalesce((select ax.ord from jsonb_array_elements(case when jsonb_typeof(p.option_axes) = 'array' then p.option_axes else '[]'::jsonb end)
                                                         with ordinality ax(a, ord) where ax.a->>'key' = e.key limit 1), 1000), e.key), '[]'::jsonb)
                                from jsonb_each(case when jsonb_typeof(k.options) = 'object' then k.options else '{}'::jsonb end) e))
               || case when p_images then jsonb_build_object(
                 -- 画像の候補（並べ順のまま）。1 枚目を選んで URL にするのは Worker（src/orders/item-media.ts）、候補は外へ返さない
                 'image_candidates', (select coalesce(jsonb_agg(jsonb_build_object('options', i.options, 'storage_key', i.storage_key, 'thumb_key', i.thumb_key,
                                                                         'width', i.width, 'height', i.height) order by i.sort_order, i.created_at, i.id), '[]'::jsonb)
                              from product_images i where i.product_id = k.product_id))
                 else '{}'::jsonb end
               order by t.id), '[]'::jsonb)
                from tryon_items t join skus k on k.id = t.sku_id join products p on p.id = k.product_id
                left join shops s on s.id = p_r.shop_id
               where t.request_id = p_r.id))
  || case when p_contact or p_address or p_note then jsonb_build_object('customer',
          case when p_contact then jsonb_build_object('email', p_r.customer_email, 'phone', p_r.customer_phone) else '{}'::jsonb end
          || case when p_contact or p_address then jsonb_build_object('name', p_r.customer_name) else '{}'::jsonb end
          || case when p_note then jsonb_build_object('note', p_r.note) else '{}'::jsonb end)
          else '{}'::jsonb end;
$$;
revoke execute on function api_tryon_json(tryon_requests, boolean, boolean, boolean, boolean) from public, anon, authenticated, service_role;

insert into banto_migrations (version) values ('0198_api_item_brand');
