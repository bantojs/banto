-- 0192: 完了画面の「購入」の出来事に明細と金額の内訳を載せる（メンテナの決定 2026-12-03、docs/ga4.md）。
--   GA4 の purchase に商品の明細（items）・送料・税・クーポンが無く、「どの商品が売れたか」のレポートが空だった。
--   checkout_status（0180）の注文に、明細（SKU の品番・商品名・SKU 名・ブランド・主カテゴリーの名前・単価・数量・値引き・税率）と
--   送料・手数料・値引き・使ったクーポンのコード・送料の税率・端数処理を足す。個人情報（氏名・メール・住所）は足さない。
--   呼べるのは今までどおり service_role だけ（完了画面の照会トークンで Worker が呼ぶ）。

create or replace function checkout_status(p_shop_id uuid, p_quote_id text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare v_r reservations%rowtype; v_o orders%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'checkout_status: service_role only' using errcode = '42501';
  end if;
  select * into v_r from reservations where shop_id = p_shop_id and quote_id = p_quote_id order by created_at desc limit 1;
  if not found then return jsonb_build_object('status', 'not_found', 'order', null, 'expires_at', null); end if;
  select * into v_o from orders where reservation_id = v_r.id;
  if found then
    return jsonb_build_object('status', 'confirmed', 'expires_at', v_r.expires_at,
      'order', jsonb_build_object('number', v_o.number, 'status', v_o.status, 'total_jpy', v_o.total_jpy, 'payment_provider', v_o.payment_provider, 'created_at', v_o.created_at,
        'shipping_jpy', coalesce(v_o.shipping_jpy, 0), 'fee_jpy', coalesce(v_o.fee_jpy, 0), 'discount_jpy', coalesce(v_o.discount_jpy, 0),
        'coupons', coalesce((select jsonb_agg(d->>'code') from jsonb_array_elements(case when jsonb_typeof(v_o.discounts) = 'array' then v_o.discounts else '[]'::jsonb end) d
                              where coalesce(d->>'code', '') <> ''), '[]'::jsonb),
        'shipping_tax_rate', v_o.shipping_tax_rate, 'tax_rounding', v_o.tax_rounding,
        'items', coalesce((
          select jsonb_agg(jsonb_build_object(
                   'sku', coalesce(k.code, ''), 'name', coalesce(i.item_name, pr.name, ''), 'variant', coalesce(i.item_variant, k.name),
                   'brand', pr.brand, 'category', cat.name,
                   'price', i.unit_price_jpy, 'qty', i.qty, 'discount_jpy', i.discount_jpy, 'tax_rate', i.tax_rate) order by i.id)
            from (select * from order_items where order_id = v_o.id order by id limit 200) i
            left join skus k on k.id = i.sku_id
            left join products pr on pr.id = k.product_id
            left join categories cat on cat.id = pr.category_id), '[]'::jsonb)));
  end if;
  -- 返金して済んだ予約は、購入者には「成立しなかった」（released）と同じ
  return jsonb_build_object('status', case when v_r.status::text = 'refunded' then 'released' else v_r.status::text end, 'order', null, 'expires_at', v_r.expires_at,
    'resumable', v_r.status = 'pending' and v_r.payment_session is not null and v_r.expires_at > now());
end;
$$;
revoke execute on function checkout_status(uuid, text) from public, anon, authenticated;
grant execute on function checkout_status(uuid, text) to service_role;

insert into banto_migrations (version) values ('0192_ga4_purchase');
