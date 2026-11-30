-- 0186_hook_delivery_retry: 連携の画面から、失敗した（failed）配信を運営者が選んで送り直す。前方専用。メンテナの決定 2026-11-30（docs/hooks.md §5「失敗した配信を送り直す」）。
--   hooks は 1 件 5 回まで送り直して failed になる（0002）。外部の不調で諦めた配信（取引の知らせを含む）を、運営者の判断で救えるようにする。
--   - hook_deliveries_retry: 項目 integrations の人だけ。その連携の failed の配信だけを pending に戻し、回数を 0 にする（もう一度 5 回の機会）。
--     選んだ配信（100 件まで）か、選ばなければその連携の failed の新しいものから 100 件
--   - 止めた連携の配信は戻さない（取り出されないので）
--   - LINE だけで受け取る知らせ（0176）で、もうメールへ配り直した配信は戻さない（二重に届かせない）
--   - 監査ログに連携ごとの件数を残す（書き込みはこの関数だけが failed を pending に戻すので、関数の中で書く。0177 の line_test_recipient と同じ形）
--   中身（payload）は変えない。送り直した時点の注文・会員の状態はプラグインが API で読む（hooks のペイロードは id と最小限だけ）

create or replace function hook_deliveries_retry(p_shop_id uuid, p_endpoint_id uuid, p_ids uuid[] default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare v_ep hook_endpoints%rowtype; v_retried integer; v_asked integer; v_failed integer;
begin
  if auth.uid() is null or not banto_shop_perm(p_shop_id, 'integrations') then
    raise exception 'not_permitted' using errcode = '42501';
  end if;
  select * into v_ep from hook_endpoints where id = p_endpoint_id and shop_id = p_shop_id;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  if not v_ep.enabled then raise exception 'endpoint_disabled' using errcode = '22023'; end if;
  if p_ids is not null and cardinality(p_ids) > 100 then raise exception 'too_many_deliveries' using errcode = '22023'; end if;

  -- 選んだもののうち、その連携の failed の数（戻さなかった数を返すため）
  select count(*) into v_failed from hook_deliveries d
   where d.shop_id = p_shop_id and d.endpoint_id = p_endpoint_id and d.status = 'failed' and (p_ids is null or d.id = any(p_ids));
  v_asked := least(v_failed, 100);

  with target as (
    select d.id from hook_deliveries d
     where d.shop_id = p_shop_id and d.endpoint_id = p_endpoint_id and d.status = 'failed'
       and (p_ids is null or d.id = any(p_ids))
       -- LINE だけで受け取る知らせでメールへ配り直した配信は戻さない（0176 の fallback_of）
       and not exists (select 1 from hook_deliveries f where f.payload ? 'fallback_of' and f.payload->>'fallback_of' = d.id::text)
     order by d.created_at desc
     limit 100
     for update
  ), upd as (
    update hook_deliveries d
       set status = 'pending', attempts = 0, next_attempt_at = now()
      from target t
     where d.id = t.id
    returning d.id
  )
  select count(*) into v_retried from upd;

  if v_retried > 0 then
    perform banto_audit(banto_shop_org(p_shop_id), p_shop_id, 'hook_delivery.retried', 'hook_endpoint', p_endpoint_id::text, jsonb_build_object('count', v_retried));
  end if;
  return jsonb_build_object('retried', v_retried, 'skipped', greatest(v_asked - v_retried, 0));
end;
$$;
revoke execute on function hook_deliveries_retry(uuid, uuid, uuid[]) from public, anon;
grant execute on function hook_deliveries_retry(uuid, uuid, uuid[]) to authenticated;

insert into banto_migrations (version) values ('0186_hook_delivery_retry');
