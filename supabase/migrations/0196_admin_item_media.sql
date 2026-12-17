-- Banto 0196_admin_item_media: 管理画面の注文・お店で試着の確認の画面に、明細の商品名と商品の画像を出す（2026-12-17）
-- 前方専用。
--
-- 発送・取り置きのとき、商品を探しやすいように明細に写真を出す（ショップの設定 settings.admin_item_images、既定 OFF）。
-- 商品・SKU・画像の行は項目 catalog が無いと読めない（RLS）ので、項目 orders・stores だけの人や実店舗のスタッフ（tryon）でも
-- 明細の分だけ読めるように、SKU の id から商品名・選択肢・画像の候補を返す。
--   - 返すのは商品の情報だけ（個人情報なし）。このショップの SKU だけ、1 回に 200 個まで
--   - 呼べるのは、そのショップの項目 orders か stores、またはそのショップが使う実店舗の tryon の項目を持つ人
--   - 画像の候補はショップの設定が ON のときだけ返す（images。設定の行を読めない実店舗のスタッフにも同じに出すため、DB が決める）
--   - どの画像を 1 枚目にするかは Worker の firstImageForSku（src/products/images.ts）が決める（0174 と同じ）

create or replace function admin_item_media(p_shop_id uuid, p_sku_ids uuid[])
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select case when banto_shop_perm(p_shop_id, 'orders') or banto_shop_perm(p_shop_id, 'stores')
      or exists (select 1 from shop_stores ss where ss.shop_id = p_shop_id and banto_store_perm(ss.store_id, 'tryon'))
    then (select jsonb_build_object('images', v_images, 'items', coalesce(jsonb_agg(jsonb_build_object(
        'sku_id', k.id, 'product_name', p.name, 'options', k.options)
        || case when v_images then jsonb_build_object('image_candidates', (select coalesce(jsonb_agg(jsonb_build_object('options', i.options, 'storage_key', i.storage_key, 'thumb_key', i.thumb_key) order by i.sort_order, i.created_at, i.id), '[]'::jsonb)
                               from product_images i where i.product_id = k.product_id)) else '{}'::jsonb end), '[]'::jsonb))
      from skus k join products p on p.id = k.product_id
     where k.shop_id = p_shop_id and k.id = any(p_sku_ids[1:200]))
  end
  from (select coalesce((select s.settings->>'admin_item_images' = 'true' from shops s where s.id = p_shop_id), false) as v_images) x;
$$;
revoke execute on function admin_item_media(uuid, uuid[]) from public, anon;
grant execute on function admin_item_media(uuid, uuid[]) to authenticated;

insert into banto_migrations (version) values ('0196_admin_item_media');
