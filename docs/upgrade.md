# アップデート手順

Banto のアップデートは2手順です。どのバージョンからでも最新に上げられます。

1. **コードを最新にする**（GitHub のコピーを Banto に追いつかせる → Cloudflare が自動で再配置）
2. **管理画面の「アップデート」でデータベースの変更を適用する**

管理画面のダッシュボードには、現在のバージョン、GitHub 上の最新リリース、未適用の変更があるかが表示されます。

> 先にバックアップを取ることをおすすめします。Supabase の無料プランには自動バックアップがありません。

## 1. コードを最新にする

**Deploy ボタンで導入した場合**

Deploy ボタンは、あなたの GitHub に Banto の**コピー**（フォークではない、別のリポジトリ）を作り、Cloudflare をそのコピーにつなぎます。
コピーには Banto の更新が自動では届かず、フォークではないので GitHub の「Sync fork」も出ません。
次のどちらかでコピーを追いつかせると、Cloudflare が自動で再配置します（Cloudflare の画面 → Workers & Pages → あなたの Worker → デプロイ で進行を確認できます）。

コピーには Cloudflare が手を入れています: `wrangler.jsonc` の `name` がリポジトリの名前（Worker の名前）になり、`.github/workflows/` の CI が外れています。
`name` が Worker の名前と違うと Cloudflare のビルドが止まるので、下の手順はどちらも `name` だけをあなたのコピーの値に保ちます。
コピーのほかのファイルは Banto の内容で置き換わるので、**コピーを直接編集しないでください**（設定は Cloudflare の「変数とシークレット」と管理画面に置きます）。

*A. GitHub の画面だけで（おすすめ。コマンド不要）*

最初の 1 回だけ、コピーに更新用のワークフローを置きます。

1. GitHub で自分のコピーを開き、**Add file → Create new file** を押します。
2. ファイル名に `.github/workflows/sync-banto.yml` と入れ、下の内容をそのまま貼って **Commit changes** を押します。

```yaml
# Banto（bantojs/banto）の最新の main に、このコピーを追いつかせる。
# wrangler.jsonc の name（Worker の名前）だけはこのコピーの値を保つ。ほかのファイルは Banto の内容で置き換わる。
name: Banto に追いつく
on:
  workflow_dispatch:
  # 毎週自動で追いつかせるなら、次の 2 行の先頭の # を外す（月曜 3:00 UTC）
  # schedule:
  #   - cron: "0 3 * * 1"
permissions:
  contents: write
jobs:
  sync:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - name: Banto の内容に置き換える
        run: |
          set -euo pipefail
          name=$(sed -n 's/^  "name": "\([^"]*\)",$/\1/p' wrangler.jsonc | head -n 1)
          test -n "$name"
          keep=$(mktemp)
          cp .github/workflows/sync-banto.yml "$keep"
          git fetch --quiet --depth 1 https://github.com/bantojs/banto.git main
          git rm -r --quiet .
          git checkout FETCH_HEAD -- .
          rm -rf .github/workflows
          mkdir -p .github/workflows
          cp "$keep" .github/workflows/sync-banto.yml
          sed -i "0,/^  \"name\": \"banto\",\$/s//  \"name\": \"$name\",/" wrangler.jsonc
          git add -A
          if git diff --cached --quiet; then echo "すでに最新です"; exit 0; fi
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git commit --quiet -m "chore: Banto $(node -p 'require("./package.json").version') に追いつく"
          git push
```

3. 更新するときは、コピーの **Actions → Banto に追いつく → Run workflow** を押します。
   - 「すでに最新です」と出たら、更新はありません。
   - Actions が無効と出たら、コピーの **Settings → Actions → General** で Actions を許可し、「Workflow permissions」を **Read and write permissions** にします。

自動にする（`schedule` の # を外す）と、Banto の main に入った変更が週に 1 回あなたのショップに届きます（追いかけるのは `main` だけです。`staging` は次のリリースに向けて確かめている途中の版なので、追いかけないでください）。
データベースの変更（次の §2）は自動では当たりませんが、当てるまでのあいだもショップは止まりません（下の「適用するまでのあいだ」）。
MAJOR の更新を自動で受けたくない場合は、手動（Run workflow）のままにしてください。

*B. コマンドで（git を使える人）*

コピーを clone したディレクトリで、上のワークフローの `run:` の中身と同じことをします（最後の `git push` で Cloudflare が再配置します）。

**リポジトリをインポートで導入した場合（フォーク）**

GitHub でフォークを開き、**Sync fork → Update branch** を押します。フォークを編集していなければ衝突しません。

**コマンドで導入した場合**

`npm run deploy` は `scripts/deploy.mjs` を通して `wrangler deploy` します（ビルドの変数 `BANTO_PLACEMENT` があれば、Worker を DB の近くで動かす設定を足す。docs/setup.md §8）。

```bash
git pull
npm install
npm run deploy
```

## 2. データベースの変更を適用する

再配置後に管理画面（`/admin`）を開くと、「未適用のマイグレーションがあります」と出ます。**アップデート** を押し、
セットアップのときと同じく **Supabase のアクセストークン**（Account preferences → Access Tokens で発行）を貼って **適用する** を押します。トークンは保存されません。

変更は1つずつトランザクションで適用され、途中で失敗した場合はその変更だけ取り消されます（それ以前に成功した分は残ります）。
失敗したら、画面のエラーを添えて Issue で報告してください。元に戻したい場合はバックアップから復元します。

開発者は `npx supabase db push` でも適用できます。

### 適用するまでのあいだ（コードだけ新しい）

アップデートは強制しません。コードを更新したあと、データベースの変更をすぐに適用しなくても、**お店（お客様の画面）と今までの機能はそのまま動きます**。
新しい変更が必要な機能だけが、適用するまで出てきません（管理画面には「アップデートを適用すると使えます」の案内と、ダッシュボードの「未適用のマイグレーションがあります」が出ます）。

- 古いデータベースのまま動かせるのは **ひとつ前のマイナー版まで** です（例: v0.2 のコードは v0.1 のデータベースで動く。v0.3 のコードを v0.1 のデータベースで動かすことは保証しません）。マイナー版をまたいで上げるときは、間をあけずに適用してください。
- どのバージョンからでも、適用すれば最新に追いつけます（変更は順に当たります）。

### 変更ごとの注意

**連携の送信先のポート（コードの変更、データベースの変更なし）**: 外部プラグインの送信先（hooks の配信・テスト送信・マニフェストの取得・行動の中継）のポートを、指定なし・80・443・8080・8443 に限りました（画像の取り込みと同じ）。**ほかのポート（例: `https://plugin.example:9000/`）で登録してある連携は、取り込んだ時点から送られなくなります**（配信は失敗として履歴に残り、連携の一覧に「この URL には送れません」と出ます）。外部プラグインを 443 などで受けるようにして、連携の URL を直してください。「つないだ」連携（プラグインの画面から「つなぐ」で作ったもの）は URL を変えられないので、プラグインを 443 などで受けるようにしてから、外して新しくつなぎ直してください（外すとその連携のトークン・プラグインのデータ（レビューなど）・ダイアログ・お知らせも消えるので、プラグインに送り直してもらいます）。バックアップの復元では、ほかのポートの送信先も残ります（同じく送られず、一覧に知らせが出ます）。

**決済と管理画面のセッションの堅さ（コードの変更、データベースの変更なし）**:
- Stripe Connect で、ショップの接続先を別のアカウントに変えた後に、前のアカウント（まだこのプラットフォームに接続しているもの）で、このショップの予約に支払われた通知が届いたときは、注文にはせず（今までどおり）、**その支払いを支払われたアカウントで返金する**ようになりました（今までは注文も返金も無く、ログに残るだけでした）。返金できなければ 500 を返して Stripe に再送させます。その支払いで先に注文が確定していた（記録の前に落ちた再送）ときと、Banto の予約ではない支払い（同じアカウントでほかの仕組みが作った Checkout など）は返金しません。予約の状態は変えません（返金すると決めてある予約は、同じ通知の再送のときだけ返金をやり直します）。0189 を当てると、決済ページの ID とそれを作ったアカウントを予約に残し、**Banto がその予約のために作った決済ページの通知は、接続先を変えた後でも返金せずにふつうに注文にします**（決済の途中で接続先を変えても、払ったお客様の注文が成り立つ）。それ以外（ほかのアカウント・前のアカウントで別に作られた決済ページ）の支払いは返金します。切り替えの前に作った決済ページは、コンビニ払いなどの後払い（数日後に届く `async_payment_succeeded`）を含めて、払われれば注文になります（入金先は前のアカウント）。接続先を付け替えても前のアカウントは自動では外れない（Stripe に接続したまま）ので、それを止めたいとき・信用できなくなったアカウントは、Stripe の画面で接続を外してください。接続を **外した** 後は Banto から前のアカウントを操作できないので、そのあいだに払われた支払いは Stripe の画面で返金してください（Worker のログに `event from account … is connected to …` と出ます）。
- 管理画面のセッションの更新（refresh）が Supabase Auth の一時的な失敗（届かない・5xx・429）で失敗しても、ログアウトさせません。まだ使えるあいだは今のセッションのまま、切れていればエラーの画面を出し、開き直せば続けられます。refresh token そのものが断られた（失効・取り消し）ときは今までどおりログインへ戻ります。
- 「プラグイン」の画面の Amazon Pay に、IPN のトピックの許可（`AMAZON_PAY_IPN_TOPIC_ARNS` / `AMAZON_PAY_IPN_TOPIC_ACCOUNTS`）が無いと知らせを出します（有効にしているショップでは赤）。
- URL からの画像の取り込みに、全体の締め切り（30 秒、縮小のための元の画像は 60 秒）を付けました。

**接続文字列でマイグレーションを当てるときの証明書（コードの変更、データベースの変更なし）**: 接続文字列の道（「別の方法: 接続文字列で適用する」とコマンドの `migrate`）でも、TLS の証明書を確かめます。既定の道（Supabase のアクセストークン）は変わりません。
- Supabase のホストは、同梱の Supabase のルート証明書と公の発行元でいつも確かめます（ホスト名も）。`sslmode=disable` は断ります（`sslmode=require` を書いていても確かめます）。
- `DB_MIGRATION_HOSTS` で許した自前の PostgreSQL は、`sslmode` を書かなければ証明書を確かめるようになりました（今までは確かめずに暗号化だけ）。自己署名などの証明書の DB は、接続文字列に `sslmode=require` を足すと今までと同じく暗号化だけで接続します（docs/self-hosted-db.md）。`sslmode=disable` はそのまま使えます。
- localhost は今までどおり（書かなければ暗号化しない）。
- 証明書の確かめの設定は Node から当てるときに効きます。Cloudflare Workers では TLS を Workers の実行環境が受け持ち、いつも公の発行元で確かめるので、`sslmode=require` でも自己署名の証明書の DB には届きません（Node のコマンド `migrate` か、公の発行元の証明書を使ってください）。

**v0.12.0 のコードの変更（データベースの変更なし）**: 守りの締め直しと、デプロイの設定で選べる機能です。コードを更新するだけで効きます。
- 公開 API（`/api/shops/...`）の POST の JSON の本文に 64 KiB の上限が付きます。超えると 413 `too_large` です（カート・注文照会・お問い合わせ・会員の本文には十分な大きさです）。
- カート・ヘッドレスのクーポンの理由のうち、無効・開始前・配布数の上限・会員限定・ほかの会員に配られたものは、購入者には `not_found` として返します（docs/headless.md「カート」）。管理画面と AI 用 API では元の理由が見えます。
- Node 実行の `TRUSTED_PROXY_HOPS` は実際のプロキシの段数ちょうどにしてください。`x-forwarded-for` の要素が段数より少ないリクエストでは IP を取らず、IP ごとの上限を掛けません（docs/run-on-node.md）。
- ショップに独自ドメインを保存するには、先に `PUBLIC_BASE_URL` が要ります（docs/custom-domain.md）。
- WooCommerce の取り込みの「元の画像を中継する」口は、ほかのサイトからの遷移では動きません。
- 二段階認証の登録の確かめ（`/admin/mfa/setup/verify`）は、6 桁を求められている途中では受け付けません。
- お店の行動の中継は、Node 実行でもほかの外への通信と同じく、名前を引いた先が社内のアドレスなら送りません。
- 公開の置き場（R2 の `banto-media`・Node の S3 の公開バケット）に置く画像に、`/media/` と同じ `Cache-Control: public, max-age=31536000, immutable` を付けます。置き場のドメイン（`MEDIA_BASE_URL`）から直接配っている構成で、ブラウザが画像を毎回取り直さなくなります。前に置いた画像には付かないので、Cloudflare のキャッシュ ルールで補ってください（docs/setup.md §7）。`/media/feeds/…`（商品フィードの作業用のファイル）は `no-cache` になります。
- 依存の更新の知らせ（Dependabot）を入れました。導入した人の環境には影響しません。
- **HTTPS で Path=/ に置く Cookie を `__Host-` の名前にしました**（独自ドメインのショップのお店の Cookie と、管理画面のセッション）。同じドメインのほかのサブドメイン（ブログなど）から Cookie を差し込まれないためです。アップデートの後、**運営者と、独自ドメインのショップの会員は、一度ログインし直します**（前の Cookie は差し込まれたものと見分けられないので使いません）。買い物かごはそのまま引き継ぎ、次に画面を開いたときに新しい名前へ移ります。管理画面のセッションの Cookie は `Path=/admin` から `Path=/` になります。http で開く手元の確認では名前は変わりません。
- **サブドメインモード**（デプロイの設定 `SHOP_DOMAIN_TEMPLATE`、docs/custom-domain.md §7）を足しました。入れたときだけ働き、入れなければ今までどおりです。入れると、ショップを作ったときにひな形からショップのドメインが付き、どのショップにも結ばれていないホストはどのパスも 404 になります。

**v0.6.0 の後のコードの変更（データベースの変更なし）**: 次のリリースに入る守りの締め直しです。コードを更新するだけで効きます。
- Liquid のテーマの `{% banto_confirmation %}` は、`templates/checkout_confirm.liquid`（`.json` なら並べたセクション）に直接書く必要があります。snippet の中にだけ書いたテーマは取り込めなくなります（公開中の版はそのまま描けます）。タグは印だけを書き、描き終えてから Banto の表示に差し替えます（docs/themes.md「レジ」）。
- ページ・記事の本文に表の列 30・行 500、HTML にして 1MB の上限が付きます。超える本文は「本文が大きすぎます」とだけ出ます（docs/pages.md）。
- ヘッドレスのパスキーの追加（0070）で作る web のセッションは 20 分・登録とログアウトだけに使え、やめると取り消して連携サイトへ戻ります（docs/headless.md）。
- 連携（hooks）の送信先は、更新のときも公開のアドレスだけを受け付け、私設の IP・localhost・社内の名前には配信もテスト送信もしません。Node 実行では名前を引いた先も確かめます（docs/hooks.md §5、docs/run-on-node.md）。
- お問い合わせの返事の添付は、チケットが開けることを確かめてから置き場に置きます。「リンクを送り直す」のメールは応答の後に送ります。
- `PUT /api/v1/products/:id/images/order` にもほかと同じ本文の上限（1MB）が付きます。URL からの画像の取り込みは `products:write` を先に確かめます。

**v0.6.0** に含まれるのは 0084〜0088 です（下の 0084 から 0088 まで）。外部プラグインの拡張データ（レビューなど）・プラグインのブロック・レビューの「もっと見る」・プラグインに「つなぐ」が増えます。v0.5 系のデータベースのまま v0.6.0 のコードにしても動きます（当てるまで、これらの機能が出ないだけです）。**v0.5.0 より前のデータベース（0083 が当たっていない）のまま v0.6.0 のコードにすると、適用するまでページ・ブログの画面と API の一部が動きません**（v0.6.0 は v0.5 系までの変更が当たっている前提です）。コードを更新したらすぐに `/admin/update` で適用してください。新しいバケットや Secret はありません。`/health` に `stripe`・`mail`（設定の有無）が増えます（docs/monitoring.md）。

**v0.5.0** に含まれるのは 0079〜0083 です（下の 0079 から 0083 まで）。v0.4 系のデータベースのまま v0.5.0 のコードにしても動きます（当てるまで、ページ・ブログのモジュール、メディアライブラリの小さい画像、ページ・記事の AI 用 API が出ないだけです）。**v0.4.0 より前のデータベース（0078 が当たっていない）のまま v0.5.0 のコードにすると、適用するまでテーマの画面・テーマと画像の API・売上の集計の一部が動きません**（v0.5.0 は v0.4 系までの変更が当たっている前提です）。コードを更新したらすぐに `/admin/update` で適用してください。新しいバケットや Secret はありません。Liquid のテーマは、公開しない置き場（R2 の `banto-private`）があればそこに置くようになります。前に取り込んだ版は今までの置き場から読み続けます（docs/themes.md）。

**v0.4.3** にはデータベースの変更がありません。Liquid のテーマで、`{% render %}` で描く snippet の中から `shop`・`settings`・`routes` などが見えるようになり、カートにクーポンの欄（`routes.cart_coupon_url`）と決済手段の選択（`cart.banto_payment_methods`）を置けるようになります（docs/themes.md）。既定のテーマ（TSX）と、Liquid のテーマを使っていないショップは何も変わりません。

**v0.4.2** に含まれるのは 0078 です（下の 0078）。v0.4.1 のデータベースのまま v0.4.2 のコードにしても動きます（当てるまで、画像の並び順を決める API が 409 になるだけです）。新しいバケットや Secret はありません。Worker のログ（Observability・Issues）が既定で ON になり、同じ Cloudflare アカウントの Worker への fetch が届くようになります（`wrangler.jsonc`。切るなら `BANTO_OBSERVABILITY=off`、docs/setup.md §9）。Deploy ボタンで導入した人は「Banto に追いつく」で `wrangler.jsonc` も新しくなります。

**v0.4.1** に含まれるのは 0077 です（下の 0077）。v0.4.0 のデータベースのまま v0.4.1 のコードにしても動きます（当てるまで、画像のファイルを差し替える API が 409 になるだけです）。新しいバケットや Secret はありません。

**v0.4.0** に含まれるのは 0071〜0076 です（下の 0071 から 0076 まで）。v0.3.0 のデータベースのまま v0.4.0 のコードにしても動きます。**v0.2.0 より前のデータベース（0070 が当たっていない）のまま v0.4.0 のコードにすると、適用するまで一部の画面と API が動きません**（v0.4.0 は v0.3.0 までの変更が当たっている前提です）。コードを更新したらすぐに `/admin/update` で適用してください。新しいバケットや Secret はありません。Worker をデータベースの近くで動かす設定（`BANTO_PLACEMENT`）を使うなら、Deploy command を `npm run deploy` にします（docs/setup.md §8）。

**v0.3.0** に含まれるのは 0062〜0070 です（下の 0062 から 0070 まで）。v0.2.0 のデータベースのまま v0.3.0 のコードにしても動きます。0067（注文照会の回数の上限）はセキュリティの修正なので、コードを更新したらすぐに適用してください（**コードを先に**。0067 の項）。新しいバケットや Secret はありません。

**v0.2.0** に含まれるのは 0055〜0061 です（下の 0055 から 0061 まで）。v0.1.0 のデータベースのまま v0.2.0 のコードにしても動きますが、0055（権限の締め直し）・0056（回数の上限）・0057（会員の再認証）はセキュリティの修正なので、コードを更新したらすぐに適用してください。お問い合わせ（0061）のために R2 のバケット `banto-private` が増えます（0061 の項）。

- **0073_plan_theme_limit（プランの上限にテーマの版の数）**: `plan_limits` に `theme_versions` を置けるようになります（この Banto 全体で置けるテーマの版の数。0 なら Liquid のテーマを取り込めません）。Banto をホスティングして貸す人向けで、セルフホストでは置かなくてかまいません。
- **0074_theme_preview（テーマのプレビューと描く条件）**: テーマのプレビューに、版に保存した設定の値が効くようになります。`plan_limits.theme_versions` が 0 のときは、公開中の版も描かなくなります。当てるまでは、プレビューはテーマのファイルの値で描き、描く条件は Workers のプランだけです。
- **0115_option_swatches（選択肢の見本）**: 選択肢の値ごとに色・画像の見本を決められるようになります（docs/storefront.md「選択肢の見本」）。当てるまでは管理画面に欄が出ず、見本は出ません。あわせて、Liquid の `product.options` / `options_with_values` の並びが商品の SKU を分ける軸の順になり、`options_with_values[].values` の値が `swatch` などを持つようになりました（`{{ value }}` と比べ方は今までどおり名前）。
- **0116_blog_order（ブログの並び順とフィード）**: ブログの設定で記事の並び順（新しい順・題の順・手で並べる）と、フィードを出すかを決められるようになります（docs/blog.md「並び順とフィード」）。当てるまでは欄が出ず、一覧は今までどおり新しい順です。当てた時点の記事には、今の新しい順で手で並べるときの番号が振られます（並び順を「手で並べる」にするまで見た目は変わりません）。
- **0117_article_fields（記事の項目）**: ブログごとに記事の項目（文字・数・選択肢・実店舗・商品・記事）を決め、記事に値を持たせられるようになります（docs/blog.md「記事の項目」）。当てるまでは欄が出ず、`field:`・`from=@field:` のブロックは何も並べません。
- **0118_api_blog_update（ブログの設定の AI 用 API）**: `PATCH /api/v1/blogs/<ブログ>` でブログの設定と記事の項目の定義を変えられるようになります（docs/ai-access.md §9）。当てるまでは 409 `migration_required` です。
- **0119_api_layouts_media（ひな形の割り当て・画像の取り込みの AI 用 API）**: `GET` / `PATCH /api/v1/page-layouts` でひな形を割り当て、`POST /api/v1/media` で URL の画像をページ・記事のメディアライブラリに取り込めるようになります（docs/ai-access.md §9）。当てるまでは 409 `migration_required` です。管理画面のひな形の割り当ては今までどおりです。
- **0120_article_field_image（記事の項目の画像）**: ブログの「記事の項目」に種類 `image` を足せるようになります（docs/blog.md「記事の項目」）。当てるまでは `image` の行を保存しません。商品のカスタム項目の `image` はデータベースの更新なしで使えます。
- **0121_list_card_fields（一覧のカードの独自項目）**: 商品のカスタム項目の定義に `card` の印（「キー | 表示名 | 種類 | 選択肢 | card」）を付けた公開の項目が、商品の一覧のカード・本文の「商品を並べる」・ヘッドレスの一覧・Liquid の一覧の `product.fields` に出るようになります。当てるまでは印を付けても出ません。
- **0122_page_parts（部品のページ）**: ページに「部品として使う」（`pages.is_part`）を足します（docs/pages.md「部品のページ」）。部品のページは単独の URL・メニュー・サイトマップに出さず、`::: include page=<handle>` でほかの本文に差し込みます。当てるまでは「部品として使う」の欄を出しません（`::: include` で公開中のふつうのページを差し込むのは当てる前から使えます）。
- **0123_mod_favorites（会員のお気に入り）**: 同梱モジュール「お気に入り」の表と関数（docs/favorites.md）。当てるまでモジュールの一覧に出ず、ON にできません。AI 用 API の `/api/v1/favorites`・`/api/v1/customers/{id}/favorites` は 409 `migration_required` です。
- **0124_article_field_dates（記事の日付の項目）**: 記事の項目に `date` / `datetime` を足し、`::: articles` と `::: stores articles=` の `sort=field:<キー>`・`from=today` で開催日の順・今日以降だけにできます（docs/blog.md）。当てるまでは定義に日付の種類を書けません（ほかは今までどおり）。
- **0125_blog_date_order（ブログの並び順を開催日の順に）**: ブログの設定の並び順に日付の項目の順・「今日以降だけ」・いつまで出すかの項目（終了日）を足し、ブロックの `until=field:<キー>` を使えるようにします。当てるまで、ブログの設定にこれらの欄は出ません。
- **0126_store_fields（実店舗の独自項目と外部コード）**: 組織ごとに実店舗の独自項目を定義し、店舗ごとに値と外部コード（社内のシステムの店舗コード）を持てるようにします（docs/store-tryon.md「店舗の独自項目と外部コード」）。`::: stores show=field:<キー>`・ヘッドレスの `fields`・AI 用 API の `stores:write`（`PATCH /api/v1/stores/{ref}`）。当てるまで、実店舗の画面に欄を出しません。
- **0130_amazon_pay（Amazon Pay）**: 同梱プラグイン「Amazon Pay」を使えるようにします（決済プラグインの一覧と、クーポンの条件「使える支払い方法」に Amazon Pay を足すだけ。表・列は増えません。docs/plugins.md「Amazon Pay」）。当てるまでは Amazon Pay を有効にしてもカートに出ません。ほかの機能には影響しません。
- **0131_oauth_client_keep_settings（LINE ログインの友だち追加の設定を残す）**: LINE・Google でのログインのチャネルを保存し直しても、LINE の「友だち追加を促す」の設定が既定に戻らないようにします（関数 `shop_oauth_client_save` の定義し直しだけ。表・列は増えません）。当てるまでは、組織の owner / admin とショップ設定の項目のある人が保存したときだけ、管理画面が設定を戻します。
- **0132_admin_search（管理画面の一覧の検索を広げる）**: 注文の一覧を電話番号・送り状番号・`#番号`でも探せるようにし、支払い方法・日付・金額・印で絞り、古い順にも並べられるようにします。商品の一覧は品番・JAN でも探せ、カテゴリーと在庫の有無で絞れます（検索の関数 `admin_search_ids` の定義し直しと、電話番号・送り状番号・JAN のインデックス。表・列は増えません）。当てるまでは、今までどおりのキーワード・状態・印だけが出ます。
- **0133_customer_stats_note（会員の購入の集計と社内メモ）**: 会員に購入回数・累計の購入額・最後に買った日の列と、社内メモの列を足します。集計は支払い済み・発送済みの注文を数え、注文の確定・状態の変更などで DB のトリガーが直します（当てたときに今ある注文から最初の値を埋めます。注文の多いショップでは少し時間がかかります）。社内メモは会員の詳細の画面で書け、個人情報のマスクで消えます。当てるまでは、会員の一覧に集計の列が出ず、詳細の画面に社内メモの欄が出ません。
- **0134_admin_search_phone（電話番号の「+81 (0)90-…」）**: 注文を電話番号で探すとき、国内の 0 を括弧で残す国際表記（`+81 (0)90-1234-5678`）も `090-1234-5678` と同じ番号として扱います（電話番号のインデックスの作り直しと、検索の関数 `admin_search_ids` の定義し直し。表・列は増えません）。当てるまでは、括弧付きの書き方だけ当たりません。
- **0135_admin_views（一覧のビュー）**: 注文・会員・商品・お問い合わせの一覧で、よく使う条件に名前を付けて「ビュー」として保存し、一覧の上のタブから開けるようにします（保存の関数 `views_add`・`views_remove` と、設定の鍵ごとの項目の表 `banto_shop_settings_perm` の定義し直し。表・列は増えません）。ビューはショップのメンバーで共有し、その画面の項目を持つ人が保存・削除できます。当てるまでは、ビューのタブと保存の欄が出ません。
- **0136_inventory_ops（在庫の画面）**: 商品をまたいで全 SKU の在庫を 1 つの表で見て直す画面のための関数を足します（入荷・出荷で足す・引く `stock_adjust`、棚卸しの `stock_count`、一覧の `inventory_list`。表・列は増えません）。入荷・出荷は差で変えるので、画面を開いてから保存までに売れた分を上書きしません。棚卸しは、開いてから数が動いた SKU があれば何も変えずに知らせます。当てるまでは、在庫の画面にアップデートの案内だけが出ます。
- **0137_catalog_bulk（商品のまとめて編集）**: 商品の一覧で選んだ商品と SKU を表に並べて、名前・公開・カテゴリー・タグ・ブランド・税の区分・価格・通常価格・JAN をまとめて直す画面のための関数 `catalog_bulk_update` を足します（表・列は増えません）。保存は 1 回で、誤りやほかの人が開いてから変えたマスが 1 つでもあれば何も変えずに知らせます。当てるまでは、一覧に選ぶ欄が出ません。
- **0138_product_images_order（商品の画像の並び）**: 商品の画面で画像を並べ替えるとき、並び全体を 1 回で書く関数 `product_images_order` を足します（表・列は増えません）。当てるまでは、表示順の番号が違う 2 枚の入れ替えだけができ、同じ番号どうしの並べ替えはアップデートの案内が出ます。
- **0143_shop_columns（ショップを扱う人に見える列）**: ショップの項目を持つメンバーに、ショップの行のうち決済の接続先（`stripe_account_id`）・注文や申し込みの連番・法務のリンクの確認の結果が見えていたのを、その画面を使う項目の人だけにします（決済の接続先は「設定」「連携」「注文のキャンセル」、法務のリンクは「連携」。連番はメンバーには返しません）。owner / admin の画面は変わりません。PostgREST を直接叩いて `shops` の行を読んでいる自作の道具があれば、これらの列は読めなくなります（`select=*` は権限の誤りになるので、読む列を指定してください）。表・列は増えません。当てるまでのあいだも、今の機能はそのまま動きます。
- **0142_security_hardening_6（守りの締め直し 6）**: 連携の送信先の URL は、ホストが ASCII の名前か `[IPv6]` のものだけ受けます（`user@` の付いた URL・バックスラッシュ・空白を含む URL は登録できません。国際化ドメインは管理画面が `xn--` の形に直して保存します。前からある送信先はそのまま動き、出来事や有効 / 無効の保存もできます。URL を書き換えるときに今の決まりで確かめます。0142 より前の書き出しを復元するとき、今の決まりに合わない送信先は飛ばして、件数に `hook_endpoints_skipped` として出します）。送信先を足したときも監査ログに残ります。在庫僅少の閾値（`low_stock_threshold`）は 0 以上の整数だけになり、数でない値が入っていたショップは既定の 3 に戻ります。`inventory.low` は、同じ SKU の未配信の知らせがあるあいだ重ねて積まず、その知らせの中身（`available`）を最後の数に書き換えます。確定できずに返金した注文の完了画面は「成立しませんでした」の文面になります。表・列は増えません。当てるまでのあいだも、お店の画面と今の機能はそのまま動きます。
- **0144_api_product_audience（商品の会員限定を AI 用 API で）**: AI 用トークンの API（`/api/v1` と MCP）で、商品の会員の条件（`audience`・`audience_mode`・`audience_hide`）を読み書きできるようにし、会員の条件の一覧 `GET /api/v1/audiences` を足します（docs/ai-access.md §18）。スコープは今の `products:read` / `products:write` のままです。表・列は増えません。当てるまでのあいだ、API は会員の条件の欄を 409（`migration_required`）で断り、ほかの欄と今の機能はそのまま動きます。
- **0145_api_field_definitions（項目の定義を AI 用 API で）**: 商品の項目（カスタム項目）と会員の項目の定義を、AI 用トークンの API（`GET` / `PUT /api/v1/product-fields`・`/customer-fields`、MCP の `product_fields_*`・`customer_fields_*`）で読み書きできるようにします（docs/ai-access.md §19）。スコープは今の `products:*` / `customers:*` のままです。表・列は増えません。当てるまでのあいだ、この口は 409（`migration_required`）で、ほかの機能はそのまま動きます。
- **0146_product_released_at（商品の発売日）**: 商品に任意の発売日（`released_at`）を足し、新着順とテーマの `product.published_at` を「発売日、無ければ作った日」にします。管理画面の商品の編集に欄、AI 用 API に `released_at` が増えます（docs/ai-access.md §20）。バックアップの書き出しに入り、復元でも戻ります。列が 1 つ増えます（値は空のまま。今の並びは変わりません）。当てるまでのあいだ、欄は出ず、今の機能はそのまま動きます。
- **0147_tryon_contact_options（お店で試着のお知らせの品目）**: お店で試着のメール（受付・お店に届いた）の品目に、SKU の選択肢（カラー・サイズなど、表示名で）と品番を出します。表・列は増えません。当てるまでのあいだは、今までどおり「品名 / SKU の名前」で送ります。
- **0148_product_sale_dates（発売前は買えない・公開日）**: 発売日が未来の商品を、お店に見せたまま買えなくします（Coming Soon）。商品に公開日（予約公開）の欄が増え、Cron が公開日を過ぎた非公開の商品を公開します（docs/storefront.md「発売日と公開日」）。列が 1 つ増えます。**0146 のあとで未来の発売日を入れていた商品は、当てると発売日まで買えなくなります**。当てるまでのあいだは、発売日は並びだけで（お店の画面・カート・テーマの `coming_soon` も 0148 を当ててから効きます）、公開日の欄は出ません。バックアップの書き出しには公開日も入り、復元で戻ります。
- **0153_product_option_stock（選択肢で絞る）**: 商品の一覧を、在庫のある SKU の選択肢（カラー・サイズなど）で絞れるようにします（`?filter.v.option.<鍵>=`、docs/storefront.md「URL」）。商品ごとの「在庫のある選択肢」の表 `product_option_stock` が増え、当てるときに今の商品の分を作ります（商品と SKU が多いと少し時間がかかります）。在庫が 0 をまたいだとき・SKU の選択肢を変えたときだけトリガーで書き換えます。一覧の関数の引数が増え、件数の関数が選択肢ごとの件数を返します。当てるまでのあいだ、お店の画面は選択肢で絞らず札も出さず、公開 API は選択肢を 409（`migration_required`）で断ります。
- **0154_notice_texts（お知らせの文面）**: 注文のメール・LINE の文面をショップごとに直せるようにします（docs/notices.md）。表 `shop_notice_texts` と保存の関数 `notice_text_set` が増えます。当てるまでのあいだ、管理画面の「お知らせの文面」は欄を出さず、知らせは今までの文面で送ります。
- **0157_mod_cod（代金引換）**: 同梱モジュール「代金引換」（docs/cod.md）。予約と注文に代引き手数料の列 `fee_jpy`（今までの行は 0）、手数料の関数 `banto_cod_fee`・`banto_cod_max_total`。注文の確定 `confirm_reservation` を作り直し、代金引換の注文を受付（未入金）で確定できるようにします（ほかの支払い方法は今までどおり）。お客様の画面に出す設定の鍵に `cod` を足します。今ある同梱プラグイン「メール通知」「LINE で購入者に知らせる」「LINE 通知」の送信先の購読に `order.created` を足します（代金引換の受付の知らせのため。決済の注文には今までどおり `order.paid` だけで知らせます）。モジュールを ON にするまで、お客様の画面は変わりません。
- **0158_coupon_cod（クーポンの条件に代金引換）**: クーポンの条件「使える支払い方法」に代金引換（`cod`）を選べるようにします（`banto_api_coupon_apply` を作り直し。値の検査だけ）。今あるクーポンは変わりません。
- **0159_member_address_from_order（会員の住所の保存）**: 会員の注文が確定したとき、既定の住所がまだ無ければそのお届け先を既定の住所に保存します（注文の表のトリガー `orders_member_address_after`）。既定の住所がある会員は、レジで「この住所を次回も使う」を選んだときだけ上書きします。ゲストの注文・今までの注文は変わりません。個人情報の削除（`mask_customer`）を作り直し、会員の既定の住所と氏名も消すようにします。
- **0172_api_order_tracking（AI 用 API の注文のお問い合わせ番号）**: 関数 `api_order_json` を定義し直して、注文の JSON に `tracking`（運送会社とお問い合わせ番号、無ければ null）を足します（docs/ai-access.md §24）。表・列は増えません。`orders:read` で返ります。当てる前は `tracking` が入りません。
- **0173_orders_pii_split（購入者の個人情報のスコープを分ける）**: AI 用トークンのスコープに `orders:contact`（氏名・メール・電話）と `orders:address`（氏名・住所）を足します（表の制約 `api_tokens_scopes_valid`・`banto_scope_perm` を定義し直し、関数 `banto_order_pii` と、旗を分けた `api_order_json` / `api_inquiry_json` / `api_tryon_json` を足し、注文・試着・お問い合わせの `api_*` を定義し直します）。表・列は増えません。`orders:pii` のトークンの見え方は変わりません。当てる前は発行の画面に新しいスコープが出ません（docs/ai-access.md §2）。
- **0174_api_order_item_media（AI 用 API の注文の明細のカラー・サイズと画像）**: 関数 `api_order_json` に画像の候補の旗を足した形を足し、今までの形と注文の `api_*`（一覧・取得・状態の変更・取り消し・入金の記録・印）を定義し直して、注文の明細に SKU の選択肢 `options`（軸の順・表示名つき）と、1 件の注文の応答では画像 `image` を足します（docs/ai-access.md §25）。表・列は増えません。`orders:read` で返ります。当てる前は明細に `options` と `image` が入りません。
- **0175_api_tryon_item_media（AI 用 API のお店で試着の明細のカラー・サイズと画像）**: 関数 `api_tryon_json` に画像の候補の旗を足した形を足し、今までの形と 1 件の申し込みの `api_*`（取得・状態の変更・在庫を戻す）を定義し直して、お店で試着の明細に 0174 と同じ `options` と、1 件の申し込みの応答では `image` を足します（docs/ai-access.md §25）。表・列は増えません。`orders:read` で返ります。当てる前は入りません。
- **0176_notice_channel（お知らせを LINE だけで受け取る）**: 会員の列 `customers.notice_channel` と、hooks の配信の索引 `hook_deliveries_fallback_of`・トリガー（積むときに `notice_line_only` を付ける・LINE の配信が失敗したとき / LINE のプラグインを止めた・外したときにメールへ配り直す）を足し、関数 `banto_notice_line_ready`・`banto_notice_line_only`・`banto_notice_line_fallback`・`notice_line_fallback`・`member_set_notice_channel` を足して、`member_get`・`api_customer_json` を定義し直します（docs/line.md §2）。当てるまでは会員ページに欄が出ず、今までどおりメールと LINE の両方を送ります。
- **0177_line_test_member（LINE のテスト送信の宛先を会員のメールアドレスで）**: 関数 `line_test_recipient`（service_role だけ）を足します（docs/line.md §2「テスト送信と最近の送信」）。表・列は増えません。当てる前は、テスト送信の画面に会員のメールアドレスの欄が出ません。
- **0178_line_test_member_id（LINE のテスト送信の宛先を会員の詳細から）**: 関数 `line_test_recipient_member`（service_role だけ）を足します（docs/line.md §2）。表・列は増えません。当てる前は、会員の詳細に「この会員に LINE のテスト送信」が出ません。
- **0189_stripe_reservation_account（Stripe の決済ページとそれを作ったアカウントを予約に残す）**: 予約の列 `reservations.stripe_account`・`stripe_session` と、関数 `reservation_set_stripe_session`・`reservation_stripe_session`（service_role だけ）を足します。Stripe Connect の決済ページを作ったときに、その決済ページの ID と作った接続済みアカウントを予約に残し、接続先を変えた直後に前のアカウントから届いた通知も、**Banto がその予約のために作った決済ページの通知なら**ふつうに注文にします（前のアカウントの持ち主が自分で作った決済ページでは注文にしません）。当てる前は今までどおり（接続先と違うアカウントの支払いは返金）。API キー方式（自分のアカウント）には関係しません。
- **0188_member_price_exclude_sale（会員価格をセール品に使わない）**: 会員価格の決まりに列 `price_rules.exclude_sale`（既定 false）を足し、単価を決める関数 `banto_sku_member_price` と、ログインしていない人に見せる会員価格の `banto_sku_member_price_floor` を定義し直します（docs/audiences.md「会員価格」）。当てるまでは会員価格の画面に「セール品には使わない」の欄が出ず、今までどおりセール品にも効きます。当てても今ある決まりの効き方は変わりません（印を付けた決まりだけがセール品に効かなくなります）。
- **0190_list_exclude_audiences（会員限定の商品をふつうの一覧に混ぜない）**: ショップの設定 `audiences_list_exclude`（会員の条件の id の並び、形はトリガー、書けるのは項目 marketing（組織のメンバーは settings も））と、関数 `banto_list_excluded_audiences` を足し、一覧の関数 `banto_product_list`・`product_public_list`・`product_member_list` を定義し直します（`product_member_list` に `p_list`・`p_audience`）。当てると「会員の条件」の画面に「ふつうの一覧に混ぜない条件」の欄が出て、`/products?audience=<条件の id>`・`::: products audience=…` が使えるようになります（docs/audiences.md）。当てる前は今までどおり（`?audience=` の一覧は空、ヘッドレスは 409）。設定を選ぶまでは一覧の中身も変わりません。
- **0191_customer_coupon_grants（会員のクーポンを見る）**: 索引 `coupon_grants_customer_all` と、関数 `banto_customer_coupon_grants`・`customer_coupon_grants`（項目 customers）・`api_customer_coupons`（AI 用 API、`coupons:read`）を足します。表・列は増えません。当てると会員の詳細に「クーポン」の欄が出て、`GET /api/v1/customers/{id}/coupons` が使えるようになります（docs/coupons.md「会員のクーポンを見る」）。当てる前は欄が出ず、API は 409 です。
- **0192_ga4_purchase（GA4 の購入の明細）**: 関数 `checkout_status`（完了画面の照会、service_role だけ）が、確定した注文の明細（品番・商品名・SKU 名・ブランド・主カテゴリーの名前・単価・数量・値引き・税率）と送料・手数料・値引き・使ったクーポンのコードも返すようにします。表・列・権限は変わりません。当てると GA4 の `purchase` に明細・送料・税・クーポンが付きます（docs/ga4.md）。当てる前は今までどおり注文番号と支払った額だけです。
- **0193_ga4_mp（GA4 の購入をサーバーから送る）**: 秘密の箱 `shop_secret_boxes` の用途に `ga4_mp` を足し（`shop_secret_save` を定義し直す）、予約の列 `reservations.ga_client`（GA4 の仮の番号、トリガーで `customer` から移す）と、関数 `ga4_order_facts`（service_role だけ）を足します。当てると GA4 の画面に「サーバーから送る（Measurement Protocol）」の欄が出ます（docs/ga4.md）。当てる前は欄が出ず、今までどおりブラウザのタグだけです。
- **0194_line_member_prefs（LINE の友だち・メールだけ・LINE の宣伝の同意）**: 会員の列 `line_friend`・`line_friend_checked_at`・`line_marketing_consent`（と日時・どこから）を足し、`notice_channel` に `mail` を、`line_messages.status` に `declined` を足します。関数 `member_line_friend_record`・`member_set_line_marketing_consent`・`customer_line_marketing_consent_withdraw` を足し、`member_set_notice_channel`・`member_get`・`api_line_message_begin`・`api_customer_json`・`api_customer_update` と hooks の印のトリガー関数を定義し直します。当てると会員ページに「メールだけ」と「LINE でのお得なお知らせ」の欄が出て、LINE でログインした後に友だちの状態を確かめます（docs/line.md §2）。当てる前は今までどおりです。
- **0198_api_item_brand（AI 用 API の明細の商品のブランド）**: 表の作り直しはありません。AI 用 API の注文・お店で試着の申し込みの JSON を組み立てる関数を定義し直し、明細に商品のブランド `brand` を、お店で試着の明細には商品の ID `product_id` も足します（一覧にも、`orders:read` のまま。docs/ai-access.md §25）。今までの項目は変わりません。当てる前は入らないだけで、ほかは今までどおりです。
- **0197_api_page_video（AI 用 API から本文の動画を置く）**: 表の作り直しはありません。AI 用 API の `POST /api/v1/media/videos` が、置き場に書く前にトークンとモジュールを確かめる関数を足します。画像のファイルを置く `POST /api/v1/media/upload` も同じ関数で確かめます。当てるまでは、この 2 つの口は 409 `migration_required` を返します（管理画面からの動画・画像と、URL からの取り込み `POST /api/v1/media` はそのまま使えます）。
- **0196_admin_item_media（管理画面の明細の商品名と写真）**: 表の作り直しはありません。管理画面の注文・お店で試着の申し込みの画面で、明細の商品名と（ショップの設定が ON のとき）商品の写真を出すための関数を足します。項目 catalog の無いメンバー・実店舗のスタッフにも、明細の分の商品名と写真だけを返します。当てるまでは今までの表示のままです。
- **0195_security_hardening_7（守りの締め直し 7。v0.14.0 の見直し）**: 表の作り直しはありません。(1) 管理画面から積む hooks（`enqueue_hook`）から、お知らせの受け取り方の印 `notice_mail_only` も外します。(2) 支払い方法の手数料のあるショップで、0 円の注文（100% 引きのクーポンなど）の手数料を 0 として確かめます（今までは確定できませんでした）。(3) 会員のメールアドレスの変更の記録を 2 日で消します（Cron の `member_login_cleanup`）。(4) AI 用 API の注文の JSON・会員のクーポンを組み立てる関数を service_role からも直接は呼ばせません（Banto は直接呼んでいません）。当てる前も今までどおり動きます。
- **0187_product_attr_filter（独自項目の絞り込み）**: 商品の項目の定義に「絞り込み」の印（`filter`）を足し、印を付けた公開の選択肢の項目の値ごとの件数を数えます（件数の表 `product_facets` に `attr`、商品を変えたときと印を付け替えたときにトリガーが数え直す。当てるときは印がまだ無いので数えない）。一覧の関数（`banto_product_list`・`product_public_list`・`product_member_list`）に引数 `p_attrs` を足して定義し直し、`product_public_facets` が `attrs` を返します。当てる前は項目の画面に「絞り込み」の欄が出ず（印を付けられない）、`?filter.p.m.custom.…` は読みません（公開 API は使える項目が無いので 400）。
- **0186_hook_delivery_retry（失敗した配信を送り直す）**: 関数 `hook_deliveries_retry`（連携の項目の人だけ）を足します。表・列は増えません。当てると、連携の画面で失敗した配信を選んで送り直せるようになります（docs/hooks.md §5）。当てる前はボタンが出ません。
- **0185_member_cart_images（会員のカートの画像）**: 関数 `product_member_images`（service_role だけ）を足します。表・列は増えません。ログイン中の会員のカートの画像を会員の読み取りの経路で読み、見せる相手を絞った商品（0098 の hide）の画像も、条件に合う会員のカートに出します（docs/audiences.md）。当てる前は、その画像はカートに出ません。
- **0184_product_sale_filter（セール中の絞り込み）**: 商品に「セール中の SKU がある」の印（`products.has_sale`）を足し、SKU の価格・通常価格が変わったときにトリガーが書き直します（当てるときに今の商品を数える）。一覧の関数（`banto_product_list`・`product_public_list`・`product_member_list`）に引数 `p_sale` を足して定義し直し、`product_public_facets` が `sale`（セール中の商品の数）を返します。当てる前は `?filter.v.sale=1` を付けても絞らず、札・`::: products sale=1` は出しません（公開 API は 409）。
- **0183_free_shipping_exclude_sale（送料無料の金額にセール商品を含まない）**: 関数 `member_free_shipping`（service_role だけ）を足し、`banto_audience_free_rules`・`banto_public_shipping`・`shop_audiences_render` を定義し直します（docs/audiences.md「送料無料とセール商品」）。表・列は増えません。当てる前は「配送と税」に印の欄が出ず、今までどおり商品の合計で比べます。
- **0182_api_payment_reminder（お支払いのお願いの中身の API）**: 関数 `api_reservation_payment_reminder`（service_role だけ）を足します（docs/ai-access.md §26）。表・列は増えません。当てる前は `GET /api/v1/reservations/{id}/payment-reminder` が 409 `migration_required` を返します。
- **0181_payment_reminder（KOMOJU のお支払いのお願い）**: 予約の列 `reservations.reminded_at`、お知らせの文面の種類 `payment_reminder`、関数 `enqueue_payment_reminders`・`reservation_reminder_contact`・`reservation_line_recipient`（service_role だけ）を足し、`banto_notice_spec`・`banto_notice_line_mark`・`reservation_payment_get` を定義し直して、同梱の「メール通知」「LINE で購入者に知らせる」の送信先に hooks `checkout.payment_pending` の購読を足します（docs/notices.md「お支払いのお願い」）。送るのはショップの設定で **送る** にしたショップだけ（既定は送らない）。当てる前は設定の欄が出ず、何も送りません。
- **0180_payment_resume（KOMOJU のお支払いに戻る）**: 予約の列 `reservations.payment_session`（KOMOJU の決済ページの ID と支払いの種類）と、関数 `banto_reservation_total`・`reservation_set_payment_session`・`reservation_payment_get`（service_role だけ）を足し、`checkout_status`（`resumable`）・`member_get`（`pending_payments`）を定義し直します（docs/plugins.md「KOMOJU のお支払いに戻る」）。当てる前は完了画面・会員ページに「お支払いに進む」が出ず、当てる前に作った KOMOJU の予約は戻れません。
- **0179_line_notice_links（LINE の注文の知らせにリンク）**: 関数 `banto_notice_spec` と `order_line_recipient`（service_role だけ）を定義し直し、LINE の注文の知らせの文面で `{{order_link}}`（受付・発送）と `{{tracking}}`（発送）を使えるようにし、見た目をカード（Flex Message）にする設定 `line_notice_style` を読めるようにします（docs/notices.md）。表・列は増えません。既定の文面のままのショップは、当てた後の知らせからリンクが載ります。当てる前は、お知らせの文面の画面に LINE のリンクの差し込みと見た目の欄が出ず、LINE の知らせにもリンクが載りません（いつも文字だけ）。
- **0171_audience_free_shipping（会員の条件ごとの送料無料）**: 関数 `member_free_shipping_over`（service_role だけ）を足します（docs/audiences.md「会員の条件ごとの送料無料」）。表・列は増えません。当てる前は、配送の設定に欄が出ず、お店の画面の送料は今までどおりです。ヘッドレスのカートの `shipping.remaining_for_free_jpy` は、会員トークンを付けたときは見る人の送料無料の金額（`viewer_free_over_jpy`、会員の条件の金額がショップ全体より低ければそれ）までの残りになります（`free_over_jpy` はショップ全体の金額のまま。docs/headless.md「会員の条件ごとの送料無料（0171）」）。
- **0170_payment_fees（支払い方法の手数料）**: KOMOJU の種類ごとの手数料（docs/plugins.md「KOMOJU」）。予約に `payment_method`・`fee_checked` の列、関数 `banto_fee_rule`・`banto_payment_fee`・`reservation_payment_fee_check` を足し、`banto_cod_fee`（読み方を共通に、答えは同じ）・`attach_reservation_customer`・`confirm_reservation`・`banto_shop_public_settings`（`payment_fees` を公開の settings に）を定義し直します。当てる前は管理画面に手数料の画面が出ず、お店の画面は今までどおり「KOMOJU」1 つです。
- **0169_field_defs_read_scopes（項目の定義を読むスコープ）**: `GET /api/v1/customer-fields` を `customers:write`・`customers:links` のトークンでも、`GET /api/v1/product-fields` を `products:write` のトークンでも読めるようにします（関数 `api_field_defs_get` の定義し直しだけ、表・列は増えません）。当てる前は今までどおり読み取りのスコープだけです。
- **0168_member_identity_import（LINE・Google の ID の取り込み）**: 管理画面の会員に「LINE・Google の ID の取り込み」を足します（docs/members.md「LINE・Google のログインを移す」）。関数 `member_identities_import`（組織の owner / admin だけ）と `customer_login_providers`（会員の詳細の「LINE・Google の連携」、種類だけ）、取り込みで結んだときに監査ログを書くトリガーを足します。表・列は増えません。当てる前は、画面にボタンが出ません。
- **0167_customer_links（会員の結びつけの一覧）**: AI 用トークンのスコープ `customers:links`（項目 customers）と、関数 `api_customers_links`（service_role だけ）を足します（docs/ai-access.md §23）。個人情報を返さずに、会員 ID・外部の ID・独自項目と、LINE の利用者 ID の鍵付きハッシュ（HMAC-SHA256、鍵は呼ぶ側が毎回渡し、Banto は保存しない）だけを返す一覧です。表・列は増えません。当てる前は、トークンの発行の画面にスコープが出ず、`GET /api/v1/customers/links` は 409 `migration_required` です。
- **0166_member_email_change（会員が自分でメールアドレスを変える）**: 会員ページとヘッドレスの会員 API（`/members/email`・`/members/email/verify`）から、新しいアドレスに届いたコードでアドレスを変えられるようにします（docs/members.md「メールアドレスの変更」）。表 `member_email_changes` と関数 `member_email_change_start` / `member_email_change_verify`（service_role だけ）を足し、送ったコードをプランの 1 日のメールの数（`banto_plan_mail_count`）にも数えます。ログインしてから 15 分以内のセッションだけ、変わるとほかの端末はログアウトします。当てる前は、会員ページに欄が出ず、ヘッドレスは 409 `migration_required` です。
- **0165_checkout_members_only（注文は会員だけ）**: ショップの設定「注文は会員だけ」（`checkout_members_only`、既定 OFF）を足します。印を付けると、会員でない注文を在庫を押さえる関数 `reserve_stock` が断ります（docs/members.md「3. 運営者がすること」）。当てる前は、管理画面に欄が出ません。
- **0164_product_public_page（ゲストの商品ページを 1 回で）**: 商品・画像・SKU と在庫・ゲストに見せる会員価格を 1 回で返す関数 `product_public_page`（匿名で呼べる）を足します。お店の画面とヘッドレスの公開 API の商品の詳細が、DB への 4 回（順に 3 段）の問い合わせから 1 回になります。見える範囲・在庫の頭打ち（0〜99）・会員価格の出し方は今までと同じです。当てる前は今までどおりの読み方です。
- **0163_product_search_keywords（検索用のキーワード）**: 商品に検索用のキーワードの列を足し（お客様には見せない、200 文字まで）、お店の検索の pg_trgm のインデックスをキーワードを含む式で作り直します（商品の数が多いと当てるのに少し時間がかかります）。商品の一覧の関数 `banto_product_list`、AI 用 API の `api_product_*`、商品の詳細の関数（キーワードを返さないように）を作り直します。当てる前は、管理画面に欄が出ず、AI 用 API で `search_keywords` を送ると 409 です。
- **0162_vendor_facets（ブランドの件数）**: お店の一覧のブランドの絞り込み（`?filter.p.vendor=`）の札に出す、ブランドごとの公開の商品の数を数えます（件数の表 `product_facets` に `brand` を足し、タグ・カテゴリーと同じく商品を変えたときにトリガーが数え直す。当てるときに今の商品を数える）。公開の件数の関数 `product_public_facets` が `brands` を返します。当てる前もブランドで絞れますが、札（件数）は出ません。
- **0161_search_words（検索の語の AND）**: 商品の一覧の関数 `banto_product_list` を作り直し、検索の語を空白（半角・全角）で語に分けて、すべての語を含む商品を探すようにします（「黒 カーディガン」が「黒」と「カーディガン」の両方を含む商品に当たる。今までは空白を含む文字列そのままの部分一致でした）。5 語まで。3 文字以上の語が 1 つも無ければ、今までどおりタグ・カテゴリー・ブランドで絞っているときだけ探します。当てる前は、今までどおり文字列そのままで探します（「短すぎる」の判定はコードが新しい決まりで先に行うので、「麻 黒」のように 3 文字以上の語が無いものは当てる前から探しません）。
- **0160_cron_resilience（Cron の配信の打ち切り）**: hooks の配信を取り出す関数 `claim_hook_deliveries` を作り直し、送る途中で Cron の実行が終わった配信（取り出した回数が 5 回に達したもの）を `failed` にします（今までは回数だけが増えて `pending` のまま残り、毎回同じ所で Cron を落とし続けることがありました）。Cron が 1 回の通信の予算を決めるための関数 `cron_settings`（サイトの設定 `workers_plan` を返す、service_role だけ）と、取り出したが通信の残りに入らず送らなかった配信を回数を戻して返す `release_hook_deliveries`（service_role だけ）を足します。画像の取り込みの取り出し `image_import_claim` は、その回に進められる数（`p_limit`、無ければ今までどおり）を受ける形に作り直します。当てる前は、Cron は通信の予算で配信の数を絞りません（今までどおり）。
- **0156_order_payment_status（お支払いの状態）**: 注文に、届けの状態とは別のお支払いの状態（`payment_status`・`paid_at`）と取り消しの理由（`cancel_reason`）が増え、注文の状態に「受付（未入金）」（`pending`）が増えます（後払いの器。代金引換の 1 本目、docs/hooks.md「注文の状態とお支払いの状態」）。今までの注文はすべて入金済みになります（入金日時は注文の日時）。売上の集計・会員の購入額・ホームの数字は入金済みだけを数えるように変わります（今までの注文では数は変わりません）。取り消しの関数 `cancel_order`・`api_order_cancel` は引数が増えて作り直します。入金の記録は監査ログ（`order.payment_recorded`）にも残ります。発送した未入金の注文は、入金を記録するか取り消すまで個人情報をマスクしません。
- **0155_mod_member_news（会員へのお知らせ）**: 同梱モジュール「会員へのお知らせ」の表 `member_news`・`member_news_reads` と関数、AI 用 API のスコープ `member_news:write` が増えます（docs/member-news.md）。当てるまでのあいだ、このモジュールは ON にできず、スコープも発行の画面に出ません。
- **0152_tryon_reminder（お店で試着の前日のお知らせ）**: 取り置きの期限の前日に、お客様へ「◯月◯日までです」のお知らせを送れるようにします（docs/store-tryon.md「前日のお知らせ」）。送る時刻は設定で選び、既定は「送らない」なので、当てただけでは何も変わりません。試着の申し込みに列が 2 つ増えます（取り置きを始めた時刻と、送った印）。当てるまでのあいだ、設定の欄は出ません。
- **0151_tryon_extend（お店で試着の取り置きの延長）**: お店で試着の取り置きを、会員が会員ページ（とヘッドレスの会員トークン）から延ばせるようにします（docs/store-tryon.md「取り置きの延長」）。延長の回数は設定で決め、既定は 0（延長なし）なので、当てただけでは何も変わりません。試着の申し込みに列が 1 つ増えます。設定の画面に「同じ方が同時に進められる申し込みの数」の欄も増えます（今までの設定のままの値です）。当てるまでのあいだ、延長のボタンは出ません。
- **0150_product_list_filters（一覧の絞り込み）**: 商品の一覧を、いくつかのタグ（すべてを持つ商品、`?tag=a&tag=b`）と価格の上下限（`?filter.v.price.gte=` / `lte=`）で絞れるようにします（docs/storefront.md「URL」、docs/headless.md）。一覧の関数（`product_public_list`・`product_member_list`）の引数が増え、件数の関数がいちばん高い一覧の価格を返します。表・列は増えません。当てるまでのあいだ、お店の画面は最初のタグだけで絞って価格の欄を出さず、公開 API はタグ 2 つ以上・価格を 409（`migration_required`）で断ります。
- **0149_product_store_only（店頭のみの商品）**: 商品に「店頭のみ（ネットでは購入できない）」の印を足します。印の付いた商品は購入手続きに進めず、お店で試着が ON ならカートに入れて試着を申し込めます（docs/storefront.md「店頭のみの商品」）。列が 1 つ増えます（既定は印なし。今の商品は変わりません）。当てるまでのあいだは、印の欄は出ません。
- **0141_inventory_low_manual（人が在庫を減らしたときの `inventory.low`）**: 商品の画面・在庫の画面の出荷と棚卸し・AI 用トークン・取り込みで在庫を減らし、閾値（`low_stock_threshold`、既定 3）より多かった数が閾値以下になったときも、hooks の `inventory.low` を送るようにします（在庫が変わったときのトリガー `banto_inventory_changed` を差し替えます。表・列は増えません）。当てるまでは今までどおり、注文の確定のときだけ送ります。
- **0140_articles_multi_blog（ブログをまたぐ「記事を並べる」）**: 「記事を並べる」ブロックで、いくつかのブログ（`blog=news,staff`）やすべてのブログ（`blog=*`）の記事を 1 つの並びにするため、ログイン中の会員の一覧の関数 `articles_member_multi` を足します（service_role だけ。表・列は増えません）。当てるまでは、編集の画面のブログの欄は 1 つを選ぶ形のままで、本文に書いたブログをまたぐブロックは何も並べません（1 つのブログのブロックは今までどおり）。
- **0139_shop_home（ショップのホーム）**: ショップのホームの「今やること」（発送待ちの注文・返事を待つお問い合わせ・在庫切れ・非公開の商品・予約公開）と、直近 30 日の売上・開店の準備を 1 回で数える関数 `shop_home` を足します（表・列は増えません）。見る人の項目にある分だけを返します。当てるまでは、ホームにアップデートの案内が出ます。
- **0129_security_hardening_5（守りの締め直し 5）**: (1) ショップの設定（`settings`）は鍵ごとに要る項目が決まります: モジュールの ON/OFF はそのモジュールの項目（クーポン・ダイアログは marketing、お問い合わせは support、ページ・ブログは content、連携系は integrations など）、ひな形の割り当ては content、商品と会員の独自項目の定義は catalog / customers、回数の上限・公開・お店の画面の使い方・会員の設定は組織の owner / admin だけ（`settings` の項目だけの member は変えられません）。回数の上限に 0 は入れられません（既定に戻ります）。AI 用 API の `PATCH /api/v1/shop` で公開と上限を変えるのも、発行者が owner / admin のときだけです。(2) 二段階認証の解除: 相手がどこかの組織で owner なら、自分がその組織の owner でない限り外せません。外すと相手の全組織の監査ログに残ります。(3) 大きさの上限: 商品の説明 50,000 字、ショップの設定 64 KiB、連携のマニフェスト 64 KiB（既存の行は検査しません。超えている行は次に変えるときに短くします）。メディアライブラリは 1 ショップ 2,000 枚まで。(4) 監査ログに、連携の送信先の変更と削除・ブログの削除・ひな形の割り当て・実店舗の独自項目の定義・法務のページのリンクの確認が加わります。(5) 連携の送信先の URL は、末尾にドットのある名前・先頭に 0 のある IPv4・CGNAT（100.64/10）も受け付けません。つないだプラグインの送信先はホストを変えられません（外してつなぎ直します）。(6) 会員限定の商品は DB でも条件に合う会員にだけ売ります。退会・全端末ログアウト・連携の解除・パスキーの削除はセッションの id が無いと通りません（Banto の画面と API は渡しています）。セキュリティの修正なので、コードを更新したらすぐに適用してください（当てるまでは今までどおり動きます。`npm run check:rls` の検査も広がります）。
- **0128_webhook_replay（Webhook の再配信）**: 決済の Webhook（Stripe・KOMOJU）で、記録済みのイベントの再配信は何もしないようにし、確定できずに返金すると決めた予約を DB に残して二度と確定しないようにします（返金して済みにした決済が、再配信のときに在庫が戻っていると注文になることがありました）。セキュリティの修正なので、コードを更新したらすぐに適用してください（**コードを先に**。当てるまでは今までどおり動きます）。
- **会員のログインの戻り先（`return_to`）の検査を厳しくしました（マイグレーションなし）**: `banto_` で始まるクエリ（`banto_challenge` など）やフラグメント（`#`）を含む `return_to` は受け付けず、Banto の確認画面へのリンクになります（docs/headless.md「会員」）。連携サイトが `return_to` にこれらを入れていた場合は外してください。
- **0127_mod_care_labels（洗濯表示）**: 同梱モジュール「洗濯表示」の列と関数（docs/care-labels.md）。当てるまでモジュールの一覧に出ず、ON にできません。AI 用 API の `PUT /api/v1/products/{ref}/care`・`/categories/{ref}/care` は 409 `migration_required` です。
- **お店の画面の URL を変えました（2026-11-05、マイグレーションなし）**: すべての商品は `/products`、商品は `/products/<商品>`、カテゴリーの一覧は `/categories/<カテゴリー>`、検索は `/products?q=` です（docs/storefront.md「URL」）。前の `/p/<商品>`・`/search`・`/?category=`・`/?all=1` は転送しません。テーマ・本文のリンクで前の URL を書いている所は直してください（Liquid のテーマは `product.url`・`collection.url`・`routes.*` を使っていればそのままで動きます）。
- **0114_page_layouts_blogs（ブログの一覧のひな形）**: ブログごとに一覧（`/blogs/<ブログ>`）のひな形を割り当てられるようになります（docs/pages.md「ひな形の割り当て」）。当てるまでは割り当ての欄が出ません。
- **0113_category_media（カテゴリーの画像と説明）**: カテゴリーに説明と画像を付けられるようになります（docs/storefront.md「カテゴリーの画像と説明」）。当てるまでは管理画面に欄が出ません。
- **0112_product_pick（選んだ商品を並べる）**: 本文の `::: products slugs=…`（選んだ商品を書いた順に並べる、docs/pages.md「商品を並べる・ボタン」）が使えるようになります。当てるまではそのブロックは空です。
- **0111_dialogs_api（ダイアログの API）**: AI 用トークンのスコープ `dialogs:write` と、`/api/v1/dialogs`・MCP のダイアログの道具が使えるようになります（docs/dialogs.md「API とプラグインから」）。つないだプラグインが作ったダイアログは連携に結ばれ、連携を外すと消えます。当てるまでは、発行の画面にスコープが出ず、API は 409 です。
- **0110_mod_dialogs（お店の画面のダイアログ）**: 同梱モジュール「お店の画面のダイアログ」（既定 OFF、docs/dialogs.md）を使えるようにします。当てるまではモジュールの一覧に出ません。ON にしてダイアログを作るまで、お店の画面は変わりません。行動の中継で渡せる種類に `dialog_view`・`dialog_close`・`dialog_click` が加わります。
- **0109_event_relay_custom（お店の行動の中継: 独自の出来事）**: プラグインがマニフェストの `custom` で求めた独自の出来事（`x.` で始まる名前）を、運営者が連携の画面で許せるようにします（docs/event-relay.md「独自の情報と独自の出来事」）。当てるまでは、独自の出来事は渡しません（`meta` は当てる前から許された行動と一緒に渡ります）。貼れるタグから行動を送る機能と `banto.track()` は、当てなくても使えます。
- **0108_event_relay_visitors（お店の行動の中継: ゲスト）**: 「お店の行動を連携に渡す」で「ゲストも」と許した連携に、ゲストの行動を訪問者 ID で渡せるようにします（docs/event-relay.md「ゲストと訪問者 ID」）。ログインしたときの `visitor.identified` も渡します。当てるまでは、ゲストも許していても会員の行動だけを渡します。
- **0107_mod_event_relay（お店の行動を連携に渡す）**: 同梱モジュール「お店の行動を連携に渡す」（既定 OFF、docs/event-relay.md）を使えるようにします。当てるまではモジュールの一覧に出ません。ON にして連携ごとに許すまで、何も外へ渡しません。
- **0106_order_tags（注文の印とメモ）**: 注文に印（タグ）と社内のメモを付けられるようにします（docs/ai-access.md §13）。管理画面の注文の画面に「印とメモ」が、一覧に印の絞り込みが、CSV に印とメモの列が出ます。AI 用 API の注文に `tags` が、`orders:pii` のときは `note` も入ります。メモは個人情報のマスキングで一緒に消えます。
- **0105_ma_ports（外部プラグイン向けの口）**: AI 用トークンのスコープ `line:send`（LINE で送る口、docs/line.md §4）、注文の一覧の `customer_id`・`updated_since`・`after`、hooks `checkout.abandoned` が使えるようになります（docs/ai-access.md §12）。送った記録の表 `line_messages`（会員 ID・状態・時刻だけ）ができます。「LINE 公式アカウント」の画面に宣伝のメッセージの月の上限（既定 150 通）が出ます。外部プラグインをつながない限り、動きは変わりません。
- **0104_page_layouts_legal（法務のページのひな形）**: 固定ページを法務の 3 つのページのひな形に割り当てられるようにします（docs/pages.md「ひな形の割り当て」）。文面はショップの設定の必須項目のままで、ひな形に文面の部品（`::: current part=legal`）があるときだけ使います。割り当てるまでは見え方は変わりません。
- **0103_page_layouts_collection（商品一覧のひな形）**: 固定ページを商品一覧（共通とカテゴリーごと）のひな形に割り当てられるようにします。割り当てるまでは見え方は変わりません。
- **0102_page_layouts_product（商品詳細のひな形）**: 固定ページを商品詳細（ショップ全体とカテゴリーごと）のひな形に割り当てられるようにします。割り当てるまでは見え方は変わりません。
- **0101_page_layouts（ひな形の割り当て）**: 固定ページをお店のトップ・ブログごとの記事のひな形に割り当てられるようにします（`shops.settings.page_layouts`、書くのは `page_layouts_set` だけ）。本文に `::: current part=…`（今の商品・記事の部品）を書けるようになります。割り当てるまでは見え方は変わりません。
- **0097_audiences（会員の条件）**: 同梱モジュール「会員の条件」（既定 OFF、docs/audiences.md）を使えるようにします。会員の独自項目を組み合わせた条件に名前を付けて登録できます。当てると、会員のログインの確かめ直し（数分ごと）で、条件に使っている独自項目の値も受け取って会員の Cookie に入れます（ヘッドレスの会員トークンの access にも）。クーポンの「会員の独自項目」の条件の判定は変わりません。ページ・記事の本文に `::: audience` の囲みを書けるようになります（docs/audiences.md「本文のブロック」）。条件には URL のパラメータも使えます（表示の出し分けだけ）。
- **0098_audience_products（会員限定の商品）**: 商品に会員の条件を付けられるようにします（docs/audiences.md「会員限定の商品」）。当てると、お客様の画面の読み取り（行の権限と公開の関数）が「会員の条件の付いた見せない商品」を外す形に変わります。条件を付けた商品が無いあいだは、見え方は変わりません。商品フィードには会員限定の商品を出しません。
- **0099_member_prices（会員価格）**: 会員の条件に合う会員の単価の決まり（`price_rules`）を作れるようにします（docs/audiences.md「会員価格」）。決まりを作るまでは、価格は変わりません。当てたあとは、会員の注文の予約の単価をデータベースが会員価格で写し直します。
- **0100_audience_content（会員限定のページ・記事）**: ページと記事に会員の条件を付けられるようにします（docs/audiences.md「会員限定のページ・記事」）。条件を付けるまでは、見え方は変わりません。
- **0096_hook_manifest_refresh（マニフェストの取り直し）**: 外部プラグインのマニフェスト（できること・ブロックの提案・設定の項目）を、Cron が 1 日 1 回取り直すようになります。プラグインを上げたのに、連携の画面で保存し直すまで新しい機能が出てこない、がなくなります。当てるまでは今までどおり（保存したときだけ取り直す）。
- **0095_mod_size_charts（採寸表）**: 同梱モジュール「採寸表」（既定 OFF、docs/size-charts.md）を使えるようにします。当てるまではモジュールの一覧に出ません。当てても、モジュールを ON にするまでお店の画面は変わりません。
- **0094_option_keys（SKU の選択肢の key と表示名）**: SKU の選択肢・画像の結び付け・SKU を分ける軸の鍵が、英字の key（`size`・`color`・`opt1`…）になり、表示名はショップの「選択肢の名前」の表（`shops.option_names`）に移ります。当てるときに今の名前の鍵を key に書き換えます（よくある名前は決まった key: サイズ → `size`、カラー・色 → `color` など。同じ意味の別の名前は `color_2` のように分けます）。**お店の画面・テーマ（`product.options` は表示名）の見た目は変わりません。** 管理画面のカテゴリーの画面で表示名を変えられます（key は変わらないので、SKU・画像の結び付けは切れません）。**連携サイト（ヘッドレス・AI 用 API）への影響**: `skus[].options` と `option_axes[].key` が英字の key になります。照らし合わせ（軸の key と options の鍵が同じ）はそのままですが、軸の見出しを `key` から出していた連携サイトは、新しい `option_axes[].name`（公開 API・AI 用 API）か商品の `option_names` を使うよう直してください。書き込み（AI 用 API・CSV・取り込み）は名前のままでも受け付けます。商品フィードは key が `size` / `color` の値を `g:size` / `g:color` に載せます。
- **0093_api_volatile（AI 用 API の画像の設定とカテゴリーの一覧）**: `GET /api/v1/image-settings`・`GET /api/v1/categories`（MCP のカテゴリーの一覧も）が、前の利用から 1 分あくと失敗していたのを直します。
- **0092_image_processing（商品画像の変換を外部プラグインに任せる）**: ショップの設定に「商品画像の変換」が出ます（docs/images.md）。AI 用 API の画像の差し替えが中間の段も受け、`GET /api/v1/image-settings` が増えます。当てるまでは今までどおりブラウザで変換します。
- **0091_image_variants（商品画像の大きさの段）**: 商品画像を横幅の段（400 / 800 / … / 本画像）で作り、本画像の横幅をショップの設定で選べます（docs/images.md）。当てるまでは本画像とサムネイルの 2 段です。
- **0090_security_hardening_4（守りの締め直し 4）**: 次のリリースに入るデータベースの変更です。当てると次が変わります。
  - **会員の「ログインしてから 15 分以内」の起点**を `member_sessions.authenticated_at`（ログインを確かめた時刻）で数えます。パスワードの変更などでセッションを作り直しても起点は若返りません（`member_session_start` の `p_authenticated_at`。既存の行はセッションを作った時刻で埋めます）。
  - **退会・LINE / Google の連携の解除・パスキーの削除・全端末ログアウト**は、ログインしてから 15 分以内のセッションだけになります（`member_withdraw` / `member_unlink_identity` / `member_passkey_delete` / `member_logout_all` の `p_session_id`。過ぎていれば `reauth_required` で、入り直してからやり直します）。退会したときは本人に知らせのメールが届きます（送信元はメール通知プラグインの設定。無ければ送りません）。**このリリースの Worker に更新すると `p_session_id` を必ず渡します**（当てるまでの古いデータベースでは今までどおり世代だけで確かめます）。
  - **ログインのコードの発行**: 宛先ごとの 1 日 30 通の枠が埋まっていても、その宛先にまだ出していない IP からの最初の 1 通は 1 日 5 通まで通します（他人が本人の枠を使い切っても、本人の端末からは入れます）。IP ごとの上限は変わりません。
  - **注文の確定（`confirm_reservation`）は支払額と通貨を必ず受け取ります**。額が無い・整数でない・通貨が無い・`jpy` でないときは `amount_mismatch` で確定しません（Webhook が返金します）。0 円の確定（`payment_provider = 'free'`）は合計が 0 のときだけです。注文に決済の口座（`orders.payment_account`、Stripe Connect の接続先か API キー方式の印）が残り、接続先を変えた後の旧注文の返金に使います。解放済みの予約を遅れて確定するとき、同じ見積もりで出し直した予約が生きていれば `quote_superseded`、クーポンの先着枠が残っていなければ `coupon_exhausted_after_release` で確定せず、在庫が足りないとき（`insufficient_stock_after_release`）と同じく返金します。自前で `confirm_reservation` を呼ぶ連携は `amount_paid_jpy` と `currency` を渡してください。
  - **お店で試着**: 申し込んだまま（`requested`）店が扱わずに 14 日（`settings.store_tryon.request_days`）過ぎたものは、Cron が期限切れ（`expired`）にして在庫を EC に戻します（`tryon.updated` の hooks が出ます）。
- **0089_security_hardening_3（守りの締め直し 3）**: 次のリリースに入るデータベースの変更です。当てると次が変わります。
  - **在庫の数は匿名から読めなくなります**（`inventory` の公開の読み取りを外し、お店の画面とヘッドレスは `product_public_stock` で 0〜99 の段階値だけを受け取ります。100 以上は 99）。自前で anon キーから `inventory` を読んでいた連携は `product_public_stock(p_shop_id, p_sku_ids)`（SKU は 200 個まで）に変えてください。
  - **ゲストの注文照会（番号とメールアドレス）は会員の注文を返しません**（会員の注文は会員のログイン・会員トークンで。docs/headless.md「注文照会・領収書」）。外れた照会はメールアドレスごと（1 時間 20 回）とショップ全体（1 時間 200 回、`settings.order_lookup.per_hour`）でも数えます。
  - **お問い合わせ**: 「同じアドレスの開いているチケット 5 件」は確認済みのものだけを数えます。未確認（本人がリンクを開いていない）は同じアドレスで 24 時間に 3 件までで、超えると受け付けた形で返しますがチケットは作らず、メールも送りません。未確認のチケットは 7 日で消えます（30 日から短く）。
  - **hooks の送信先の URL はデータベースでも確かめます**（私設の IP・localhost・`.internal` / `.local` / `.home.arpa` / `.lan`・同梱でない行の `banto.invalid` は `invalid_url`）。バックアップの復元（`restore_shop_data`）でも同じです。
  - **shops の採番と判定の列**（`order_seq` / `tryon_seq` / `inquiry_seq` / `legal_links_state` / `theme_version_id`）は運営者の JWT から直接 UPDATE できません（関数だけが書きます）。`option_axes` は settings の項目では変えられません。
  - **ページ・ブログ**: モジュールが OFF のショップの行は、公開中でも匿名から読めません。アイキャッチ（`image_url`）は Banto の置き場の形（`/media/pages/<ショップ>/<名前>` か `MEDIA_BASE_URL` の下の同じ鍵）だけで、ほかの URL は当てたときに外れます。ページ・記事・ブログの物理削除は運営者の JWT からできません（ブログは `blog_delete`、ページ・記事はゴミ箱と Cron の purge）。AI 用 API の `api_pages_list` / `api_articles_list` の検索語の `%` と `_` はそのままの文字として探します。
  - **拡張データ `custom.v1`**: スキームの途中にタブ・改行を挟んだ `javascript:` なども受けません（docs/app-data.md）。
  - **無効にした連携**は「つなぐ」もプラグインのデータの書き込みもできません。
  - **監査ログ**に `inquiry.deleted`・`customer.masked`・`shop.theme_version_updated`（版の settings / complete の変更）・`api_token.deleted`（連携を消したときの連鎖を含む）が増えます。
  - **お問い合わせの担当者**の一覧と 1 件の `assignee` は `user_id` と `label`（メールの `@` より前）だけになり、メールアドレスは返しません（docs/ai-access.md）。
- **0088_app_connect（プラグインに「つなぐ」）**: マニフェストに `connect_url` があるプラグインは、連携の登録で「許してつなぐ」が出ます。署名シークレットと AI 用トークンを手で写さずに、プラグインへ裏で渡します（docs/hooks.md §6）。プラグインの画面（`admin_url`）には署名付きの券 `banto_ticket` が付きます。当てるまでは、今までどおりの登録の画面です。今までの連携は何も変わりません。
- **0087_app_data_more（レビューの「もっと見る」）**: レビューのプラグインがマニフェストに公開 API（`more`）を書いていれば、商品のページのレビューの一覧に「もっと見る」が出ます。押した人のブラウザがプラグインから続きを取ります（docs/app-data.md §7）。当てるまでは「もっと見る」が出ないだけです。
- **0086_app_blocks（プラグインのブロック）**: 外部プラグインがマニフェストで提案したブロック（`::: app`）を、ページ・記事の編集の画面から置けるようになります（docs/app-data.md §6）。見せ方はテーマの snippet（無ければレビューだけ Banto の既定の見た目）。当てるまでは、編集の画面の一覧にプラグインのブロックが出ません（本文に書いた `::: app` はお客様の画面に出ます）。
- **0085_app_data_custom（拡張データの custom.v1）**: 外部プラグインが、形を決めない JSON を名前ごとに置けるようになります（`custom.v1`、docs/app-data.md §3）。Banto 自身は描かず、Liquid のテーマ（`product.apps`）とヘッドレスだけが読みます。当てるまでは、`custom.v1` の API が 409 `migration_required` を返します（レビューの `reviews.v1` は今までどおり）。
- **0084_app_data（外部プラグインの拡張データ）**: 外部プラグイン（レビューなど）が、商品に付くデータを Banto に置き直せるようになります（docs/app-data.md）。連携の画面に「プラグインの名前」、AI 用トークンにスコープ `app_data:write`（連携に結んで発行）、組織のメンバーの項目に「プラグインのデータ」（`apps`）が増えます。商品にレビューが置かれると、既定のテーマの商品のページに星・件数・一覧と構造化データが出ます。当てるまでは、どれも出ず、API は 409 `migration_required` を返します。お客様の画面は、プラグインがデータを置くまで何も変わりません。
- **0083_api_content（ページ・記事の AI 用 API）**: AI 用トークンのスコープに `content:read` / `content:write` が加わり、MCP と `/api/v1` からショップのページとブログの記事を読み書きできます（docs/ai-access.md §9）。当てるまでは、トークンの画面にこの 2 つのスコープが出ず、API は 409 `migration_required` を返します。
- **0082_page_media_thumb（メディアライブラリの小さい画像）**: ページ・記事の本文の画像を置くとき、管理画面が一覧用の小さい画像（長辺 400px）も一緒に置き、メディアライブラリの一覧はそれを並べます（列 `page_media.thumb_url` が増えるだけ）。前に置いた画像は本画像のまま並びます。当てるまでは今までどおり本画像で並びます。
- **0081_mod_blog（ブログと記事）**: 同梱モジュール「ブログ」（`/blogs/<名前>`・記事・RSS。docs/blog.md）が増えます。`plan_limits` に `articles` を置けるようになります。当てるまでは、モジュールの一覧に「ブログ」が出ません。お客様の画面は、モジュールを ON にするまで何も変わりません。
- **0080_mod_pages_publishing（ページの予約公開・ゴミ箱・リビジョン）**: ショップのページに、公開する日時（予約公開）・ゴミ箱（30 日で自動で消える。Cron）・リビジョン（保存ごとに前の版、20 まで）・アイキャッチ画像・メディアライブラリ（置いた画像の一覧）が増えます。URL の名前の重なりはゴミ箱の外だけで判定します。当てるまでは今までの画面のままで、消すとすぐ消えます。
- **0079_mod_pages（ショップのページ）**: 同梱モジュール「ページ」（「私たちについて」など、`/pages/<名前>`。docs/pages.md）と、組織のメンバーの項目「ページ」（`content`）が増えます。`plan_limits` に `pages` を置けるようになります。当てるまでは、モジュールの一覧に「ページ」が出ず、項目「ページ」も選べません。お客様の画面は、モジュールを ON にするまで何も変わりません。
- **0078_api_image_order（画像の並び順を API で決める）**: AI 用 API に `PUT /api/v1/products/{id}/images/order` と MCP の `product_images_reorder` が増えます（その商品の画像の id をすべて、並べたい順に渡す）。並べ替えると `product.updated` が届きます（0075）。当てるまでは 409 `migration_required` です。管理画面・お客様の画面は何も変わりません。
- **0077_api_image_replace（画像のファイルを差し替える）**: AI 用 API に `PUT /api/v1/images/{id}/file` が増えます（並び順・SKU への結び付けはそのままで、本画像とサムネイルだけを入れ替える。画像を WebP にする外部プラグインが使います）。当てるまでは 409 `migration_required` です。管理画面・お客様の画面は何も変わりません。
- **0076_sales_timezone（売上集計の区切りを運営者の時間帯に）**: AI 用 API の売上集計（`GET /stats/sales`・MCP の `sales_summary`）の日別・月別の区切りが、デプロイの時間帯（`BANTO_TIMEZONE`、既定 Asia/Tokyo）になります。応答の `timezone` にその名前が入ります。`BANTO_TIMEZONE` を設定していない（日本時間の）デプロイは、結果が変わりません。当てるまでは今までどおり Asia/Tokyo で区切ります。
- **0075_product_updated_skus（SKU・画像・在庫の変更でも product.updated）**: SKU と商品の画像を変えたとき、在庫を人が変えたとき、在庫がゼロ ⇄ ありに切り替わったとき（売り切れ・再入荷）にも `product.updated` を送るようになります（連携サイトの商品のキャッシュを入れ替えるため）。まだ送っていない同じ商品の知らせは重ねません。`inventory.low` のペイロードに `product_id` が足されます。当てるまでは、今までどおり商品を保存したときだけです。
- **0072_theme_api（テーマを AI 用トークンで取り込む・公開する）**: AI 用トークンのスコープ `theme:write`（取り込み・プレビューのリンク・公開していない版の削除）と `theme:publish`（公開・取り下げ）が増えます。どちらも項目「デザイン（テーマ）」を持つ人だけが付けられます。コマンド（`cli/banto-theme.mjs`）と GitHub Actions から使います（docs/themes.md「コマンドから」）。適用するまで、`/api/v1/themes` は 409 `migration_required` で、トークンの画面にもこのスコープは出ません。
- **0071_themes（Liquid のテーマの土台）**: テーマの版の表と、組織のメンバーの項目「デザイン（テーマ）」（`design`、適用するまでは選べません）が増えます。ショップの画面に「デザイン」のタブが増えます（テーマの取り込み・プレビュー・公開）。お店の画面は、テーマを公開するまで何も変わりません（docs/themes.md）。画像の置き場の `themes/` から始まるファイルは、Banto の URL の `/media/` から配らなくなります（今までそこに置いたファイルはありません）。
- **0070_mod_passkey_headless_add（ヘッドレスでパスキーを追加）**: 連携サイトの会員ページからパスキーを追加するための券の表と関数が増えます（同梱モジュール「パスキーでログイン」）。適用するまで、ヘッドレスの `POST /members/passkey/add` は 409 `migration_required` です。
- **0069_headless_account_page（会員ページを連携サイトに）**: ショップ設定のヘッドレス連携に「会員ページ」の欄が出ます（適用するまでは出ません）。入れると、会員へのお知らせのメールのリンクがそのページになります。お店で試着のメールの「お店」のリンクは、お店の画面を使わないショップでは外のサイトになります。AI 用 API の `GET /shop` がヘッドレス連携とお店の画面の使い方の設定も返します。
- **0068_mod_inquiries_assignee（お問い合わせの担当者）**: お問い合わせに担当者の列と関数が増えます（同梱モジュール「お問い合わせ」）。適用するまでは、管理画面に担当の欄・絞り込みは出ず、AI 用 API の担当者の操作は 409 `migration_required` です。既存のお問い合わせは未割り当てのまま（最初に返事をした人が担当になります）。
- **0067_order_lookup_limits（注文照会の回数の上限）**: ゲストの注文照会（番号とメールアドレス）の外れを数え、同じ IP から 1 時間に 20 回・同じ注文へ 50 回を超えると止めます。注文照会の関数 `lookup_order` を anon キーから呼べなくし、Worker が中で呼ぶ形にします（**コードを更新してから適用してください**。古いコードのまま当てると、お客様の注文照会の画面が「見つかりません」になります）。上限はショップ設定のヘッドレス連携で変えられます（適用するまでは欄が出ません）。
- **0066_headless_order_lookup（注文照会・領収書をヘッドレスで）**: 注文照会の関数（`lookup_order`・`member_order`）の中身を 1 つにまとめ（返す形は同じ）、注文メールの材料（`order_contact`）に「会員の注文か」と注文照会のページを足します。ショップ設定のヘッドレス連携に「注文照会のページ」の欄が出ます（適用するまでは出ません）。注文メールの「ご注文の状況」のリンクに `?banto_order=<注文番号>`（会員の注文なら `&banto_member=1`）が付き、会員はログインしていればその注文がそのまま開きます。注文照会・領収書の API（`/api/shops/:shop/orders/lookup`・`/orders/receipt`・`/members/orders/:number`）は適用する前から使えます。
- **0065_sku_option_axes（SKU を分ける軸）**: ショップ・カテゴリー・商品に「SKU を分ける軸」（カラー × サイズ・型番 × 長さなど）の列と関数が増えます。管理画面のカテゴリーの画面と商品の画面に欄が出ます（適用するまでは出ません）。**既存の商品は「決めていない」のまま**で、SKU の選択肢は今までどおり自由です。カテゴリーで軸を決めて「商品に当てる」を押すと、SKU がそのまま合う商品だけに当たります。お店の商品ページは、SKU の選択肢の項目がそろっている商品なら、軸ごとの選択欄（カラー → サイズ）になります（スクリプトが動かない環境では今の 1 つの選択欄）。
- **0064_inquiry_api_attachments（お問い合わせの添付を AI 用 API で）**: AI 用 API（`/api/v1`）で、お問い合わせの返事にファイルを添付し、お客様の添付を受け取れるようになります（受け取りは `inquiries:read` と `orders:pii`。docs/ai-access.md §8）。適用するまでは、添付つきの返事と受け取りは 409 です。文字だけの返事・管理画面・お客様の画面は何も変わりません。
- **0063_sku_images（SKU ごとの画像）**: 商品の画像に、どの SKU の画像か（カラー・サイズなどの選択肢）を持たせる列と関数が増えます。管理画面の商品の画像の欄に、選択肢を選ぶ欄が出ます（SKU に選択肢がある商品だけ。適用するまでは出ません）。結んだ画像がない商品は、お店の画面も商品フィードも何も変わりません。WooCommerce の取り込みは、適用したあとに取り込むと、バリエーションの画像をそのバリエーションの属性に結びます（取り込み済みの商品は、同じ CSV をもう一度取り込めば結ばれます）。
- **0062_legal_links（法務のページを連携サイトに向ける）**: ショップの行に、外のページを確かめた結果の列（`legal_links_state`）と関数が増えます。管理画面のショップ設定に「法務のページを連携サイトで出す」が出ます（適用するまでは出ません）。設定しない限り、お店の画面は何も変わりません（docs/headless.md「法務のページ」）。
- **0061_mod_inquiries（お問い合わせ）**: 同梱モジュール「お問い合わせ」（既定 OFF、docs/inquiries.md）の表と関数が増えます。組織のメンバーの項目に「お問い合わせ」（`support`）が加わります（適用するまでは選べません）。注文の画面の「この購入者の個人情報を削除（マスク）」（`mask_customer`）が、同じアドレスのお問い合わせの連絡先と本文も消すようになり、お問い合わせのメールがプランの 1 日のメールの上限（0053）に数えられます。AI 用トークンのスコープに `inquiries:read` / `inquiries:write` が加わり（適用するまでは発行できません）、バックアップの書き出しと復元にお問い合わせが入ります。お問い合わせの添付ファイルのために、R2 のバケット `banto-private`（Binding `PRIVATE`）が増えます。`wrangler.jsonc` にあるので次のデプロイで作られます。**カスタムドメインや公開の設定は付けないでください**（docs/inquiries.md「添付ファイル」）。モジュールを ON にしない限り、ほかは何も変わりません。適用するまで、モジュールを ON にしてもお問い合わせの画面は出ません。
- **コードだけの変更（2026-10-25 の監査、マイグレーション不要）**: (1) メールの送信元・宛先はアドレスの形（空白・改行を含まない）だけ受け付け、SMTP の送り手は改行を含む行を送りません。メール通知プラグインの「送信元」に改行や制御文字が入っていた場合は落とされます。(2) hooks の送信先に私設のアドレス（10.x・192.168.x・localhost 等）は登録できません。配信・マニフェストの取得・テスト送信はリダイレクトを追わず、応答の本文を上限まで（64KB / 4KB）しか読みません。(3) 書き出す CSV（注文・会員・送り状・クーポン）で、先頭が `=` `+` `-` `@` の文字列のセルは `'` を前置して文字にします（表計算ソフトで式として評価されないように）。送り状の取り込みで名前の先頭に `'` が出る場合は、その行の値を確かめてください。(4) AI 用 API のエラー文言にデータベースの内部名（制約名・列名）を出しません。
- **0057_member_reauth（会員のアカウントに入る手段の追加）**: 2026-10-25 の監査の対応。会員が **パスワードを決める・変える** と **LINE / Google を連携する** 操作は、ログインしてから 15 分以内だけできます（過ぎていれば、確かめのコードで入り直してから）。パスキーの追加と同じ守りです（盗まれた Cookie から入る手段を足されないため）。どちらも本人にメールで知らせます（メール通知プラグインの送信元が設定されているとき）。ヘッドレスの `POST /api/shops/:shop/members/password` は 15 分を過ぎると `403 reauth` を返すので、連携側はログインし直させてください。運営者の二段階認証を外すときは 6 桁をもう一度入れます。登録・解除は監査ログに残ります。
- **0056_rate_limits_2（回数の上限の締め直し）**: 2026-10-25 の監査の対応。(1) 0 円の注文（全額クーポン・0 円の商品）も「同じ人・同じ IP の未確定の予約」の上限（既定 3 / 20）に、直近 1 時間ぶんだけ数えます。(2) 会員のログインのコードの照合の失敗は「そのチャレンジを出した IP ごと」に数えます（第三者が外した回数で本人のコードが止まらない）。(3) 運営者のログインと会員のパスワードのログインのロックは「同じ IP から同じアドレスへ 15 分に 5 回」が先で、アドレス全体は 15 分に 20 回です（第三者が 5 回外しても本人は別の IP から入れる）。運営者の二段階認証の 6 桁の失敗は、パスワードの失敗とは別に数えます。(4) hooks の配信は 1 回の Cron で、Workers のプランが free なら 12 件、paid なら 50 件まで取り出します（サイトの設定 `workers_plan`）。個人情報のマスキングは配信より先に走ります。
- **0055_security_hardening_2（権限の締め直し）**: 2026-10-25 の監査の対応。適用すると次が変わります。(1) AI 用トークンは、発行者がその項目を失うと該当のスコープ（`orders:pii` を含む）が使えなくなります（発行時だけでなく、使うたびに確かめます）。(2) 組織の owner / admin が、スタッフの発行した AI 用トークンを失効できるようになります。トークンの削除・スコープや期限の書き換え・失効の取り消しはできません（失効したら発行し直す）。(3) 「全員に二段階認証を必須」は組織の owner が二段階認証を済ませた状態でだけ変えられます（直接の更新は拒否）。(4) 商品の独自項目のうち「非公開」のものは、anon キーでデータベースを直接読んでも出なくなります。お店の画面と公開 API は `product_public_get` で読みます（**適用するまでは、非公開の項目の値は anon キーを持つ人に見えます**。原価・仕入先のような値を入れている場合は早めに適用してください）。(5) WordPress のパスワードの取り込みは owner / admin だけになり、既にログインしたことのある会員には書き込みません。(6) 会員のパスキーを全部消す操作は owner / admin だけ。(7) `settings` の項目だけのスタッフは、連携の設定（決済後の戻り先・中継元の IP・外部ログインの client_id）を変えられなくなります（`integrations` が要る）。(8) 注文の発送日時は今の時刻の近くしか書けません。(9) 組織の owner / admin でない人は、組織の外にショップを作れません。
- **0053_plan_mail_limit（1 日のメールの上限）**: プランの上限に `mail_per_day`（会員のログインのコードと組織への招待を、デプロイ全体で 1 日（UTC）にいくつまで）が加わります。**既定は上限なし**で、何も変わりません。ホスティングのように送り手を共有する構成で、送り手の評判を守るためのふたです。入れ方は 0052 と同じ（`select site_settings_set('plan_limits', '{"mail_per_day": 2000}');`）。
- **0052_plan_limits（プランの上限）**: デプロイ全体で持てるショップ・商品・会員・組織のメンバーの数に上限を置けるようになります。**既定は上限なし**で、何も変わりません。上限は管理画面からは入れられず、Supabase の SQL エディタで `select site_settings_set('plan_limits', '{"products": 1000}');` のように入れます（AI 用トークンの誤操作で商品が大量にできるのを止めたいときなど）。今の数と上限は「サイトの設定」に出ます。
- **0051_audit_log（監査ログ）**: 「誰が・いつ・何を変えたか」が DB の中に自動で残るようになります（会員のメールアドレスの変更と削除、注文の状態、組織のメンバーと項目、AI 用トークンの発行と失効、ショップの独自ドメイン・Stripe の接続先・公開）。組織の owner / admin が「組織とメンバー」→「監査ログ」で読めます。メールアドレスそのものは残しません。記録は既定 365 日で消えます（`AUDIT_LOG_KEEP_DAYS`）。運営者の作業はありません。適用するまで画面は案内だけを出します。
- **0035_checkout_status（完了画面で確定と注文番号）**: 決済ページから戻った画面が「確定したか・注文番号」を引けるようになります（同梱テーマの完了画面は確認中なら自動更新し、確定したら注文番号を出す。ヘッドレスは `POST /checkout` の `status_token` と `GET /checkout/status`）。運営者の作業はありません。適用するまでは今までどおりの「受付済み」の表示です。
- **0034_relay_ips_private（中継元の IP を公開しない）**: 0033 で公開の settings（お客様の画面が読む `shop_public_get`）に含めていた中継元の IP の一覧を外します。連携側のサーバーの素の IP なので、CDN の後ろに置いていても直接攻撃できてしまうため。Worker は service_role で読みます。運営者の作業はありません（0033 を当てたのが 2026-10-18 より前なら、念のため連携側のサーバーの IP が漏れた前提で WAF の設定を見直してください）。あわせて `GET /api/v1/relay-check`（接続テスト用）と IPv6 の書き方の正規化。
- **0033_relay_limits（中継元の IP と IP ごとの上限）**: WordPress などのサーバーが Banto を中継する構成で、同じ IP の未確定の予約 20・会員ログインのコード発行 1 時間 30 回がサイト全体の上限に化ける件（外部レビューの指摘 2026-10-18）。適用すると、ショップ設定の「ヘッドレス連携」に中継元の IP と 2 つの上限の欄が出ます。**中継構成の運営者の作業**: 連携側のサーバーの送信元 IP を入れ、連携側で `X-Banto-Client-IP` ヘッダーに購入者の IP を入れる（docs/headless.md「サーバー側で中継するとき」）。ブラウザから直接呼ぶ構成（埋め込みスニペット）と同梱テーマだけの運営では何もしなくてよい。既定値と今までの動きは変わりません。
- **0032_api_checkout_terms（確認画面の文言を AI 用 API で）**: `api_shop_get` / `api_shop_update` が `checkout_terms` を扱います。運営者の作業はありません。適用前の DB に `checkout_terms` を渡すと 409 `migration_required`。
- **0031_low_fixes（監査の Low のうち v0.1.0 の前に直す分）**: (1) WooCommerce から取り込んだ注文・復元した注文をキャンセルしても在庫を戻しません（それまでは実際には動いていない在庫が増えていました）。(2) 発送済みだけでなく、キャンセル・返金済みの注文も同じ日数で個人情報を消します。顧客単位の削除（マスク）は、お店で試着の申し込みの氏名・電話・メモも消します。(3) ショップのスラッグ・独自ドメイン・注文番号の連番は組織の owner / admin だけが変えられます（「設定」の項目のメンバーは変えられません）。(4) 会員のメールアドレスの変更は組織の owner / admin だけになります（「会員」の項目のメンバーは一覧と削除のみ）。(5) 同梱プラグインの行がショップに 2 つ以上あれば古いほうを残して消し、以後は 1 つに制限します（注文メール・LINE 通知が二重に届いていた場合の原因）。(6) コードの側: 返金できない Webhook は 500 で決済事業者に再送させる、管理画面は他のページに埋め込めない、`Origin: null` の POST を拒む、Node 実行は `PUBLIC_BASE_URL` 必須（無ければ起動しない）。(7) 管理画面はショップの独自ドメインでは開けなくなります（Banto の URL へ転送。ブックマークが `https://<ショップのドメイン>/admin` の人は Banto の URL に直してください）。
- **0030_admin_sessions（運営者の入口。2026-10-18 のコード監査の段階 3）**: (1) **コードを更新した時点で全員がログアウトします**（管理画面の Cookie を暗号文に変えたため。ログインし直すだけ）。(2) 適用すると、ログアウトで**その人のすべての端末**のログインが切れます（Cookie の期限に関係なく即時）。(3) 管理者ログインは同じメールアドレスで 15 分に 5 回、同じ IP で 20 回失敗すると 15 分間断ります（Supabase には問い合わせません）。(4) 最初の運営者の Supabase Auth ユーザーを消しても、ショップか組織のメンバーが残っていれば、セットアップの運営者登録は再び開きません。**それまでは、最初の運営者の Auth ユーザーを消すと、その人のショップ・商品・注文が連鎖して消えていました**（0030 で外部キーを「空にする」に変更）。運営者を入れ替えるときは、先に「組織とメンバー」で次の owner を招待してから消してください。
- **0029_reservation_limits（予約の上限と支払額の照合。2026-10-18 のコード監査の段階 2）**: 表の作り直しはありません。(1) 決済せずに在庫を押さえ続けられないように、同じ最終確認画面（quote）からは 1 回しか予約できず、同じ人（メールアドレス）の未確定の予約は 3 つ、同じ IP は 20 までになります（`shops.settings.checkout.max_pending_per_customer` / `max_pending_per_ip` で変更。お店で試着も同じ人 3 件・同じ IP 10 件: `store_tryon.max_open_per_customer` / `max_open_per_ip`）。適用するまでは今までどおり上限なしで動きます。(2) Webhook で決済事業者が受け取った額・通貨が Banto の計算と違うと、注文を確定せずに**自動で返金**して在庫を戻します（Workers のログに `amount mismatch` と出ます）。Stripe Connect では、そのショップの接続先以外のアカウントからのイベントを無視します。(3) 会員のログインのコードの発行の枠が変わります: 同じ IP から同じ人へ 15 分 3 回・1 日 10 回、アドレス全体で 1 日 30 通、ショップ全体で 1 時間 100 通・1 日 500 通（`settings.members_login_limits.per_hour` / `per_day`）。新しいコードを出しても直近 3 つは有効です。(4) **会員の API（`/api/shops/<slug>/members/*`）の CORS は、ショップ設定の「決済後の戻り先として許可するサイト」のオリジンだけ**に返します。別ドメインの画面から会員のログインを使っているなら、そのサイトを許可リストに入れてください（これはコードの更新だけで変わります）。
- **0028_security_hardening（セキュリティの締め直し。2026-10-18 のコード監査）**: 表の作り直しはありませんが、権限が変わります。(1) お客様の画面（anon）が読める `shops` の列を絞り、`settings` は公開の鍵だけを `shop_public_get` / `shop_public_list` で受け取ります。適用するまで Banto は今までどおり列を読み、適用後は関数に切り替わります（isolate ごとに最大 60 秒ずれる）。**anon キーで `shops.settings` や `stripe_account_id` を直接読んでいた独自の連携は動かなくなります**（公開 API `/api/shops/<slug>` を使ってください）。(2) AI 用トークンのスコープは発行者の項目まで。スタッフが項目以上のスコープで発行していたトークンは、そのスコープだけ `unauthorized` になります（発行し直すか、項目を足す）。返金・キャンセルには発行者の `orders_cancel` が要ります。(3) `orders` を管理画面の JWT で直接更新できる列は `status` / `shipped_at` だけ、遷移は 支払い済み → 発送済み だけ（キャンセル・返金は今までどおり画面のボタン = `cancel_order`）。(4) `customers` のパスワードのハッシュ・世代は運営者にも見えません（バックアップの書き出しにも含まれません）。(5) `shop_payment_options` は決済プラグインの表示に要る設定だけ返します。(6) 管理画面から積める hooks のイベントは `product.updated`（catalog）と `order.shipped`（orders）だけ。
- **0009_catalog_import（一括取り込み）**: 同梱モジュール「WooCommerce から取り込み」が使います。適用するまで、取り込みの画面は「データベースの更新が必要」と案内して止まります（他の機能には影響しません）。
- **0010_coupons（クーポン）**: 同梱モジュール「クーポン」が使います。注文の表に値引きの列（`discount_jpy` など）が増え、注文確定・解放・キャンセルの関数を差し替えます（値引きの無い注文の動きは変わりません）。適用するまで、クーポンの画面は「データベースの更新が必要」と案内します。
- **0027_tryon_shop_names（スタッフの申し込みの一覧のショップ名）**: 実店舗のスタッフの申し込みの一覧に、どのショップの申し込みかを出すための関数が増えます（名前と id だけ）。適用するまでは、ショップの列が出ないだけです。
- **0026_tryon_api（お店で試着の AI 用・会員用の操作、AI 用トークンの発行者の確認）**: AI 用トークン・会員ページから試着の申し込みを扱う関数が増えます。あわせて、**AI 用トークンは発行した人がそのショップの「連携」の項目（組織の owner / admin を含む）を持っている間だけ使える** ようになります。招待したメンバーが発行したトークンは、そのメンバーを外すと使えなくなります（docs/ai-access.md）。
- **0025_store_tryon（実店舗・お店で試着）**: 組織の実店舗（営業時間・臨時休業）とショップで使う店舗、実店舗のスタッフの項目、試着の申し込みの表と関数が増えます。有効にしているメール通知・LINE 通知のプラグインに、試着のお知らせのイベントを足します。0024 の後に適用します。モジュールを ON にしなければ動きは変わりません（docs/store-tryon.md）。
- **0024_organizations（組織・メンバー・権限）**: 組織・メンバー・招待の表が増え、ショップに組織の列が付きます。今の運営者ごとに組織を 1 つ作り、その人を owner にして、ショップを組織に入れます（今までどおり全部を操作できます）。権限を確かめる関数を「ショップごとの項目」で確かめるように差し替えます。適用すると、管理画面の「組織とメンバー」からメンバーを招待できます（docs/knowledge/11-organizations.md）。
- **0023_woo_history（WooCommerce の過去の注文・クーポンの使用履歴）**: 注文に取り込み元の ID、明細に品名の列が増え、明細の SKU が空でもよくなります（Banto に無い商品の過去の明細）。クーポンの使用記録は予約が無くてもよくなります（取り込んだ使用）。過去の注文の取り込み（`import_orders`）・クーポンの使用回数（`import_coupon_usage`）・メールアドレスで絞ったクーポンの個別発行（`coupon_grants_for_emails`）・復元の続き（`restore_history`）の関数が増え、注文照会（`lookup_order`）・会員の注文（`member_order`）・購入後のクーポンの自動発行を差し替えます。取り込みを使わなければ動きは変わりません（docs/woo-import.md）。
- **0022_tracking（送り状番号・注文メールの税の内訳・バックアップの続き）**: 注文にお問い合わせ番号の列が増え、送り状番号の取り込み（`ship_orders`）・WooCommerce の税区分の取り込み（`import_tax_classes`）・復元の続き（`restore_commerce`）の関数が増えます。注文照会（`lookup_order`）とメール通知の連絡先（`order_contact`）を差し替えます。適用するまで、お問い合わせ番号は保存できず（注文の画面に案内が出ます）、メールの税の内訳はすべて標準税率として出し、復元ではクーポンと注文の値引きが戻りません（docs/shipping-labels.md §3、docs/backup.md）。
- **0021_line_messaging（LINE 公式アカウント）**: ショップごとの LINE のチャネルアクセストークン（暗号文）の表と、注文を LINE で知らせる相手を引く関数が増えます。設定しなければ動きは変わりません（docs/line.md）。
- **0020_coupon_auto（クーポンの自動発行・先着）**: キャンペーンに「自動で配る」「先着の獲得ページ」の設定が増えます。設定しなければ動きは変わりません。
- **0019_coupon_grants（発行して配るクーポン）**: 発行済みのクーポンの表が増え、クーポンの判定（`coupon_lookup`）と回数の予約（`apply_reservation_discounts`）を差し替えます。今までのクーポンの動きは変わりません（docs/coupons.md「発行して配る」）。
- **0018_delivery（配送の指定）**: 注文に「配送の指定」の列が増えます（同梱モジュール「配送日時の指定」が使います）。適用するまでは、モジュールを ON にしないでください（docs/delivery-time.md）。
- **0017_tax（軽減税率と領収書）**: 商品に「税の区分」、注文の明細に確定した時点の税率が増えます。注文照会の関数を差し替えます。適用するまでは、すべて標準税率として表示します（docs/tax.md）。
- **0016_member_notice（パスワードでのログインの知らせ）**: `member_password_login` を差し替え、知らせのメールの送信元も返すようにします。適用するまでは知らせを送らないだけで、ログインは今までどおり動きます。
- **0015_shop_domain（ショップごとの独自ドメイン）**: `shops` に `domain` の列が増えます。ショップ設定の「独自ドメイン」に入れたショップだけ、そのドメインで公開され、会員のログインの戻り先・メールのリンク・決済後の戻り先もそのドメインになります。入れなければ動きは変わりません（docs/custom-domain.md）。
- **0014_member_oauth（LINE・Google でログイン）**: 同梱モジュール「LINE でログイン」「Google でログイン」が使います。表 `member_identities`・`member_handoffs`・`shop_oauth_clients`（ショップごとの設定。シークレットは暗号文）が増えます。モジュールを ON にしなければ動きは変わりません（docs/members.md「LINE・Google でログイン」）。
- **0013_member_password（会員のパスワード）**: `customers` にパスワードの列が増えます（bcrypt。照合は DB の中）。ショップ設定の「パスワードでもログインできる」をオンにしたときだけ使われます。WordPress のパスワードの取り込みもこれを使います。
- **0012_member_auth（会員のアカウントを店ごとに）**: 会員は Supabase Auth のユーザーではなく、ショップごとの `customers` 行になります。ログインはパスワードなし（メールの 6 桁のコードかリンク）。表 `member_login_challenges` と会員用の関数が増え、`attach_reservation_customer` を差し替えます。Supabase Auth を前提にした会員の経路（0004 の会員の RLS・0011 の関数）は消します。適用するまで会員のログインは「ただいまログインできません」と案内します。会員のログインのメールは、メール通知プラグインの送信元から送るので、プラグインを有効にしておいてください（docs/members.md）。
- **0011_customer_import（会員の取り込み）**: 0012 で置き換えました（関数は 0012 が消します）。
- **0008_catalog（カテゴリー・ブランド・カスタム項目・SKU の選択肢 / JAN / 通常価格）**: 適用するまで、管理画面にカテゴリーの欄は出ず、カテゴリー画面は適用を案内します。商品の保存・ストアフロント・公開 API・バックアップは今までどおり動きます。
- **0007_tags（商品のタグ）**: 適用するまで、商品にタグを付けて保存すると「データベースの更新が必要です」と案内が出ます（タグが空なら今までどおり保存できます）。ストアフロントと公開 API はタグなしとして動きます。

## 3. 手動対応項目

GitHub Releases のリリースノートに「手動対応」の項があれば実施します。例:

- Cloudflare の「変数とシークレット」に項目を追加する
- Stripe の Webhook で購読するイベントを追加する

### Amazon Pay の IPN（即時支払い通知）の署名

Amazon Pay の IPN（`/webhooks/amazon-pay`）は、Amazon SNS の署名と、通知を送ったトピック（`TopicArn`）と、`MerchantID` を確かめてから処理します。どれかが合わない通知は 403 で断り、Amazon Pay の API を呼びません。

**Amazon Pay を使っている運営者は、IPN のトピックを許す設定が要ります**（docs/plugins.md「IPN を受け付ける（トピックの許可）」）。設定するまでは IPN が断られ、Worker のログに `amazon-pay ipn: TopicArn not allowed: …` と出ます（Worker の実行の単位ごとに 1 分 5 行まで、少なくとも 1 度）。このデプロイが使う環境（テスト環境か本番）の ARN だけを、デプロイの変数 `AMAZON_PAY_IPN_TOPIC_ARNS` に入れてください。IPN は取りこぼしの保険で、お客様がお店に戻ったときの確定は設定が無くても今までどおりです。Amazon Pay に無かった Charge の通知は、受け取らずに 503 を返すようになりました（Amazon Pay が再送します）。

### これから無くなる互換（期限）

- （済）**v0.13.0**: カートの古い名前の Cookie（v0.12.0 より前に入れたカート）を読まなくなりました。そのお客様のカートは空に戻ります（入れ直せます）。
- **2026 年末（下の Supabase のキーの廃止と同じ時期）**: `SESSION_SECRET` が必須になります。ダッシュボードに「SESSION_SECRET が設定されていません」と出ているデプロイは、それまでに設定してください（設定すると全員がログアウトし、暗号化して保存した値は入れ直しになります。[docs/env.md](env.md)）。

### Supabase の新しい API キー（2026 年末まで）

Supabase は今までの API キー（JWT の anon / service_role）を 2026 年末に廃止する予定です。廃止の前に、`SUPABASE_ANON_KEY` を Publishable key（`sb_publishable_…`）に、`SUPABASE_SERVICE_ROLE_KEY` を Secret key（`sb_secret_…`）に替えてください。新しいキーを読めるのはこの版からです。**先に `SESSION_SECRET` が入っていることを確かめます**（入っていないと、キーを替えた時点でログインや暗号化した秘密が無効になります）。手順は docs/env.md「今までのキーから切り替える」。自前で立てた PostgREST + GoTrue はそのままです。

## バージョニングの約束

- セマンティックバージョニング（MAJOR.MINOR.PATCH）
- MINOR までは後方互換。データベースの破壊的変更は MAJOR でのみ行い、1つ前の MAJOR からの移行ガイドを必ず付けます
- カラムの削除・リネームは2段階（新カラム追加 → 次の MINOR で旧カラム削除）
- データベースの変更は「足すだけ」にします（表・列・関数の追加）。コードは、ひとつ前のマイナー版のデータベースのままでも動くように書きます（上の「適用するまでのあいだ」）
- v0.14.0 は 0001〜0194 を土台にします（v0.13 系のセットアップで全部適用されています）。v0.12 系以前から上げるときは、先に v0.13.0 のコードのまま最新まで適用してから v0.14.0 にしてください
- v0.13.0 は 0001〜0141 を土台にします（v0.12 系のセットアップで全部適用されています）。v0.11 系以前から上げるときは、先に v0.12.0 のコードのまま最新まで適用してから v0.13.0 にしてください
- v0.12.0 は 0001〜0120 を土台にします（v0.11 系のセットアップで全部適用されています）。v0.10 系以前から上げるときは、先に v0.11.0 のコードのまま最新まで適用してから v0.12.0 にしてください
- v0.11.0 は 0001〜0111 を土台にします（v0.10 系のセットアップで全部適用されています）。v0.9 系以前から上げるときは、先に v0.10.0 のコードのまま最新まで適用してから v0.11.0 にしてください
- v0.10.0 は 0001〜0109 を土台にします（v0.9 系のセットアップで全部適用されています）。v0.8 系以前から上げるときは、先に v0.9.0 のコードのまま最新まで適用してから v0.10.0 にしてください
- v0.9.0 は 0001〜0105 を土台にします（v0.8 系のセットアップで全部適用されています）。v0.7 系以前から上げるときは、先に v0.8.0 のコードのまま最新まで適用してから v0.9.0 にしてください
- v0.8.0 は 0001〜0096 を土台にします（v0.7 系のセットアップで全部適用されています）。v0.6 系以前から上げるときは、先に v0.7.0 のコードのまま最新まで適用してから v0.8.0 にしてください
- v0.7.0 は 0001〜0088 を土台にします（v0.6 系のセットアップで全部適用されています）。v0.5 系以前から上げるときは、先に v0.6.0 のコードのまま最新まで適用してから v0.7.0 にしてください
- v0.6.0 は 0001〜0083 を土台にします（v0.5 系のセットアップで全部適用されています）。v0.4 系以前から上げるときは、先に v0.5.0 のコードのまま最新まで適用してから v0.6.0 にしてください
- v0.5.0 は 0001〜0078 を土台にします（v0.4 系のセットアップで全部適用されています）。v0.3 系以前から上げるときは、先に v0.4.3 のコードのまま最新まで適用してから v0.5.0 にしてください
- v0.4.0 は 0001〜0070 を土台にします（v0.3.0 のセットアップで全部適用されています）
- v0.3.0 は 0001〜0061 を土台にします（v0.2.0 のセットアップで全部適用されています）。v0.1.0 から v0.2.0 のコードに上げたあと 0061 まで当てていないデータベースは、v0.3.0 にする前に v0.2.0 のコードのまま最新まで適用してください（管理画面の「アップデート」）
- v0.2.0 は 0001〜0054 を土台にします（v0.1.0 のセットアップで全部適用されています）。v0.1.0 のときにアップデート画面で 0054 まで当てていなかった（v0.1.0 より前の開発版から上げてきた）データベースは、v0.2.0 にする前に v0.1.0 のコードのまま最新まで適用してください
- MAJOR の更新では自動更新を促しません。リリースノートの移行ガイドを読んでから判断してください

## うまくいかないとき

| 症状 | 確認すること |
| --- | --- |
| 再配置後に管理画面が開かない | 新しい変数・シークレットが未設定。`/admin/setup` を開くと不足が一覧されます |
| 「未適用のマイグレーションがあります」が消えない | アップデート画面で適用したか。エラーが出た場合はその内容を確認 |
| 追いつかせたあと Cloudflare のビルドが止まる | ログに Worker の名前が違うと出ていれば、`wrangler.jsonc` の `name` が Worker の名前と違います。コピーの `name` を Worker の名前に直します |
| 「Banto に追いつく」が `git push` で失敗する | コピーの Settings → Actions → General の「Workflow permissions」を Read and write permissions にします |
| 「Banto に追いつく」が `workflow` の権限が無いと言って止まる | コピーに `sync-banto.yml` 以外のワークフローがあると、それを消す push が断られます。GitHub の画面でそのファイルを消してから、もう一度 Run workflow を押します |
| Sync fork に「This branch is out-of-date」以外の表示（フォーク） | フォークを直接編集していると衝突します。編集していなければ Update branch で進めます |
