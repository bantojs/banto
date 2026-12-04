-- Banto 0194_line_member_prefs: LINE と結びついた会員の 3 つ（メンテナの決定 2026-12-04、docs/line.md）。前方専用。
--
-- A. 公式アカウントの友だちか（customers.line_friend、null = 分からない）
--    覚えるだけ。確かめるのは Worker（LINE でログイン・連携した応答の後に、ショップのチャネルアクセストークンで
--    GET /v2/bot/profile/{userId} を 1 回）と、LINE で送る口（line:send）の結果（line_messages の sent / not_friend をトリガーで写す）。
--    会員ページを開くリクエストの途中では LINE に問い合わせない。LINE の利用者 ID は外へ出さない（値は真偽と日時だけ）。
--    LINE の結びつきを外した・ショップのトークンを消したら null に戻す。
-- B. ご注文のお知らせを「メールだけ」（customers.notice_channel = 'mail'）
--    0176 の延長。hooks を積むときに 1 回だけ決め、メールが確かに送れるとき（会員のアドレスがある・メール通知が有効でその出来事を受け取る・
--    skip_orders / skip_tryon で止めていない）だけ payload に notice_mail_only を書く。同梱の「LINE で購入者に知らせる」は印のある知らせを送らない。
--    送れないときは印を付けず、今まで通り LINE も送る（何も届かない状態を作らない）。
-- C. LINE で宣伝を受け取る同意（customers.line_marketing_consent、null = 決めていない → 送る）
--    0050 と同じ線: true は本人の行為だけ、false は本人・運営者・API のどこからでも。false の会員には line:send が declined を返して送らない
--    （月の上限にも数えない）。line:send はすべて宣伝の扱い（取引の知らせは同梱プラグインが送り、この同意は効かない）。

-- ---------- 列 ----------
alter table customers add column if not exists line_friend boolean;
alter table customers add column if not exists line_friend_checked_at timestamptz;
alter table customers add column if not exists line_marketing_consent boolean;
alter table customers add column if not exists line_marketing_consent_at timestamptz;
alter table customers add column if not exists line_marketing_consent_source text check (line_marketing_consent_source in ('account', 'api', 'admin'));
grant select (line_friend, line_friend_checked_at, line_marketing_consent, line_marketing_consent_at, line_marketing_consent_source) on customers to authenticated;
alter table customers drop constraint if exists customers_notice_channel_check;
alter table customers add constraint customers_notice_channel_check check (notice_channel in ('all', 'line', 'mail'));
alter table line_messages drop constraint if exists line_messages_status_check;
alter table line_messages add constraint line_messages_status_check check (status in ('pending', 'sent', 'no_line', 'not_friend', 'failed', 'declined'));

-- ---------- A. 友だちか ----------
-- Worker（service_role）が確かめた結果を書く。LINE と結びついた会員だけ（結びつきが無ければ何もしない）
create or replace function member_line_friend_record(p_shop_id uuid, p_customer_id uuid, p_friend boolean)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'member_line_friend_record: service_role only' using errcode = '42501';
  end if;
  if p_friend is null then raise exception 'invalid_line_friend'; end if;
  update customers c set line_friend = p_friend, line_friend_checked_at = now()
   where c.shop_id = p_shop_id and c.id = p_customer_id
     and exists (select 1 from member_identities i where i.shop_id = c.shop_id and i.customer_id = c.id and i.provider = 'line');
  return found;
end;
$$;
revoke execute on function member_line_friend_record(uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function member_line_friend_record(uuid, uuid, boolean) to service_role;

-- LINE で送る口の結果（sent = 友だち、not_friend = 友だちでない・ブロック中）を写す。問い合わせはもう済んでいるので往復は増えない
create or replace function banto_line_messages_friend()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.customer_id is not null and new.status in ('sent', 'not_friend') and (tg_op = 'INSERT' or old.status is distinct from new.status) then
    update customers set line_friend = (new.status = 'sent'), line_friend_checked_at = now()
     where shop_id = new.shop_id and id = new.customer_id;
  end if;
  return null;
end;
$$;
revoke execute on function banto_line_messages_friend() from public, anon, authenticated, service_role;
drop trigger if exists line_messages_friend on line_messages;
create trigger line_messages_friend after insert or update of status on line_messages for each row execute function banto_line_messages_friend();

-- LINE の結びつきを外したら、その会員の値を消す
create or replace function banto_line_identity_gone()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if old.provider = 'line' then
    update customers set line_friend = null, line_friend_checked_at = null
     where shop_id = old.shop_id and id = old.customer_id and line_friend is not null;
  end if;
  return null;
end;
$$;
revoke execute on function banto_line_identity_gone() from public, anon, authenticated, service_role;
drop trigger if exists member_identities_line_gone on member_identities;
create trigger member_identities_line_gone after delete on member_identities for each row execute function banto_line_identity_gone();

-- ショップのチャネルアクセストークンを消したら、そのショップの値を消す（どの公式アカウントの友だちかが分からなくなるため）
create or replace function banto_line_token_gone()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if old.purpose = 'line_messaging' and exists (select 1 from shops where id = old.shop_id) then
    update customers set line_friend = null, line_friend_checked_at = null where shop_id = old.shop_id and line_friend is not null;
  end if;
  return null;
end;
$$;
revoke execute on function banto_line_token_gone() from public, anon, authenticated, service_role;
drop trigger if exists shop_secret_boxes_line_gone on shop_secret_boxes;
create trigger shop_secret_boxes_line_gone after delete on shop_secret_boxes for each row execute function banto_line_token_gone();
-- 入れ直した（別の公式アカウントのトークンかもしれない）ときも分からないに戻す。shop_secret_save は on conflict で書き換えるので delete は通らない
drop trigger if exists shop_secret_boxes_line_replaced on shop_secret_boxes;
create trigger shop_secret_boxes_line_replaced after update of secret_box on shop_secret_boxes for each row
  when (old.secret_box is distinct from new.secret_box) execute function banto_line_token_gone();

-- 友だちの状態は LINE の側の事実で、会員の情報の変更ではない。updated_at（AI 用 API の updated_since で外へ写す目印）を動かさない
-- （0133 を差し替え: 外す列に line_friend・line_friend_checked_at を足す）
create or replace function banto_customers_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if (to_jsonb(new) - array['orders_count', 'total_spent_jpy', 'last_order_at', 'updated_at', 'line_friend', 'line_friend_checked_at'])
     is distinct from (to_jsonb(old) - array['orders_count', 'total_spent_jpy', 'last_order_at', 'updated_at', 'line_friend', 'line_friend_checked_at']) then
    new.updated_at := now();
  end if;
  return new;
end;
$$;
revoke execute on function banto_customers_updated_at() from public, anon, authenticated;

-- ---------- B. メールだけ ----------
-- メールで確かに送れるか: 会員のアドレスがあり、「メール通知」が有効で（p_event があれば）その出来事を受け取り、
-- 注文（試着）のメールを止めていない。p_event が null なら注文のメールで決める（会員ページで選べるか）
create or replace function banto_notice_mail_ready(p_shop_id uuid, p_customer_id uuid, p_event text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select p_customer_id is not null
     and exists (select 1 from customers c where c.shop_id = p_shop_id and c.id = p_customer_id and coalesce(btrim(c.email), '') <> '')
     and exists (select 1 from hook_endpoints e where e.shop_id = p_shop_id and e.enabled
                  and e.url = 'https://banto.invalid/plugins/email_resend'
                  and (p_event is null or p_event = any(e.events))
                  and coalesce(e.settings->>(case when p_event like 'tryon.%' then 'skip_tryon' else 'skip_orders' end), '') <> 'true');
$$;
revoke execute on function banto_notice_mail_ready(uuid, uuid, text) from public, anon, authenticated, service_role;

-- 0181 の印の付け方（0176 + お支払いのお願い）に「メールだけ」を足す（積むときに 1 回だけ決める）
create or replace function banto_notice_line_mark()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare v_customer uuid; v_channel text;
begin
  if new.event not in ('order.created', 'order.paid', 'order.shipped', 'tryon.requested', 'tryon.updated', 'checkout.payment_pending')
     or new.payload ? 'notice_line_only' or new.payload ? 'notice_mail_only' or new.payload ? 'fallback_of' then
    return new;
  end if;
  if new.event = 'order.created' and coalesce(new.payload->>'payment_status', '') <> 'unpaid' then return new; end if;
  if not exists (select 1 from hook_endpoints e where e.shop_id = new.shop_id and e.enabled
                  and e.url = 'https://banto.invalid/plugins/line_buyer_notify' and new.event = any(e.events)) then
    return new;
  end if;
  if new.event = 'checkout.payment_pending' then
    -- 0181: お支払いのお願い。予約の会員（ゲストは印を付けない）
    if coalesce(new.payload->>'reservation_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return new; end if;
    select r.customer_id into v_customer from reservations r where r.id = (new.payload->>'reservation_id')::uuid and r.shop_id = new.shop_id;
  elsif new.event like 'order.%' then
    if coalesce(new.payload->>'order_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return new; end if;
    select o.customer_id into v_customer from orders o where o.id = (new.payload->>'order_id')::uuid and o.shop_id = new.shop_id;
  else
    if coalesce(new.payload->>'request_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return new; end if;
    select r.customer_id into v_customer from tryon_requests r where r.id = (new.payload->>'request_id')::uuid and r.shop_id = new.shop_id;
  end if;
  if v_customer is null then return new; end if;
  select c.notice_channel into v_channel from customers c where c.shop_id = new.shop_id and c.id = v_customer;
  if v_channel = 'line' and banto_notice_line_ready(new.shop_id, v_customer, new.event) then
    new.payload := new.payload || jsonb_build_object('notice_line_only', true);
  elsif v_channel = 'mail' and banto_notice_mail_ready(new.shop_id, v_customer, new.event) then
    new.payload := new.payload || jsonb_build_object('notice_mail_only', true);
  end if;
  return new;
end;
$$;
revoke execute on function banto_notice_line_mark() from public, anon, authenticated, service_role;

-- 本人だけが選ぶ（0176 を差し替え: mail を足す。line は LINE で知らせているとき、mail はメールで確かに送れるときだけ）
create or replace function member_set_notice_channel(p_shop_id uuid, p_customer_id uuid, p_epoch integer, p_channel text)
returns text
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'member_set_notice_channel: service_role only' using errcode = '42501';
  end if;
  if p_channel is null or p_channel not in ('all', 'line', 'mail') then raise exception 'invalid_notice_channel'; end if;
  if not exists (select 1 from customers where shop_id = p_shop_id and id = p_customer_id and session_epoch = p_epoch) then
    return 'invalid';
  end if;
  -- 「メールだけ」も LINE で知らせているショップの LINE と結びついた会員だけ（ほかの会員は「すべて」と同じ）
  if p_channel <> 'all' and not banto_notice_line_ready(p_shop_id, p_customer_id, null) then
    return 'line_unavailable';
  end if;
  if p_channel = 'mail' and not banto_notice_mail_ready(p_shop_id, p_customer_id, null) then
    return 'mail_unavailable';
  end if;
  update customers set notice_channel = p_channel where shop_id = p_shop_id and id = p_customer_id;
  return 'ok';
end;
$$;
revoke execute on function member_set_notice_channel(uuid, uuid, integer, text) from public, anon, authenticated;
grant execute on function member_set_notice_channel(uuid, uuid, integer, text) to service_role;

-- ---------- C. LINE で宣伝を受け取る同意 ----------
-- 本人（会員ページ・ヘッドレス、service_role・世代を確かめる）。LINE と結びついた会員だけ
create or replace function member_set_line_marketing_consent(p_shop_id uuid, p_customer_id uuid, p_epoch integer, p_consent boolean)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'member_set_line_marketing_consent: service_role only' using errcode = '42501';
  end if;
  if p_consent is null then raise exception 'invalid_line_marketing_consent'; end if;
  if not exists (select 1 from member_identities where shop_id = p_shop_id and customer_id = p_customer_id and provider = 'line') then
    raise exception 'line_unavailable';
  end if;
  update customers
     set line_marketing_consent = p_consent, line_marketing_consent_at = now(), line_marketing_consent_source = 'account'
   where shop_id = p_shop_id and id = p_customer_id and session_epoch = p_epoch;
  return found;
end;
$$;
revoke execute on function member_set_line_marketing_consent(uuid, uuid, integer, boolean) from public, anon, authenticated;
grant execute on function member_set_line_marketing_consent(uuid, uuid, integer, boolean) to service_role;

-- 運営者: 外す（付けることはできない）。項目 customers
create or replace function customer_line_marketing_consent_withdraw(p_shop_id uuid, p_customer_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if not banto_shop_perm(p_shop_id, 'customers') then
    raise exception 'shop_not_found' using errcode = '42501';
  end if;
  update customers
     set line_marketing_consent = false, line_marketing_consent_at = now(), line_marketing_consent_source = 'admin'
   where shop_id = p_shop_id and id = p_customer_id and line_marketing_consent is distinct from false;
  return found;
end;
$$;
revoke execute on function customer_line_marketing_consent_withdraw(uuid, uuid) from public, anon;
grant execute on function customer_line_marketing_consent_withdraw(uuid, uuid) to authenticated, service_role;

-- LINE で送る口（0105 を差し替え）: 同意を外した会員には送らない（declined、月の数に入れない。記録だけ残す）
create or replace function api_line_message_begin(p_token_hash text, p_customer_id uuid, p_key text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok api_tokens;
  v_row line_messages;
  v_line text;
  v_limit integer;
  v_count integer;
  v_done text;
begin
  v_tok := api_require(p_token_hash, 'line:send');
  if p_key is null or p_key !~ '^[A-Za-z0-9_-]{8,64}$' then raise exception 'invalid_idempotency_key'; end if;
  if p_customer_id is null or not exists (select 1 from customers where id = p_customer_id and shop_id = v_tok.shop_id) then
    raise exception 'not_found';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('line_messages|' || v_tok.shop_id::text, 0));
  select * into v_row from line_messages where shop_id = v_tok.shop_id and idem_key = p_key;
  if found then
    if v_row.customer_id is distinct from p_customer_id then raise exception 'idempotency_key_reused'; end if;
    if v_row.status in ('sent', 'no_line', 'not_friend', 'declined') then
      return jsonb_build_object('id', v_row.id, 'status', v_row.status, 'done', true);
    end if;
  end if;
  select subject into v_line from member_identities where shop_id = v_tok.shop_id and customer_id = p_customer_id and provider = 'line';
  v_done := case when v_line is null then 'no_line'
                 when (select line_marketing_consent from customers where id = p_customer_id) is false then 'declined' end;
  if v_done is not null then
    if v_row.id is null then
      insert into line_messages (shop_id, customer_id, idem_key, status) values (v_tok.shop_id, p_customer_id, p_key, v_done) returning * into v_row;
    else
      update line_messages set status = v_done, updated_at = now() where id = v_row.id returning * into v_row;
    end if;
    return jsonb_build_object('id', v_row.id, 'status', v_done, 'done', true);
  end if;
  if v_row.id is null or v_row.status = 'failed' then
    v_limit := banto_line_marketing_limit((select settings from shops where id = v_tok.shop_id));
    v_count := banto_line_month_count(v_tok.shop_id);
    if v_count >= v_limit then
      return jsonb_build_object('status', 'quota', 'done', true, 'limit', v_limit, 'count', v_count);
    end if;
  end if;
  delete from line_messages where shop_id = v_tok.shop_id and created_at < now() - interval '400 days';
  if v_row.id is null then
    insert into line_messages (shop_id, customer_id, idem_key, status) values (v_tok.shop_id, p_customer_id, p_key, 'pending') returning * into v_row;
  else
    update line_messages set status = 'pending', updated_at = now() where id = v_row.id returning * into v_row;
  end if;
  return jsonb_build_object('id', v_row.id, 'status', 'pending', 'done', false, 'shop_id', v_tok.shop_id, 'line_user_id', v_line, 'retry_key', v_row.id);
end;
$$;

-- AI 用 API の会員（0176 の定義から）: LINE で宣伝を受け取る同意を足す（customers:read。友だちかは出さない）
create or replace function api_customer_json(p_c customers)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'id', p_c.id, 'email', p_c.email, 'name', p_c.name, 'default_address', p_c.default_address,
    'external_ref', p_c.external_ref, 'attributes', coalesce(p_c.attributes, '{}'::jsonb),
    'marketing_consent', p_c.marketing_consent, 'marketing_consent_at', p_c.marketing_consent_at, 'marketing_consent_source', p_c.marketing_consent_source,
    'notice_channel', p_c.notice_channel,
    'line_marketing_consent', p_c.line_marketing_consent, 'line_marketing_consent_at', p_c.line_marketing_consent_at,
    'created_at', p_c.created_at, 'updated_at', p_c.updated_at, 'last_login_at', p_c.last_login_at,
    'orders', (select jsonb_build_object('count', count(*), 'total_jpy', coalesce(sum(o.total_jpy), 0), 'last_order_at', max(o.created_at))
                 from orders o where o.shop_id = p_c.shop_id and o.customer_id = p_c.id and o.status in ('paid', 'shipped') and o.payment_status = 'paid')
  );
$$;
revoke execute on function api_customer_json(customers) from public, anon, authenticated;

-- 会員を直す（0050 の定義から）: line_marketing_consent は false だけ受ける（true は consent_requires_person。同意は本人の行為）
create or replace function api_customer_update(p_token_hash text, p_customer_id uuid, p_values jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare v_tok api_tokens; v_c customers%rowtype; v_key text; v_name text;
begin
  v_tok := api_require(p_token_hash, 'customers:write');
  if p_values is null or jsonb_typeof(p_values) <> 'object' then raise exception 'invalid_body'; end if;
  for v_key in select jsonb_object_keys(p_values) loop
    if v_key = 'email' then raise exception 'email_change_not_allowed'; end if;
    if v_key not in ('name', 'default_address', 'attributes', 'external_ref', 'marketing_consent', 'line_marketing_consent') then raise exception 'invalid_field_%', left(v_key, 40); end if;
  end loop;
  if p_values ? 'line_marketing_consent' then
    if jsonb_typeof(p_values->'line_marketing_consent') <> 'boolean' then raise exception 'invalid_line_marketing_consent'; end if;
    if (p_values->'line_marketing_consent')::boolean then raise exception 'consent_requires_person'; end if;
  end if;
  select * into v_c from customers where shop_id = v_tok.shop_id and id = p_customer_id for update;
  if not found then raise exception 'not_found'; end if;
  if p_values ? 'name' then
    if jsonb_typeof(p_values->'name') not in ('string', 'null') then raise exception 'invalid_name'; end if;
    v_name := nullif(btrim(coalesce(p_values->>'name', '')), '');
    if length(v_name) > 200 then raise exception 'invalid_name'; end if;
    v_c.name := v_name;
  end if;
  if p_values ? 'default_address' then v_c.default_address := banto_api_address(p_values->'default_address'); end if;
  if p_values ? 'attributes' then v_c.attributes := banto_customer_attributes_merge(v_tok.shop_id, v_c.attributes, p_values->'attributes'); end if;
  if p_values ? 'external_ref' then v_c.external_ref := banto_customer_external_ref(p_values->'external_ref'); end if;
  if banto_api_consent_false(p_values) and v_c.marketing_consent is distinct from false then
    v_c.marketing_consent := false; v_c.marketing_consent_at := now(); v_c.marketing_consent_source := 'api';
  end if;
  if p_values ? 'line_marketing_consent' and v_c.line_marketing_consent is distinct from false then
    v_c.line_marketing_consent := false; v_c.line_marketing_consent_at := now(); v_c.line_marketing_consent_source := 'api';
  end if;
  begin
    update customers set name = v_c.name, default_address = v_c.default_address, attributes = v_c.attributes, external_ref = v_c.external_ref,
                         marketing_consent = v_c.marketing_consent, marketing_consent_at = v_c.marketing_consent_at, marketing_consent_source = v_c.marketing_consent_source,
                         line_marketing_consent = v_c.line_marketing_consent, line_marketing_consent_at = v_c.line_marketing_consent_at,
                         line_marketing_consent_source = v_c.line_marketing_consent_source
     where shop_id = v_tok.shop_id and id = p_customer_id
    returning * into v_c;
  exception when unique_violation then
    raise exception 'external_ref_taken';
  end;
  return api_customer_json(v_c);
end;
$$;

-- ---------- 会員ページの読み取り（0180 を差し替え: 3 つを足す。往復は増やさない） ----------
create or replace function member_get(p_shop_id uuid, p_customer_id uuid, p_epoch integer, p_with_orders boolean default false)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare v_c customers%rowtype; v_line boolean;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'member_get: service_role only' using errcode = '42501';
  end if;
  select * into v_c from customers where shop_id = p_shop_id and id = p_customer_id and session_epoch = p_epoch;
  if not found then return null; end if;
  v_line := exists (select 1 from member_identities where shop_id = p_shop_id and customer_id = v_c.id and provider = 'line');
  return jsonb_build_object(
    'customer', jsonb_build_object('id', v_c.id, 'shop_id', v_c.shop_id, 'email', v_c.email, 'name', v_c.name, 'default_address', v_c.default_address,
                                   'marketing_consent', v_c.marketing_consent,
                                   'notice_channel', v_c.notice_channel,
                                   'notice_line_available', banto_notice_line_ready(p_shop_id, v_c.id, null),
                                   -- 0194: 「メールだけ」を選べるか・公式アカウントの友だちか・LINE で宣伝を受け取るか（LINE と結びついた会員だけ。ほかは null）
                                   'notice_mail_available', banto_notice_line_ready(p_shop_id, v_c.id, null) and banto_notice_mail_ready(p_shop_id, v_c.id, null),
                                   'line_friend', case when v_line then v_c.line_friend end,
                                   'line_marketing_consent', case when v_line then v_c.line_marketing_consent end,
                                   'has_password', v_c.password_hash is not null or v_c.legacy_password_hash is not null,
                                   'providers', coalesce((select jsonb_agg(provider order by provider) from member_identities
                                                           where shop_id = p_shop_id and customer_id = v_c.id), '[]'::jsonb)),
    'orders', case when p_with_orders then coalesce((
      select jsonb_agg(o order by o.created_at desc) from (
        select id, number, status, total_jpy, shipping_jpy, coalesce(discount_jpy, 0) as discount_jpy, created_at, shipped_at, payment_status, fee_jpy, payment_provider
          from orders where shop_id = p_shop_id and customer_id = p_customer_id
         order by created_at desc limit 50) o), '[]'::jsonb) else '[]'::jsonb end,
    'pending_payments', case when p_with_orders then coalesce((
      select jsonb_agg(p order by p.created_at desc) from (
        select r.id as reservation_id, r.created_at, r.expires_at, banto_reservation_total(r) as total_jpy, r.payment_method,
               (select coalesce(jsonb_agg(jsonb_build_object('name', coalesce(pr.name, '') || case when k.name is not null and k.name <> '' then ' / ' || k.name else '' end,
                                                             'qty', (i->>'qty')::integer)), '[]'::jsonb)
                  from jsonb_array_elements(r.items) i left join skus k on k.id = (i->>'sku_id')::uuid left join products pr on pr.id = k.product_id) as items
          from reservations r
         where r.shop_id = p_shop_id and r.customer_id = p_customer_id and r.status = 'pending'
           and r.payment_session is not null and r.expires_at > now()
           and not exists (select 1 from orders o where o.reservation_id = r.id)
         order by r.created_at desc limit 10) p), '[]'::jsonb) else '[]'::jsonb end);
end;
$$;
revoke execute on function member_get(uuid, uuid, integer, boolean) from public, anon, authenticated;
grant execute on function member_get(uuid, uuid, integer, boolean) to service_role;

insert into banto_migrations (version) values ('0194_line_member_prefs');
