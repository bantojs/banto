-- 0186_hook_delivery_retry: 連携の画面から、失敗した（failed）配信を運営者が選んで送り直す。前方専用。メンテナの決定 2026-11-30（docs/hooks.md §5「失敗した配信を送り直す」）。
--   hooks は 1 件 5 回まで送り直して failed になる（0002）。外部の不調で諦めた配信（取引の知らせを含む）を、運営者の判断で救えるようにする。
--   - hook_deliveries_retry: 項目 integrations の人だけ。その連携の failed の配信だけを pending に戻し、回数を 0 にする（もう一度 5 回の機会）。
--     選んだ配信（100 件まで）か、選ばなければその連携の failed の新しいものから 100 件
--   - 止めた連携の配信は戻さない（取り出されないので）
--   - LINE だけで受け取る知らせ（0176）で、もうメールへ配り直した配信・LINE を止めたときに失敗にした配信は戻さない（二重に・遅れて届かせない）
--   - 今はその出来事を受け取らない連携の配信は戻さない
--   - 監査ログに連携ごとの件数を残す（書き込みはこの関数だけが failed を pending に戻すので、関数の中で書く。0177 の line_test_recipient と同じ形）
--   中身（payload）は変えない。送り直した時点の注文・会員の状態はプラグインが API で読む（hooks のペイロードは id と最小限だけ）

create or replace function hook_deliveries_retry(p_shop_id uuid, p_endpoint_id uuid, p_ids uuid[] default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare v_ep hook_endpoints%rowtype; v_retried integer := 0; v_skipped integer := 0;
begin
  if auth.uid() is null or not banto_shop_perm(p_shop_id, 'integrations') then
    raise exception 'not_permitted' using errcode = '42501';
  end if;
  select * into v_ep from hook_endpoints where id = p_endpoint_id and shop_id = p_shop_id;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  if not v_ep.enabled then raise exception 'endpoint_disabled' using errcode = '22023'; end if;
  if p_ids is not null and cardinality(p_ids) > 100 then raise exception 'too_many_deliveries' using errcode = '22023'; end if;

  -- 対象: その連携の failed の配信（選んだもの、選ばなければ新しいものから 100 件）。そのうち送り直さないもの（skipped）:
  --   - LINE だけで受け取る知らせで、もうメールへ配り直したもの（0176 の fallback_of。二重に届かせない）
  --   - LINE のプラグインを止めたときに失敗にしたもの（0176 の line_disabled。有効に戻しても古い LINE を遅れて送らない）
  --   - 今はその出来事を受け取らない（連携の出来事から外したもの）
  with cand as (
    select d.id,
           (exists (select 1 from hook_deliveries f where f.payload ? 'fallback_of' and f.payload->>'fallback_of' = d.id::text)
            or coalesce(d.last_error, '') like 'line_disabled:%'
            or not (d.event = any(v_ep.events))) as excluded
      from hook_deliveries d
     where d.shop_id = p_shop_id and d.endpoint_id = p_endpoint_id and d.status = 'failed'
       and (p_ids is null or d.id = any(p_ids))
     order by d.created_at desc
     limit 100
  ), locked as (
    select d.id from hook_deliveries d join cand c on c.id = d.id
     where not c.excluded
     for update of d
  ), upd as (
    -- 回数を 0 に戻し、前の結果の文は消す（画面に「送信待ち」と古い失敗の文が並ばないように。送り直したことは監査ログに残る）
    update hook_deliveries d
       set status = 'pending', attempts = 0, next_attempt_at = now(), last_status = null, last_error = null
      from locked l
     where d.id = l.id and d.status = 'failed'
    returning d.id
  )
  select (select count(*) from upd), (select count(*) from cand where excluded) into v_retried, v_skipped;

  if v_retried > 0 then
    perform banto_audit(banto_shop_org(p_shop_id), p_shop_id, 'hook_delivery.retried', 'hook_endpoint', p_endpoint_id::text,
                        jsonb_build_object('name', v_ep.name, 'count', v_retried));
  end if;
  return jsonb_build_object('retried', v_retried, 'skipped', v_skipped);
end;
$$;
revoke execute on function hook_deliveries_retry(uuid, uuid, uuid[]) from public, anon;
grant execute on function hook_deliveries_retry(uuid, uuid, uuid[]) to authenticated;

insert into banto_migrations (version) values ('0186_hook_delivery_retry');
