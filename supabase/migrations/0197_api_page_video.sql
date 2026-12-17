-- Banto 0197_api_page_video: AI 用 API からページ・記事の本文の動画（mp4）を置く（2026-12-17）
-- 前方専用。
--
-- 管理画面の編集の画面と同じ決まり（mp4 だけ・1 本 20MB まで・Worker では変換しない・置き場は pages/<ショップ>/）で、
-- POST /api/v1/media/videos から置けるようにする（メンテナの決定 2026-12-17、docs/ai-access.md「ページ・記事の画像と動画」）。
--   - Worker が置き場に書く前に、この関数でトークン（content:write）とモジュール（pages か blog）を確かめ、ショップの id を受け取る
--   - 動画はメディアライブラリ（page_media、画像の一覧）には記録しない（管理画面から置いた動画と同じ）
--   - 表紙の画像（poster）を一緒に送ったときは、画像と同じ api_page_media_add で記録する

create or replace function api_page_video_allow(p_token_hash text)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_tok api_tokens;
begin
  v_tok := api_require(p_token_hash, 'content:write');
  if not exists (select 1 from shops where id = v_tok.shop_id and (settings->'modules'->'pages' = 'true'::jsonb or settings->'modules'->'blog' = 'true'::jsonb)) then
    raise exception 'module_disabled';
  end if;
  return v_tok.shop_id;
end;
$$;
revoke execute on function api_page_video_allow(text) from public, anon, authenticated;
grant execute on function api_page_video_allow(text) to service_role;

insert into banto_migrations (version) values ('0197_api_page_video');
