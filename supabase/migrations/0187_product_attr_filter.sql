-- 0187_product_attr_filter: お店の一覧を商品の独自項目で絞る（?filter.p.m.custom.<鍵>=<値>）。前方専用。メンテナの決定 2026-11-30（docs/storefront.md「URL」）。
--   - 絞り込みに使えるのは、項目の定義（shops.settings.product_fields）で「絞り込みに使う」（filter: true）の印を付けた公開の選択肢（select）の項目だけ
--     （非公開の値で絞らせない。自由な文字の項目で件数の行を増やさない）
--   - 同じ鍵はどれか、鍵どうしはすべて（選択肢の 0153 と同じ）。鍵は 3 つまで、1 つの鍵の値は 10 まで
--   - banto_product_list / product_public_list / product_member_list に p_attrs（関数の形が変わるので前の形は消す）
--   - 件数はタグ・ブランドと同じ product_facets（kind 'attr'、key は「鍵:値」）。商品の文単位のトリガーが差分で数え、定義の印が変わったらそのショップを数え直す
--   - product_public_facets に attrs（鍵ごとに多い順に 50 まで）

alter table product_facets drop constraint if exists product_facets_kind_check;
alter table product_facets add constraint product_facets_kind_check check (kind in ('tag', 'category', 'brand', 'attr'));

-- 絞り込みに使う独自項目の鍵（定義の印 filter: true の公開の選択肢の項目）
create or replace function banto_attr_filter_keys(p_settings jsonb)
returns text[]
language sql
immutable
set search_path = public
as $$
  select coalesce(array_agg(f->>'key'), '{}')
    from jsonb_array_elements(case when jsonb_typeof(p_settings->'product_fields') = 'array' then p_settings->'product_fields' else '[]'::jsonb end) f
   where jsonb_typeof(f) = 'object' and f->>'type' = 'select' and f->'filter' = 'true'::jsonb and f->'public' is distinct from 'false'::jsonb
     and coalesce(f->>'key', '') ~ '^[a-z][a-z0-9_]{0,39}$';
$$;
revoke execute on function banto_attr_filter_keys(jsonb) from public, anon, authenticated;

-- ---------- 項目の定義の形（0145 と同じ。filter を足す） ----------
create or replace function banto_field_defs_norm(p jsonb, p_kind text)
returns jsonb
language plpgsql
immutable
set search_path = public
as $$
declare
  v_out jsonb := '[]'::jsonb; v_row jsonb; v_i integer := 0; v_key text; v_type text; v_label text; v_opts jsonb; v_opt jsonb;
  v_public boolean; v_card boolean; v_filter boolean; v_keys text[] := '{}'; v_item jsonb;
begin
  if p_kind not in ('product', 'customer') then raise exception 'invalid_fields:kind'; end if;
  if p is null or jsonb_typeof(p) <> 'array' then raise exception 'invalid_fields:not_array' using errcode = '22023'; end if;
  if jsonb_array_length(p) > 150 then raise exception 'invalid_fields:too_many' using errcode = '22023'; end if;
  for v_row in select value from jsonb_array_elements(p) loop
    v_i := v_i + 1;
    if jsonb_typeof(v_row) <> 'object' then raise exception 'invalid_fields:%:not_object', v_i using errcode = '22023'; end if;
    if exists (select 1 from jsonb_object_keys(v_row) k where k not in ('key', 'label', 'type', 'options', 'public', 'card', 'filter')) then
      raise exception 'invalid_fields:%:unknown_property', v_i using errcode = '22023';
    end if;
    v_key := case when jsonb_typeof(v_row->'key') = 'string' then v_row->>'key' end;
    if v_key is null or v_key !~ '^[a-z][a-z0-9_]{0,39}$' then raise exception 'invalid_fields:%:key', v_i using errcode = '22023'; end if;
    if v_key = any(v_keys) then raise exception 'invalid_fields:%:duplicate_key', v_i using errcode = '22023'; end if;
    v_keys := v_keys || v_key;
    v_type := case when jsonb_typeof(v_row->'type') = 'string' then v_row->>'type' end;
    if v_type is null or v_type not in ('text', 'textarea', 'number', 'url', 'select', 'image')
       or (p_kind = 'customer' and v_type = 'image') then
      raise exception 'invalid_fields:%:type', v_i using errcode = '22023';
    end if;
    if v_row ? 'label' and jsonb_typeof(v_row->'label') <> 'null' then
      if jsonb_typeof(v_row->'label') <> 'string' then raise exception 'invalid_fields:%:label', v_i using errcode = '22023'; end if;
      v_label := banto_js_trim(v_row->>'label');
      if v_label = '' or char_length(v_label) > 60 then raise exception 'invalid_fields:%:label', v_i using errcode = '22023'; end if;
    else
      v_label := v_key;
    end if;
    v_opts := null;
    if v_row ? 'options' and jsonb_typeof(v_row->'options') <> 'null' then
      if v_type <> 'select' then raise exception 'invalid_fields:%:options_not_select', v_i using errcode = '22023'; end if;
      if jsonb_typeof(v_row->'options') <> 'array' or jsonb_array_length(v_row->'options') > 50 then
        raise exception 'invalid_fields:%:options', v_i using errcode = '22023';
      end if;
      v_opts := '[]'::jsonb;
      for v_opt in select value from jsonb_array_elements(v_row->'options') loop
        if jsonb_typeof(v_opt) <> 'string' or banto_js_trim(v_opt #>> '{}') = '' or char_length(banto_js_trim(v_opt #>> '{}')) > 60 then
          raise exception 'invalid_fields:%:options', v_i using errcode = '22023';
        end if;
        v_opts := v_opts || to_jsonb(banto_js_trim(v_opt #>> '{}'));
      end loop;
    end if;
    if v_row ? 'public' and jsonb_typeof(v_row->'public') not in ('boolean', 'null') then raise exception 'invalid_fields:%:public', v_i using errcode = '22023'; end if;
    if v_row ? 'card' and jsonb_typeof(v_row->'card') not in ('boolean', 'null') then raise exception 'invalid_fields:%:card', v_i using errcode = '22023'; end if;
    if v_row ? 'filter' and jsonb_typeof(v_row->'filter') not in ('boolean', 'null') then raise exception 'invalid_fields:%:filter', v_i using errcode = '22023'; end if;
    v_filter := coalesce((v_row->>'filter')::boolean, false);
    if p_kind = 'customer' then
      -- 会員の項目はお客様の画面に出さない（src/customers/fields.ts と同じ）
      if coalesce((v_row->>'public')::boolean, false) then raise exception 'invalid_fields:%:public', v_i using errcode = '22023'; end if;
      if coalesce((v_row->>'card')::boolean, false) then raise exception 'invalid_fields:%:card', v_i using errcode = '22023'; end if;
      if v_filter then raise exception 'invalid_fields:%:filter', v_i using errcode = '22023'; end if;
      v_public := false; v_card := false;
    else
      v_public := coalesce((v_row->>'public')::boolean, true);
      v_card := coalesce((v_row->>'card')::boolean, false);
      if v_card and not v_public then raise exception 'invalid_fields:%:card', v_i using errcode = '22023'; end if;
      -- 絞り込みに使うのは公開の選択肢の項目だけ（0187。非公開の値で絞らせない・自由な文字で件数の行を増やさない）
      if v_filter and (not v_public or v_type <> 'select') then raise exception 'invalid_fields:%:filter', v_i using errcode = '22023'; end if;
    end if;
    v_item := jsonb_build_object('key', v_key, 'label', v_label, 'type', v_type)
              || case when v_opts is not null and v_type = 'select' then jsonb_build_object('options', v_opts) else '{}'::jsonb end
              || jsonb_build_object('public', v_public)
              || case when v_card then jsonb_build_object('card', true) else '{}'::jsonb end
              || case when v_filter then jsonb_build_object('filter', true) else '{}'::jsonb end;
    v_out := v_out || jsonb_build_array(v_item);
  end loop;
  return v_out;
end;
$$;
revoke execute on function banto_field_defs_norm(jsonb, text) from public, anon, authenticated;


-- ---------- 件数の材料（0162 と同じ。絞り込みに使う独自項目を足す） ----------
create or replace function banto_product_facet_keys(p_rows jsonb)
returns table (shop_id uuid, kind text, key text)
language sql
stable
security definer
set search_path = public
as $$
  with recursive r as (
    select (e->>'id')::uuid as id, (e->>'shop_id')::uuid as shop_id,
           case when jsonb_typeof(e->'tags') = 'array' then e->'tags' else '[]'::jsonb end as tags,
           array_remove(array[(e->>'category_id')::uuid]
                        || coalesce(array(select jsonb_array_elements_text(case when jsonb_typeof(e->'extra_category_ids') = 'array' then e->'extra_category_ids' else '[]'::jsonb end)::uuid), '{}'), null) as cats,
           nullif(e->>'brand', '') as brand,
           case when jsonb_typeof(e->'attributes') = 'object' then e->'attributes' else '{}'::jsonb end as attrs
      from jsonb_array_elements(p_rows) e
  ),
  anc(id, anc) as (
    select c.id, c.id from categories c where c.shop_id in (select distinct r.shop_id from r)
    union all
    select a.id, c.parent_id from anc a join categories c on c.id = a.anc where c.parent_id is not null
  )
  select r.shop_id, 'tag', t.value from r, lateral (select distinct value from jsonb_array_elements_text(r.tags) where value is not null) t
  union all
  select r.shop_id, 'category', x.anc::text
    from r, lateral (select distinct a.anc from unnest(r.cats) d(cid) join anc a on a.id = d.cid) x
  union all
  select r.shop_id, 'brand', r.brand from r where r.brand is not null
  union all
  -- 絞り込みに使う独自項目（0187）: 「鍵:値」（鍵は英小文字・数字・_ なので最初の : で分けられる）。文字の値だけ
  -- 鍵はショップごとに 1 回だけ求め（行 × 項目ごとに定義をなめない）、鍵から値を引く（自由な文字の項目は見ない）。鍵の無いショップは何もしない
  select r.shop_id, 'attr', fk.key || ':' || (r.attrs->>fk.key)
    from r
    join (select s.id, banto_attr_filter_keys(s.settings) as keys from shops s where s.id in (select distinct shop_id from r)) k on k.id = r.shop_id,
         lateral unnest(k.keys) fk(key)
   where cardinality(k.keys) > 0
     and jsonb_typeof(r.attrs->fk.key) = 'string' and (r.attrs->>fk.key) <> '' and char_length(r.attrs->>fk.key) <= 100;
$$;
revoke execute on function banto_product_facet_keys(jsonb) from public, anon, authenticated;

-- 数える材料の行にブランドを足す（見せない商品を数えないのは 0098 のまま）
create or replace function banto_product_facet_rows_ins()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform banto_product_facets_apply('[]'::jsonb,
    (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'shop_id', shop_id, 'tags', tags, 'category_id', category_id, 'extra_category_ids', extra_category_ids, 'brand', brand, 'attributes', attributes)), '[]')
       from new_rows where published and (audience_id is null or audience_mode = 'buy')));
  return null;
end;
$$;
create or replace function banto_product_facet_rows_upd()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform banto_product_facets_apply(
    (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'shop_id', shop_id, 'tags', tags, 'category_id', category_id, 'extra_category_ids', extra_category_ids, 'brand', brand, 'attributes', attributes)), '[]')
       from old_rows where published and (audience_id is null or audience_mode = 'buy')),
    (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'shop_id', shop_id, 'tags', tags, 'category_id', category_id, 'extra_category_ids', extra_category_ids, 'brand', brand, 'attributes', attributes)), '[]')
       from new_rows where published and (audience_id is null or audience_mode = 'buy')));
  return null;
end;
$$;
create or replace function banto_product_facet_rows_del()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform banto_product_facets_apply(
    (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'shop_id', shop_id, 'tags', tags, 'category_id', category_id, 'extra_category_ids', extra_category_ids, 'brand', brand, 'attributes', attributes)), '[]')
       from old_rows where published and (audience_id is null or audience_mode = 'buy')),
    '[]'::jsonb);
  return null;
end;
$$;

-- 作り直し（p_kind が null ならすべて）
create or replace function banto_product_facets_rebuild(p_shop_id uuid, p_kind text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare v_keys text[] := banto_attr_filter_keys((select settings from shops where id = p_shop_id));
begin
  delete from product_facets where shop_id = p_shop_id and (p_kind is null or kind = p_kind);
  if p_kind is null or p_kind = 'tag' then
    insert into product_facets (shop_id, kind, key, count)
    select p_shop_id, 'tag', t.value, count(distinct p.id)
      from products p, unnest(p.tags) t(value)
     where p.shop_id = p_shop_id and p.published and (p.audience_id is null or p.audience_mode = 'buy') and t.value is not null
     group by t.value;
  end if;
  if p_kind is null or p_kind = 'category' then
    insert into product_facets (shop_id, kind, key, count)
    with recursive anc(id, anc) as (
      select c.id, c.id from categories c where c.shop_id = p_shop_id
      union all
      select a.id, c.parent_id from anc a join categories c on c.id = a.anc where c.parent_id is not null
    )
    select p_shop_id, 'category', a.anc::text, count(distinct p.id)
      from products p
      cross join lateral unnest(array_remove(array[p.category_id] || p.extra_category_ids, null)) d(cid)
      join anc a on a.id = d.cid
     where p.shop_id = p_shop_id and p.published and (p.audience_id is null or p.audience_mode = 'buy')
     group by a.anc;
  end if;
  if p_kind is null or p_kind = 'attr' then
    insert into product_facets (shop_id, kind, key, count)
    select p_shop_id, 'attr', fk.key || ':' || (p.attributes->>fk.key), count(*)
      from unnest(v_keys) fk(key)
      join products p on p.shop_id = p_shop_id and p.published and (p.audience_id is null or p.audience_mode = 'buy')
                     and jsonb_typeof(p.attributes->fk.key) = 'string'
     where (p.attributes->>fk.key) <> '' and char_length(p.attributes->>fk.key) <= 100
     group by 1, 2, 3;
  end if;
  if p_kind is null or p_kind = 'brand' then
    insert into product_facets (shop_id, kind, key, count)
    select p_shop_id, 'brand', p.brand, count(*)
      from products p
     where p.shop_id = p_shop_id and p.published and (p.audience_id is null or p.audience_mode = 'buy') and p.brand is not null and p.brand <> ''
     group by p.brand;
  end if;
end;
$$;
revoke execute on function banto_product_facets_rebuild(uuid, text) from public, anon, authenticated;


-- 定義の印（絞り込みに使う独自項目の鍵）が変わったら、そのショップの独自項目の件数を数え直す
create or replace function banto_shops_attr_facets_refresh()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if banto_attr_filter_keys(old.settings) is distinct from banto_attr_filter_keys(new.settings) then
    perform banto_product_facets_rebuild(new.id, 'attr');
  end if;
  return null;
end;
$$;
revoke execute on function banto_shops_attr_facets_refresh() from public, anon, authenticated;
drop trigger if exists shops_attr_facets_refresh on shops;
create trigger shops_attr_facets_refresh after update of settings on shops
  for each row when (old.settings->'product_fields' is distinct from new.settings->'product_fields')
  execute function banto_shops_attr_facets_refresh();

create index if not exists products_list_attributes on products using gin (attributes jsonb_path_ops) where published;

drop function if exists product_public_list(uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, text[], integer, integer, jsonb, boolean);
drop function if exists product_member_list(uuid, uuid, integer, uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, text[], integer, integer, jsonb, boolean);
drop function if exists banto_product_list(uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, uuid[], text[], integer, integer, jsonb, boolean);

-- ---------- 一覧（0184 と同じ。独自項目の条件を足す） ----------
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
  p_attrs jsonb default null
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
revoke execute on function banto_product_list(uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, uuid[], text[], integer, integer, jsonb, boolean, jsonb) from public, anon, authenticated;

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
  p_sale boolean default null, p_attrs jsonb default null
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
  return banto_product_list(p_shop_id, p_sort, p_limit, p_after, p_offset, p_tag, p_category_ids, p_brand, p_q, p_updated_since, p_count, v_aud, p_tags, p_price_min, p_price_max, p_options, p_sale, p_attrs);
end;
$$;
revoke execute on function product_member_list(uuid, uuid, integer, uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, text[], integer, integer, jsonb, boolean, jsonb) from public, anon, authenticated;
grant execute on function product_member_list(uuid, uuid, integer, uuid, text, integer, jsonb, integer, text, uuid[], text, text, timestamptz, boolean, text[], integer, integer, jsonb, boolean, jsonb) to service_role;

-- ---------- 件数（0184 と同じ。attrs を足す: 絞り込みに使う独自項目の値ごとの公開の商品の数、鍵ごとに多い順に 50 まで） ----------
create or replace function product_public_facets(p_shop_id uuid, p_tag_limit integer default 200)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select case when not exists (select 1 from shops where id = p_shop_id and published)
              then jsonb_build_object('tags', '[]'::jsonb, 'categories', '{}'::jsonb, 'price_max', null, 'options', '[]'::jsonb, 'brands', '[]'::jsonb, 'sale', 0, 'attrs', '[]'::jsonb)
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
                     where p.shop_id = p_shop_id and p.published and p.has_sale and (p.audience_id is null or p.audience_mode = 'buy')),
           'attrs', coalesce((select jsonb_agg(jsonb_build_object('key', k, 'value', v, 'count', count) order by k, count desc, v collate "C")
                                from (select split_part(key, ':', 1) as k, substr(key, strpos(key, ':') + 1) as v, count,
                                             row_number() over (partition by split_part(key, ':', 1) order by count desc, key collate "C") as rn
                                        from product_facets where shop_id = p_shop_id and kind = 'attr') a
                               where rn <= 50), '[]'::jsonb))
         end;
$$;
revoke execute on function product_public_facets(uuid, integer) from public;
grant execute on function product_public_facets(uuid, integer) to anon, authenticated, service_role;


insert into banto_migrations (version) values ('0187_product_attr_filter');
