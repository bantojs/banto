-- 0190: 会員限定の商品を「ふつうの一覧」に混ぜない会員の条件と、その条件の商品だけの一覧（docs/audiences.md「会員限定の商品」）。
--   - shops.settings.audiences_list_exclude: 会員の条件の id の並び（50 まで）。選んだ条件の「見せる相手を絞る」商品は、条件に合う会員にも
--     ふつうの一覧（すべての商品・検索・カテゴリー・タグ・絞り込み、ヘッドレスの一覧）に足さない。件数・ページ送りもその後の数。
--     商品ページ・カート・購入手続き・本文の「商品を並べる」（::: products）は今までどおり。だれにでも見せる商品（buy）は今までどおり一覧に出る
--   - product_member_list: p_list（ふつうの一覧として読む）と p_audience（その条件の商品だけの一覧、/products?audience=。会員がその条件に
--     合うときだけ）を足す。判定は DB（読み取りの道を問わない）
--   - banto_product_list: p_audience_only を足す（0187 の定義に 1 つ足しただけ）
--   - 書けるのは項目 marketing（banto_shop_settings_perm）。形は banto_audiences_list_exclude_guard（このショップの会員の条件の id だけ）

-- 混ぜない条件（設定の値のうち、uuid の形のものだけ）
create or replace function banto_list_excluded_audiences(p_shop_id uuid)
returns uuid[]
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(array_agg(x::uuid), '{}'::uuid[])
    from shops s, jsonb_array_elements_text(case when jsonb_typeof(s.settings->'audiences_list_exclude') = 'array' then s.settings->'audiences_list_exclude' else '[]'::jsonb end) x
   where s.id = p_shop_id and x ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
$$;
revoke execute on function banto_list_excluded_audiences(uuid) from public, anon, authenticated;

-- 設定の形: 並び・50 まで・重ならない・このショップの会員の条件の id だけ（運営者が書くとき）
create or replace function banto_audiences_list_exclude_guard()
returns trigger language plpgsql security definer set search_path = public as $$
declare v jsonb := new.settings->'audiences_list_exclude';
begin
  if v is null or v is not distinct from old.settings->'audiences_list_exclude' then return new; end if;
  if jsonb_typeof(v) <> 'array' or jsonb_array_length(v) > 50
     or exists (select 1 from jsonb_array_elements(v) e where jsonb_typeof(e) <> 'string'
                  or not (e #>> '{}') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  or not exists (select 1 from audiences a where a.id = (e #>> '{}')::uuid and a.shop_id = new.id))
     or (select count(*) from jsonb_array_elements_text(v)) <> (select count(distinct x) from jsonb_array_elements_text(v) x) then
    raise exception 'invalid_audiences_list_exclude' using errcode = '22023';
  end if;
  return new;
end;
$$;
revoke execute on function banto_audiences_list_exclude_guard() from public, anon, authenticated;
drop trigger if exists shops_audiences_list_exclude_guard on shops;
create trigger shops_audiences_list_exclude_guard before update of settings on shops
  for each row execute function banto_audiences_list_exclude_guard();

-- 設定の鍵ごとの項目（0165 と同じ。audiences_list_exclude を足す）
create or replace function banto_shop_settings_perm(p_key text, p_module text)
returns text
language sql
immutable
as $$
  select case
    when p_key = 'modules' then case p_module
      when 'coupons' then 'marketing' when 'dialogs' then 'marketing' when 'audiences' then 'marketing' when 'product_feed' then 'marketing'
      when 'inquiries' then 'support'
      when 'pages' then 'content' when 'blog' then 'content'
      when 'care_labels' then 'catalog' when 'size_charts' then 'catalog' when 'embed' then 'catalog' when 'woo_import' then 'catalog'
      when 'event_relay' then 'integrations' when 'line_login' then 'integrations' when 'google_login' then 'integrations' when 'passkey' then 'integrations'
      when 'shipping_labels' then 'orders'
      when 'store_tryon' then 'stores'
      when 'favorites' then 'customers'
      when 'member_news' then 'marketing'
      else null end
    when p_key in ('headless', 'oauth') then 'integrations'
    when p_key = 'page_layouts' then 'content'
    when p_key = 'product_fields' then 'catalog'
    when p_key = 'customer_fields' then 'customers'
    when p_key = 'audiences_list_exclude' then 'marketing'
    when p_key = 'views_orders' then 'orders'
    when p_key = 'views_customers' then 'customers'
    when p_key = 'views_products' then 'catalog'
    when p_key = 'views_inquiries' then 'support'
    when p_key in ('members_login_limits', 'checkout', 'inquiries', 'order_lookup', 'line_marketing_limit', 'storefront',
                   'members_password', 'members_enabled', 'marketing_consent', 'images', 'store_tryon', 'legal_links',
                   'checkout_members_only') then 'admin'
    else null end;
$$;
revoke execute on function banto_shop_settings_perm(text, text) from public, anon, authenticated;

drop function if exists product_public_list(uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, text[], integer, integer, jsonb, boolean, jsonb);
drop function if exists product_member_list(uuid, uuid, integer, uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, text[], integer, integer, jsonb, boolean, jsonb);
drop function if exists banto_product_list(uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, uuid[], text[], integer, integer, jsonb, boolean, jsonb);

-- ---------- 一覧（0187 と同じ。p_audience_only: 見る人の条件（p_audiences）の商品だけ） ----------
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
  p_sale boolean default null,
  p_attrs jsonb default null,
  p_audience_only boolean default false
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
  v_attr_keys text[];
  v_attrs_where text := '';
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
  -- 独自項目（0187、{ "<key>": ["値", …] }）。同じ鍵はどれか、鍵どうしはすべて。使える鍵は「絞り込みに使う」の印のある公開の選択肢の項目だけ
  if p_attrs is not null and p_attrs <> '{}'::jsonb then
    if jsonb_typeof(p_attrs) <> 'object' then raise exception 'invalid_attr_filter' using errcode = '22023'; end if;
    v_attr_keys := banto_attr_filter_keys(v_settings);
    -- 絞り込みに使えない鍵は黙って外す（定義の印を外した直後、Worker の覚えたショップ行が古いあいだに 500 にしない。SQL は使える鍵だけで組む）
    p_attrs := coalesce((select jsonb_object_agg(f.key, f.value) from jsonb_each(p_attrs) f where f.key = any(v_attr_keys)), '{}'::jsonb);
    if (select count(*) from jsonb_object_keys(p_attrs)) > 3 then raise exception 'invalid_attr_filter' using errcode = '22023'; end if;
    if exists (select 1 from jsonb_each(p_attrs) f
                where jsonb_typeof(f.value) <> 'array'
                   or jsonb_array_length(f.value) = 0 or jsonb_array_length(f.value) > 10
                   or exists (select 1 from jsonb_array_elements(f.value) v where jsonb_typeof(v) <> 'string' or char_length(v #>> '{}') > 100)) then
      raise exception 'invalid_attr_filter' using errcode = '22023';
    end if;
    -- 値ごとに「含む」（@>、GIN の products_list_attributes が効く）。値は %L で文字にして埋める
    select coalesce(string_agg('(' || (select string_agg(format('p.attributes @> %L::jsonb', jsonb_build_object(f.key, v #>> '{}')), ' or ')
                                         from jsonb_array_elements(f.value) v) || ')', ' and '), '')
      into v_attrs_where
      from jsonb_each(p_attrs) f;
  end if;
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
     and cardinality(v_tags) = 0 and p_category_ids is null and p_brand is null and not coalesce(p_sale, false) and v_attrs_where = '' then
    raise exception 'q_too_short' using errcode = '22023';
  end if;
  select coalesce(array_agg('%' || replace(replace(replace(w, '\', '\\'), '%', '\%'), '_', '\_') || '%' order by ord), '{}') into v_likes
    from unnest(v_words) with ordinality t(w, ord);

  -- 見せない商品（0098）は、見る人が合う会員の条件（p_audiences）のものだけ
  v_where := 'p.shop_id = $1 and p.published and (p.audience_id is null or p.audience_mode = ''buy'' or p.audience_id = any($8))'
    -- その条件の商品だけの一覧（0190、/products?audience=）: p_audiences の条件の付いた商品だけ（空なら何も出ない）
    || case when coalesce(p_audience_only, false) then ' and p.audience_id = any($8)' else '' end
    || case when cardinality(v_tags) > 0 then ' and p.tags @> $10' else '' end
    || case when p_category_ids is not null then ' and (p.category_id = any($3) or p.extra_category_ids && $3)' else '' end
    || case when p_brand is not null then ' and p.brand = $4' else '' end
    || case when p_updated_since is not null then ' and p.updated_at > $6' else '' end
    || case when coalesce(p_sale, false) then ' and p.has_sale' else '' end
    || case when v_attrs_where <> '' then ' and ' || v_attrs_where else '' end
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
revoke execute on function banto_product_list(uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, uuid[], text[], integer, integer, jsonb, boolean, jsonb, boolean) from public, anon, authenticated;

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
  p_sale boolean default null,
  p_attrs jsonb default null
)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select banto_product_list(p_shop_id, p_sort, p_limit, p_after, p_offset, p_tag, p_category_ids, p_brand, p_q, p_updated_since, p_count, '{}'::uuid[], p_tags, p_price_min, p_price_max, p_options, p_sale, p_attrs);
$$;
revoke execute on function product_public_list(uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, text[], integer, integer, jsonb, boolean, jsonb) from public;
grant execute on function product_public_list(uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, text[], integer, integer, jsonb, boolean, jsonb) to anon, authenticated, service_role;

create or replace function product_member_list(
  p_shop_id uuid, p_customer_id uuid, p_epoch integer, p_session_id uuid,
  p_sort text default 'new', p_limit integer default 24, p_after jsonb default null, p_offset integer default 0,
  p_tag text default null, p_category_ids uuid[] default null, p_brand text default null, p_q text default null,
  p_updated_since timestamptz default null, p_count boolean default false,
  p_tags text[] default null, p_price_min integer default null, p_price_max integer default null, p_options jsonb default null,
  p_sale boolean default null, p_attrs jsonb default null,
  p_list boolean default false, p_audience uuid default null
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
  if p_audience is not null then
    -- その条件の商品だけの一覧: 会員がその条件に合うときだけ（合わなければ何も出ない）
    v_aud := case when p_audience = any(v_aud) then array[p_audience] else '{}'::uuid[] end;
    return banto_product_list(p_shop_id, p_sort, p_limit, p_after, p_offset, p_tag, p_category_ids, p_brand, p_q, p_updated_since, p_count, v_aud, p_tags, p_price_min, p_price_max, p_options, p_sale, p_attrs, true);
  end if;
  if coalesce(p_list, false) then
    -- ふつうの一覧（すべての商品・検索・カテゴリー・タグ・絞り込み）: ショップが「混ぜない」に選んだ条件の商品は足さない
    v_aud := array(select a from unnest(v_aud) a where a <> all(banto_list_excluded_audiences(p_shop_id)));
  end if;
  return banto_product_list(p_shop_id, p_sort, p_limit, p_after, p_offset, p_tag, p_category_ids, p_brand, p_q, p_updated_since, p_count, v_aud, p_tags, p_price_min, p_price_max, p_options, p_sale, p_attrs, false);
end;
$$;
revoke execute on function product_member_list(uuid, uuid, integer, uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, text[], integer, integer, jsonb, boolean, jsonb, boolean, uuid) from public, anon, authenticated;
grant execute on function product_member_list(uuid, uuid, integer, uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, text[], integer, integer, jsonb, boolean, jsonb, boolean, uuid) to service_role;

insert into banto_migrations (version) values ('0190_list_exclude_audiences');
