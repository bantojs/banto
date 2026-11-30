-- 0184_product_sale_filter: お店の一覧を「セール中」の商品で絞る（?filter.v.sale=1）。前方専用。メンテナの決定 2026-11-30（docs/storefront.md「URL」）。
--   - セール中の商品 = 通常価格（compare_at_price_jpy、価格より高いことは 0008 の制約）のある SKU を 1 つでも持つ商品。0183 の送料無料の
--     「セール商品」と同じ定義（会員価格・クーポンは数えない。売り切れの SKU も数える）
--   - products.has_sale を SKU の文単位のトリガーで保つ（0058 の一覧の価格と同じ道。list_price の引き直しで一緒に書く）
--   - banto_product_list / product_public_list / product_member_list に p_sale（true のときセール中だけ）。関数の形が変わるので前の形は消す
--     （当てる前の Worker は p_sale を渡さないので、名前付きの呼び出しはそのまま通る）
--   - product_public_facets に sale（セール中の公開の商品の数）

alter table products add column if not exists has_sale boolean not null default false;
grant select (has_sale) on products to anon;

-- 0058 と同じ。has_sale も引き直す（変わった行だけ書く）
create or replace function banto_product_list_price_refresh(p_ids uuid[])
returns void
language sql
security definer
set search_path = public
as $$
  with ids as (select distinct x.id from unnest(p_ids) x(id) where x.id is not null),
  best as (
    select distinct on (k.product_id) k.product_id, k.price_jpy, k.compare_at_price_jpy
      from skus k join ids on ids.id = k.product_id
     order by k.product_id, k.price_jpy, k.created_at, k.id
  ),
  sale as (
    select distinct k.product_id from skus k join ids on ids.id = k.product_id where k.compare_at_price_jpy is not null
  )
  update products p
     set list_price_jpy = best.price_jpy, list_compare_at_jpy = best.compare_at_price_jpy, has_sale = (sale.product_id is not null)
    from ids left join best on best.product_id = ids.id left join sale on sale.product_id = ids.id
   where p.id = ids.id
     and (p.list_price_jpy is distinct from best.price_jpy or p.list_compare_at_jpy is distinct from best.compare_at_price_jpy
          or p.has_sale is distinct from (sale.product_id is not null));
$$;
revoke execute on function banto_product_list_price_refresh(uuid[]) from public, anon, authenticated;

-- 0058 と同じ。足した SKU に通常価格があればセール中にする（足すだけでセール中でなくなることはない）
create or replace function banto_skus_list_price_ins()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  update products p
     set list_price_jpy = c.price_jpy, list_compare_at_jpy = c.compare_at_price_jpy
    from (select distinct on (product_id) product_id, price_jpy, compare_at_price_jpy
            from new_rows order by product_id, price_jpy, created_at, id) c
   where p.id = c.product_id and (p.list_price_jpy is null or c.price_jpy < p.list_price_jpy);
  update products p set has_sale = true
   where p.id in (select distinct product_id from new_rows where compare_at_price_jpy is not null) and not p.has_sale;
  return null;
end;
$$;

-- 今の商品を数える（印を足すだけなので更新日時は進めない。0058 の一覧の価格の書き込みと同じ。updated_since の同期で全部を送り直させない）
alter table products disable trigger products_updated_at;
update products p set has_sale = true
 where not p.has_sale and exists (select 1 from skus k where k.product_id = p.id and k.compare_at_price_jpy is not null);
alter table products enable trigger products_updated_at;

create index if not exists products_list_sale on products (shop_id) where published and has_sale;

drop function if exists product_public_list(uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, text[], integer, integer, jsonb);
drop function if exists product_member_list(uuid, uuid, integer, uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, text[], integer, integer, jsonb);
drop function if exists banto_product_list(uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, uuid[], text[], integer, integer, jsonb);

-- ---------- 一覧（0163 と同じ。セール中の条件を足す） ----------
create or replace function banto_product_list(
  p_shop_id uuid,
  p_sort text default 'new',
  p_limit integer default 24,
  p_after jsonb default null,
  p_offset integer default 0,
  p_tag text default null,
  p_category_ids uuid[] default null,
  p_brand text default null,
  p_q text default null,
  p_updated_since timestamptz default null,
  p_count boolean default false,
  p_audiences uuid[] default '{}',
  p_tags text[] default null,
  p_price_min integer default null,
  p_price_max integer default null,
  p_options jsonb default null,
  p_sale boolean default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 24), 1), 100);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  v_offset_max integer;
  v_key text;    -- 並べ替えの値の式
  v_order text;  -- order by
  v_cmp text;    -- キーセットの比較（> か <）
  v_cast text;   -- p_after の k の型
  v_where text;
  v_words text[];  -- 検索の語（空白で分けた語。重なりを除いて 5 つまで）
  v_likes text[];  -- 語ごとの like の型（%語%）
  v_rows jsonb;
  v_total integer;
  v_last jsonb;
  v_next jsonb;
  v_settings jsonb;
  v_tags text[];
  v_options jsonb;
begin
  select settings into v_settings from shops where id = p_shop_id and published;
  if not found then
    return jsonb_build_object('items', '[]'::jsonb, 'next', null);
  end if;
  -- タグ（すべてを持つ商品。p_tag は 1 つだけの今までの呼び方）。空・重なりを除いて 5 つまで
  select coalesce(array_agg(distinct x), '{}') into v_tags
    from (select left(btrim(t), 50) as x from unnest(coalesce(p_tags, '{}') || case when p_tag is null then '{}'::text[] else array[p_tag] end) t) y
   where x <> '';
  if cardinality(v_tags) > 5 then raise exception 'too_many_tags' using errcode = '22023'; end if;
  -- 選択肢（{ "<key>": ["値", …] }。同じ鍵はどれか、鍵どうしはすべて。在庫のある SKU の選択肢だけ、product_option_stock）
  v_options := banto_list_options(p_options);
  -- 価格（一覧の価格 = いちばん安い SKU の価格、税込の円）。価格の無い商品は、上下限のどちらかがあれば出さない
  if p_price_min < 0 or p_price_max < 0 then raise exception 'invalid_price_filter' using errcode = '22023'; end if;
  -- 検索の語があるときは 1,000 まで（深い位置まで読ませて DB を重くさせない。先は p_after で）
  v_offset_max := 10000;
  if nullif(btrim(coalesce(p_q, '')), '') is not null then v_offset_max := 1000; end if;
  if v_offset > v_offset_max then raise exception 'offset_too_large' using errcode = '22023'; end if;
  case coalesce(p_sort, 'new')
    when 'new' then v_key := 'coalesce(p.released_at, p.created_at)'; v_order := 'coalesce(p.released_at, p.created_at) desc, p.id desc'; v_cmp := '<'; v_cast := 'timestamptz';
    when 'updated' then v_key := 'p.updated_at'; v_order := 'p.updated_at desc, p.id desc'; v_cmp := '<'; v_cast := 'timestamptz';
    when 'price_asc' then v_key := 'coalesce(p.list_price_jpy, 2147483647)'; v_order := 'coalesce(p.list_price_jpy, 2147483647), p.id'; v_cmp := '>'; v_cast := 'integer';
    when 'price_desc' then v_key := 'coalesce(p.list_price_jpy, -1)'; v_order := 'coalesce(p.list_price_jpy, -1) desc, p.id desc'; v_cmp := '<'; v_cast := 'integer';
    when 'name' then v_key := 'p.name'; v_order := 'p.name, p.id'; v_cmp := '>'; v_cast := 'text';
    else raise exception 'invalid_sort' using errcode = '22023';
  end case;
  -- 検索の語（0161）: 空白（半角・全角・タブ・改行）で語に分け、小文字にして重なりを除き 5 つまで（6 つ目からは捨てる）。語ごとに AND で探す。
  -- 分け方は src/storefront/search-words.ts と同じ（test/fixtures/search-words-cases.ts の答え合わせの表で縛る）
  select coalesce(array_agg(w order by ord), '{}') into v_words
    from (select w, min(ord) as ord
            from regexp_split_to_table(lower(left(btrim(coalesce(p_q, '')), 100)), '[' || chr(32) || chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(12288) || ']+') with ordinality t(w, ord)
           where w <> '' group by w order by min(ord) limit 5) x;
  -- 2 文字以下の語だけでは pg_trgm のインデックスが効かず全件を見るので、3 文字以上の語が 1 つも無いときは、タグ・カテゴリー・ブランドで
  -- 絞っているときだけ探す（ログイン無しで何度も送られて DB を重くされないように。人間の決定 2026-10-26、0161 で語ごとに。メンテナの決定 2026-11-21）。
  -- 3 文字以上の語が 1 つあれば、その語でインデックスが効き、短い語はその結果の中で比べるだけ
  if cardinality(v_words) > 0 and not exists (select 1 from unnest(v_words) w where char_length(w) >= 3)
     and cardinality(v_tags) = 0 and p_category_ids is null and p_brand is null and not coalesce(p_sale, false) then
    raise exception 'q_too_short' using errcode = '22023';
  end if;
  select coalesce(array_agg('%' || replace(replace(replace(w, '\', '\\'), '%', '\%'), '_', '\_') || '%' order by ord), '{}') into v_likes
    from unnest(v_words) with ordinality t(w, ord);

  -- 見せない商品（0098）は、見る人が合う会員の条件（p_audiences）のものだけ
  v_where := 'p.shop_id = $1 and p.published and (p.audience_id is null or p.audience_mode = ''buy'' or p.audience_id = any($8))'
    || case when cardinality(v_tags) > 0 then ' and p.tags @> $10' else '' end
    || case when p_category_ids is not null then ' and (p.category_id = any($3) or p.extra_category_ids && $3)' else '' end
    || case when p_brand is not null then ' and p.brand = $4' else '' end
    || case when p_updated_since is not null then ' and p.updated_at > $6' else '' end
    || case when coalesce(p_sale, false) then ' and p.has_sale' else '' end
    || case when p_price_min is not null then ' and p.list_price_jpy >= $11' else '' end
    || case when p_price_max is not null then ' and p.list_price_jpy <= $12' else '' end
    || case when v_options is not null then ' and p.id in (select o.product_id from product_option_stock o join jsonb_each($13) f on o.key = f.key and o.value in (select jsonb_array_elements_text(f.value)) where o.shop_id = $1 group by o.product_id having count(distinct o.key) = (select count(*) from jsonb_object_keys($13)))' else '' end;
  -- 語ごとに 1 つずつ。3 文字以上の語は like（0058 の pg_trgm の式インデックスが効く）、2 文字以下の語は strpos（3 文字の組が
  -- 作れずインデックスを全部なめる形になるので、インデックスに当てずにほかの条件で絞った行の中で比べる）
  for i in 1..cardinality(v_likes) loop
    if char_length(v_words[i]) >= 3 then
      v_where := v_where || format(' and banto_product_search_text(p.name, p.brand, p.tags, p.description, p.search_keywords) like ($5)[%s]', i);
    else
      v_where := v_where || format(' and strpos(banto_product_search_text(p.name, p.brand, p.tags, p.description, p.search_keywords), ($14)[%s]) > 0', i);
    end if;
  end loop;

  if p_count then
    execute format('select count(*) from (select 1 from products p where %s limit 10001) x', v_where)
      into v_total using p_shop_id, p_tag, p_category_ids, p_brand, v_likes, p_updated_since, p_after, coalesce(p_audiences, '{}'), null::jsonb, v_tags, p_price_min, p_price_max, v_options, v_words;
  end if;

  execute format(
    'select coalesce(jsonb_agg(r order by ord), ''[]'') from ('
    || 'select row_number() over (order by %s) as ord, jsonb_build_object('
    || '''id'', p.id, ''slug'', p.slug, ''name'', p.name, ''brand'', p.brand, ''category_id'', p.category_id,'
    || '''extra_category_ids'', p.extra_category_ids, ''tags'', p.tags, ''created_at'', p.created_at, ''updated_at'', p.updated_at, ''released_at'', p.released_at,'
    || '''min_price_jpy'', p.list_price_jpy, ''compare_at_price_jpy'', p.list_compare_at_jpy, ''k'', %s,'
    || '''attributes'', banto_card_product_attributes($9, p.attributes),'
    || '''image'', (select jsonb_build_object(''storage_key'', i.storage_key, ''thumb_key'', i.thumb_key, ''width'', i.width, ''height'', i.height, ''variants'', i.variants, ''thumb_width'', i.thumb_width)'
    || '            from product_images i where i.product_id = p.id order by i.sort_order, i.created_at limit 1)'
    || ') as r from products p where %s %s order by %s limit %s offset %s) t',
    v_order, v_key, v_where,
    case when p_after is not null then format(' and (%s, p.id) %s (($7->>''k'')::%s, ($7->>''id'')::uuid)', v_key, v_cmp, v_cast) else '' end,
    v_order, v_limit + 1, case when p_after is not null then 0 else v_offset end)
    into v_rows using p_shop_id, p_tag, p_category_ids, p_brand, v_likes, p_updated_since, p_after, coalesce(p_audiences, '{}'), v_settings, v_tags, p_price_min, p_price_max, v_options, v_words;

  if jsonb_array_length(v_rows) > v_limit then
    v_rows := v_rows - v_limit;
    v_last := v_rows -> (v_limit - 1);
    v_next := jsonb_build_object('k', v_last->'k', 'id', v_last->'id');
  end if;
  return jsonb_build_object('items', (select coalesce(jsonb_agg(e - 'k'), '[]') from jsonb_array_elements(v_rows) e), 'next', v_next)
      || case when p_count then jsonb_build_object('total', least(v_total, 10000), 'total_capped', v_total > 10000) else '{}'::jsonb end;
end;
$$;
revoke execute on function banto_product_list(uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, uuid[], text[], integer, integer, jsonb, boolean) from public, anon, authenticated;

create or replace function product_public_list(
  p_shop_id uuid,
  p_sort text default 'new',
  p_limit integer default 24,
  p_after jsonb default null,
  p_offset integer default 0,
  p_tag text default null,
  p_category_ids uuid[] default null,
  p_brand text default null,
  p_q text default null,
  p_updated_since timestamptz default null,
  p_count boolean default false,
  p_tags text[] default null,
  p_price_min integer default null,
  p_price_max integer default null,
  p_options jsonb default null,
  p_sale boolean default null
)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select banto_product_list(p_shop_id, p_sort, p_limit, p_after, p_offset, p_tag, p_category_ids, p_brand, p_q, p_updated_since, p_count, '{}'::uuid[], p_tags, p_price_min, p_price_max, p_options, p_sale);
$$;
revoke execute on function product_public_list(uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, text[], integer, integer, jsonb, boolean) from public;
grant execute on function product_public_list(uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, text[], integer, integer, jsonb, boolean) to anon, authenticated, service_role;

create or replace function product_member_list(
  p_shop_id uuid, p_customer_id uuid, p_epoch integer, p_session_id uuid,
  p_sort text default 'new', p_limit integer default 24, p_after jsonb default null, p_offset integer default 0,
  p_tag text default null, p_category_ids uuid[] default null, p_brand text default null, p_q text default null,
  p_updated_since timestamptz default null, p_count boolean default false,
  p_tags text[] default null, p_price_min integer default null, p_price_max integer default null, p_options jsonb default null,
  p_sale boolean default null
)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_aud uuid[] := '{}';
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'product_member_list: service_role only' using errcode = '42501';
  end if;
  if banto_member_session_live(p_shop_id, p_customer_id, p_epoch, p_session_id) then
    v_aud := banto_member_audience_ids(p_shop_id, p_customer_id);
  end if;
  return banto_product_list(p_shop_id, p_sort, p_limit, p_after, p_offset, p_tag, p_category_ids, p_brand, p_q, p_updated_since, p_count, v_aud, p_tags, p_price_min, p_price_max, p_options, p_sale);
end;
$$;
revoke execute on function product_member_list(uuid, uuid, integer, uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, text[], integer, integer, jsonb, boolean) from public, anon, authenticated;
grant execute on function product_member_list(uuid, uuid, integer, uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, text[], integer, integer, jsonb, boolean) to service_role;

-- ---------- 件数（0162 と同じ。sale を足す） ----------
create or replace function product_public_facets(p_shop_id uuid, p_tag_limit integer default 200)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select case when not exists (select 1 from shops where id = p_shop_id and published)
              then jsonb_build_object('tags', '[]'::jsonb, 'categories', '{}'::jsonb, 'price_max', null, 'options', '[]'::jsonb, 'brands', '[]'::jsonb, 'sale', 0)
         else jsonb_build_object(
           'tags', coalesce((select jsonb_agg(jsonb_build_object('tag', key, 'count', count) order by count desc, key collate "C")
                               from (select key, count from product_facets where shop_id = p_shop_id and kind = 'tag'
                                      order by count desc, key collate "C" limit least(greatest(coalesce(p_tag_limit, 200), 1), 1000)) t), '[]'::jsonb),
           'categories', coalesce((select jsonb_object_agg(key, count) from product_facets where shop_id = p_shop_id and kind = 'category'), '{}'::jsonb),
           'price_max', (select nullif(coalesce(p.list_price_jpy, -1), -1) from products p
                          where p.shop_id = p_shop_id and p.published and (p.audience_id is null or p.audience_mode = 'buy')
                          order by coalesce(p.list_price_jpy, -1) desc, p.id desc limit 1),
           'options', coalesce((select jsonb_agg(jsonb_build_object('key', key, 'value', value, 'count', n) order by key, n desc, value collate "C")
                                  from (select key, value, n from (
                                          select o.key, o.value, count(*)::integer as n,
                                                 row_number() over (partition by o.key order by count(*) desc, o.value collate "C") as rn
                                            from product_option_stock o join products p on p.id = o.product_id
                                           where o.shop_id = p_shop_id and p.published and (p.audience_id is null or p.audience_mode = 'buy')
                                           group by o.key, o.value) y
                                         where rn <= 50) x), '[]'::jsonb),
           'brands', coalesce((select jsonb_agg(jsonb_build_object('brand', key, 'count', count) order by count desc, key collate "C")
                                 from (select key, count from product_facets where shop_id = p_shop_id and kind = 'brand'
                                        order by count desc, key collate "C" limit 100) b), '[]'::jsonb),
           -- セール中の公開の商品の数（0184、部分インデックス products_list_sale）
           'sale', (select count(*)::integer from products p
                     where p.shop_id = p_shop_id and p.published and p.has_sale and (p.audience_id is null or p.audience_mode = 'buy')))
         end;
$$;
revoke execute on function product_public_facets(uuid, integer) from public;
grant execute on function product_public_facets(uuid, integer) to anon, authenticated, service_role;

insert into banto_migrations (version) values ('0184_product_sale_filter');
