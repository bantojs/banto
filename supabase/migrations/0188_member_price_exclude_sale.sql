-- 0188: 会員価格の決まりを、セール品（通常価格のある SKU）には使わない印（docs/audiences.md「会員価格」）。
--   - price_rules.exclude_sale: true の決まりは、通常価格（compare_at_price_jpy。価格より高いことは 0008 の制約）のある SKU には効かない。
--     % 引きも固定の価格も同じ。既定は false（今ある決まりの効き方は変えない。管理画面は新しく作る決まりで既定 ON）
--   - セール品の定義は 0183（送料無料）・0184（セール中の絞り込み）と同じ。会員価格・クーポンはセールに数えない
--   - 単価の判定は今までどおり banto_sku_member_price だけ（予約の写し直し・会員の読み取りの経路・カートがここを通る）。
--     ゲストに見せる「会員価格」（banto_sku_member_price_floor）も同じ決まりで外す

alter table price_rules add column if not exists exclude_sale boolean not null default false;

-- 0099 と同じ。exclude_sale の決まりはセール品の SKU に使わない
create or replace function banto_sku_member_price(p_sku_id uuid, p_customer_id uuid, p_aud uuid[] default null)
returns integer language plpgsql stable security definer set search_path = public as $$
declare
  v_base integer; v_shop uuid; v_p products%rowtype; v_aud uuid[]; v_best integer; v_cats uuid[]; v_sale boolean;
begin
  select k.price_jpy, k.shop_id, k.compare_at_price_jpy is not null into v_base, v_shop, v_sale from skus k where k.id = p_sku_id;
  if v_base is null then return null; end if;
  if p_customer_id is null then return v_base; end if;
  if not exists (select 1 from shops s where s.id = v_shop and coalesce(s.settings->'modules'->>'audiences', 'false') = 'true') then return v_base; end if;
  if not exists (select 1 from price_rules r where r.shop_id = v_shop and r.enabled) then return v_base; end if;
  v_aud := coalesce(p_aud, banto_member_audience_ids(v_shop, p_customer_id));
  if cardinality(v_aud) = 0 then return v_base; end if;
  select p.* into v_p from products p join skus k on k.product_id = p.id where k.id = p_sku_id;
  v_cats := banto_product_category_set(v_p.category_id, v_p.extra_category_ids);
  select min(case when r.price_jpy is not null then r.price_jpy else floor(v_base * (100 - r.percent_off) / 100.0)::integer end) into v_best
    from price_rules r
   where r.shop_id = v_shop and r.enabled and r.audience_id = any(v_aud)
     and not (r.exclude_sale and v_sale)
     and (r.starts_at is null or r.starts_at <= now()) and (r.ends_at is null or r.ends_at > now())
     and (p_sku_id = any(r.sku_ids) or v_p.id = any(r.product_ids)
          or (r.product_condition is not null and banto_product_match(r.product_condition, v_p.tags, v_p.brand, v_p.attributes, v_cats)));
  return least(v_base, coalesce(v_best, v_base));
end;
$$;
revoke execute on function banto_sku_member_price(uuid, uuid, uuid[]) from public, anon, authenticated;

-- 0099 と同じ。ゲストに見せる会員価格も、セール品には exclude_sale の決まりを数えない
create or replace function banto_sku_member_price_floor(p_sku_id uuid)
returns integer language plpgsql stable security definer set search_path = public as $$
declare v_base integer; v_shop uuid; v_p products%rowtype; v_best integer; v_cats uuid[]; v_sale boolean;
begin
  select k.price_jpy, k.shop_id, k.compare_at_price_jpy is not null into v_base, v_shop, v_sale from skus k where k.id = p_sku_id;
  if v_base is null or not exists (select 1 from price_rules r where r.shop_id = v_shop and r.enabled) then return null; end if;
  select p.* into v_p from products p join skus k on k.product_id = p.id where k.id = p_sku_id;
  v_cats := banto_product_category_set(v_p.category_id, v_p.extra_category_ids);
  select min(case when r.price_jpy is not null then r.price_jpy else floor(v_base * (100 - r.percent_off) / 100.0)::integer end) into v_best
    from price_rules r
   where r.shop_id = v_shop and r.enabled
     and not (r.exclude_sale and v_sale)
     and (r.starts_at is null or r.starts_at <= now()) and (r.ends_at is null or r.ends_at > now())
     and (p_sku_id = any(r.sku_ids) or v_p.id = any(r.product_ids)
          or (r.product_condition is not null and banto_product_match(r.product_condition, v_p.tags, v_p.brand, v_p.attributes, v_cats)));
  return case when v_best is not null and v_best < v_base then v_best end;
end;
$$;
revoke execute on function banto_sku_member_price_floor(uuid) from public, anon, authenticated;

insert into banto_migrations (version) values ('0188_member_price_exclude_sale');
