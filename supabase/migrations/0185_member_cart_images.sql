-- 0185_member_cart_images: 会員だけに見せる商品（0098 の audience_mode = hide）の画像を、条件に合う会員のカートに出す。前方専用。
--   カートの画像（Liquid の cart.items[].image・/cart.js・購入手続きの「ご購入の内容」）は product_images を匿名の RLS で読んでいたので、
--   会員だけに見せる商品の画像が 0 行になっていた（商品ページ・カートの値付けは product_member_get / product_member_skus で会員として読む）。
--   product_member_images: 会員の読み取りの経路（service_role）で、商品の画像を返す。見せる商品は product_member_skus と同じ
--   （セッションを確かめ、条件の無い商品・buy の商品・会員が合う条件の商品だけ。公開中のショップの公開中の商品だけ）

create or replace function product_member_images(p_shop_id uuid, p_customer_id uuid, p_epoch integer, p_session_id uuid, p_product_ids uuid[])
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_aud uuid[] := '{}';
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'product_member_images: service_role only' using errcode = '42501';
  end if;
  if p_product_ids is null then return '[]'::jsonb; end if;
  if cardinality(p_product_ids) > 100 then raise exception 'too_many_products'; end if;
  if banto_member_session_live(p_shop_id, p_customer_id, p_epoch, p_session_id) then
    v_aud := banto_member_audience_ids(p_shop_id, p_customer_id);
  end if;
  return coalesce((
    select jsonb_agg(to_jsonb(i) order by i.product_id, i.sort_order, i.created_at)
      from product_images i
      join products p on p.id = i.product_id
      join shops s on s.id = p.shop_id
     where p.shop_id = p_shop_id and p.id = any(p_product_ids) and p.published and s.published
       and (p.audience_id is null or p.audience_mode = 'buy' or p.audience_id = any(v_aud))), '[]'::jsonb);
end;
$$;
revoke execute on function product_member_images(uuid, uuid, integer, uuid, uuid[]) from public, anon, authenticated;
grant execute on function product_member_images(uuid, uuid, integer, uuid, uuid[]) to service_role;

insert into banto_migrations (version) values ('0185_member_cart_images');
