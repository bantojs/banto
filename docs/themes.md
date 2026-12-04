# テーマ（Liquid）

> 状態: 段階 3 まで（2026-11-17）。管理画面の「デザイン」か、コマンド（`cli/banto-theme.mjs`）・GitHub Actions からテーマを取り込み、プレビューで確かめて公開できます。Liquid のテーマで描くのは一覧・商品・カート・検索・レジ（配送先・最終確認）・購入の完了・法務・ショップのページ・ブログと記事・会員ページ・会員のログイン・お店で試着・注文照会・お問い合わせ・404 です（どれもテンプレートが無いか描けなかったときは既定のテーマ。テンプレートの名前は下の表）。決済はホスト型のページ（Stripe・KOMOJU・Amazon Pay など。代金引換は決済のページなし）です。送料のページ・Amazon Pay の中継のページ・領収書の印刷の画面、会員のパスキー・ログイン中の端末・パスワードを決める画面は既定のテーマか Banto の画面が描きます。

Banto のお店の画面は、同梱の既定のテーマ（TSX、`src/themes/default/`）で描きます。これに加えて、**Liquid で書いたテーマ**を取り込んで、Worker を配置し直さずに見た目を変えられるようにします。

## 使える条件

| 条件 | 理由 |
| --- | --- |
| Cloudflare Workers の **有料プラン**（または Node で動かす） | Liquid の描画は既定のテーマより重く、凝ったテーマは無料プランの CPU の上限（1 リクエスト 10ms）に収まりません。無料プランでは既定のテーマを使います。判定はサイトの設定の「Workers のプラン」 |
| ショップに **独自ドメイン** がある | テーマの JS は、お店の画面と同じオリジンで動きます。管理画面は独自ドメインでは開かないので、テーマの JS が管理画面に届きません。独自ドメインの無いショップは既定のテーマのままです |
| 権限の項目「デザイン（テーマ）」（`design`） | テーマを取り込み・公開できるのは、この項目を持つ人（組織の owner / admin を含む）だけです。テーマの JS はショップのドメインでお客様の画面に入るので、この項目は「お店の画面に任意の JS を置ける」強い権限です（信頼できる人にだけ渡してください）。レジと会員ページもテーマの JS が動くので、`customers` / `orders` の項目が無くても配送先・会員の氏名住所・注文の内容に届きます。**`customers` / `orders` の項目と同じ重さで渡してください**。パスワードの設定・LINE / Google の連携・退会・パスキーの追加はフォームの送信だけ受け（JS の `fetch` からの POST は 403）、退会・連携の解除・パスキーの削除・全端末ログアウトはログインしてから 15 分以内のセッションだけです |

## 書き方

- 言語は Liquid です。オブジェクト・フィルター・タグの名前は、Shopify のテーマを書いたことのある人がそのまま書けるように合わせます（下の一覧）。Shopify のテーマのファイルをそのまま持ち込むことは想定していません（テーマごとのライセンスを確かめてください）。Shopify は Shopify Inc. の商標です。Banto は Shopify Inc. と関係ありません。
- **出力は既定でエスケープします。** `{{ product.title }}` に `<` が入っていても HTML になりません。`{{ x | escape }}` と書いても二重にはなりません。生の HTML を出すときだけ `{{ x | raw }}` と書きます。
- テーマは渡されたデータを描くだけです。データベース・秘密の値・外への通信には触れません。
- 1 ページの描画には上限があります（描く手数・作る文字列の量・出力の大きさ。テンプレート・セクション・レイアウトで 1 ページ分を分け合います）。超えたページは描かずに止めます。JSON のテンプレートのセクションは 25 まで、1 つのセクションのブロックは 50 までです。
- `{% capture %}` で作った文字列と、設定の種類が `richtext`・`inline_richtext`・`html` の値は、HTML のまま出ます（中の `{{ }}` はその時点でエスケープ済み）。`text` などほかの種類の設定は文字としてエスケープします。
- エスケープは出すときに 1 回だけです。`{{ x | escape | upcase }}` のように `escape` のあとに別のフィルターを通すと、文字列に戻ってもう一度エスケープされます（`escape` は最後に書きます）。
- `json` の出力は `<script>` の中に書くためのもので、`<`・`>`・`&` だけを逃がします。HTML の属性の中に書くときは `{{ x | json | escape }}` にします（Shopify と同じ）。

## 置き場

- Banto をホスティングして貸す構成では、プランの上限 `plan_limits.theme_versions`（0073）で、この Banto 全体で置けるテーマの版の数を決められます（0 なら Liquid のテーマを取り込めず、公開中の版も描きません。0074）。1 つのショップに 20 までの上限はそのままです。

- テーマの版ごとに、テンプレート・設定・翻訳を 1 つのファイルに束ねて、公開しない置き場（R2 の `banto-private`、Node は `PRIVATE_MEDIA_DIR` か `S3_PRIVATE_BUCKET`）の `themes/<ショップ>/<版>/` に置きます。資産（CSS・JS・画像）はショップのドメインの `/_theme/` から Worker が配ります。公開しない置き場が無い構成では、画像と同じ置き場に置きます（`/media/` からは配りません）。データベースには置き場の鍵と、運営者が選んだ設定の値だけを持ちます（`theme_versions`、0071）。
- テーマの CSS・JS・画像は、ショップのドメインから配ります。Banto の URL の `/media/` からは配りません。
- 公開中の版は 1 つで、取り下げると既定のテーマに戻ります。公開・取り下げと、プレビューを開いたことは監査ログに残ります。
- 公開しない置き場ができる前に取り込んだ版は、画像と同じ置き場に残ったまま読めます。`MEDIA_BASE_URL`（R2 のカスタムドメイン）を使っているときはその URL から直接読めてしまうので、取り込み直してから前の版を消すと、公開しない置き場だけになります（消すと両方の置き場から消えます）。テーマに秘密の値を書かないのは今までどおりです。
- 管理画面の JSON の書き出し（バックアップ）にテーマは入りません。zip を手元に残しておいてください。

## 取り込み・プレビュー・公開（管理画面の「デザイン」）

1. ショップの画面の「デザイン」のタブを開きます（項目「デザイン（テーマ）」を持つ人と、組織の owner / admin に出ます）。
2. テーマのフォルダ（`layout`・`templates`・`sections`・`snippets`・`config`・`locales`・`assets`）を zip にして取り込みます。zip はブラウザの中で開き、Banto がすべてのテンプレートを確かめてから版として置きます。知らないフィルター・タグ、壊れた JSON、置けない資産があれば、ファイルの名前と理由を出して断ります。資産を送り終えるまでの版には「取り込み途中」と出て、公開できません（途中で止まったら取り込み直します）。送り終えた版の資産は差し替えられません。翻訳はデプロイの言語のものと `*.default.json` だけを取り込みます。Workers の無料プランでは取り込めません。
3. 版の「プレビュー」で、ショップのドメインに、まだ公開していない版を開けます（リンクは 30 分。開いた端末でだけ、そのあいだ続きます。ショップを公開する前は開けません）。プレビューの画面では下に帯が出て、テンプレートの誤りはその場所に赤く出ます。検索エンジンには載せません。版に保存した設定の値もプレビューに効きます（0074）。
4. 「公開する」で切り替わります（お店の画面は 30 秒ほどで切り替わります）。「取り下げる」と既定のテーマに戻ります。版は 1 つのショップに 20 まで置け、公開中でない版は消せます。

## 設定を変える（管理画面の「デザイン」→ 版の「設定」）

テーマのファイルを直さずに、色・文字・画像・オン / オフなどの値を画面で変えられます（Shopify のテーマエディタの値の欄に当たります）。

- 欄はテーマの宣言から作ります: `config/settings_schema.json`（テーマ全体）、JSON のテンプレート（`templates/*.json`）とセクションのまとまり（`sections/*.json`）に置いたセクションの `{% schema %}`、`{% section %}` で置いたセクション。ブロックの値も変えられます。
- 画面で変えられる種類: `text`・`textarea`・`richtext`・`inline_richtext`・`html`・`url`・`video_url`・`number`・`range`・`checkbox`・`select`・`radio`・`color`・`color_background`・`font_picker`・`image_picker`（テーマの `assets/` の画像から選ぶ）。`header`・`paragraph` は見出しと説明として出します。ほかの種類（`collection`・`product`・`link_list` など）はテーマのファイルの値のままです。
- 欄の名前は宣言の `label`。`t:` で始まるものは `locales/<言語>.schema.json`（無ければ `*.default.schema.json`）から引きます。
- 値は種類ごとに確かめます（色は `#rrggbb`、数は `min`・`max`、選ぶ欄は宣言にある値、URL は `https://` か `/` から、文字は 500 字、長い文は 10,000 字まで）。`richtext`・`html` の値は HTML のまま出ます（テーマを書く人と同じ「デザイン」の項目の人だけが入れる値です）。
- 置くのは版の設定の値だけで、テーマのファイルは変えません。テーマのファイルの値と違うものだけを置き、1 つの版で 64 KB まで。公開中の版で保存すると、お店の画面は 30 秒ほどで切り替わります。公開していない版は保存してからプレビューで確かめます。
- 触っていない欄は変えません。画面では直せないテーマのファイルの値（`shopify://` の URL や画像など）も、そのまま送り返せば元の値のままです。
- **セクションの並び**: JSON のテンプレート（`templates/*.json`）とセクションのまとまり（`sections/*.json`）ごとに、並べ替え・外す・足すができます。番号の小さい順に並べ、チェックを外したセクションは表示しません。足せるのは `{% schema %}` に `presets` のあるセクションだけで（Shopify と同じ）、ひな形の最初のもの（`presets[0]` の `settings`・`blocks`）の中身で末尾に入ります。1 つの置き場に 25 個まで。`{% section %}` で置いたセクションは並べ替えられません。
- 並びも版の設定の値（`__layout`）に置き、テーマのファイルは変えません。テーマのファイルの並びと同じなら置きません。ブロックの並べ替え・足すは、テーマのファイルを直して取り込み直します。

## コマンドから（`cli/banto-theme.mjs`）

テーマのフォルダから直接取り込めます。Shopify CLI の `theme push` / `theme dev` に当たるものです。依存のない 1 ファイルの Node スクリプト（Node 20 以上）なので、テーマのリポジトリに写して使えます。

npm のパッケージにはしていません（メンテナの決定 2026-10-29）。使っている Banto と同じ版のファイルを、リリースのタグから取ってテーマのリポジトリに置きます（API の形が Banto の版と合うように。版を上げたら取り直します）。

```bash
curl -fsSLo banto-theme.mjs https://raw.githubusercontent.com/bantojs/banto/<使っている版のタグ>/cli/banto-theme.mjs
```

1. 管理画面 → ショップ → **AI 連携** でトークンを発行します。取り込みとプレビューは `theme:write`、公開まで行うなら `theme:publish` も付けます（付けられるのは「デザイン（テーマ）」の項目を持つ人だけ。0072）。
2. Banto の URL とトークンを環境変数で渡します（トークンはコマンドの引数に書かない）。

```bash
export BANTO_URL=https://banto.example.com  # Banto の URL（管理画面を開く URL。AI 用 API はショップの独自ドメインでは開かない）
export BANTO_TOKEN=banto_...
node cli/banto-theme.mjs push ./theme              # 新しい版として取り込み、プレビューのリンクを出す
node cli/banto-theme.mjs push ./theme --publish    # 取り込んで公開する（theme:publish）
node cli/banto-theme.mjs dev ./theme               # 見張って、変えるたびに取り込み直す（前の dev の版は消す）
node cli/banto-theme.mjs list                      # 版の一覧（* が公開中）
node cli/banto-theme.mjs publish <版の id>         # 公開（theme:publish）
node cli/banto-theme.mjs unpublish                 # 既定のテーマに戻す（theme:publish）
node cli/banto-theme.mjs prune --keep 5            # 公開していない古い版を消す（取り込みの途中の新しい版は残す）
```

- 取り込む中身は管理画面の zip と同じです（`layout`・`templates`・`sections`・`snippets` の `.liquid`、`templates`・`sections`・`config`・`locales` の `.json`、`assets/` の直下）。翻訳はデプロイの言語と `*.default.json`（設定の画面の文言の `*.schema.json` も同じ）だけ。それ以外のファイル（`README.md` など）と `.` で始まるものは送りません。
- 検査は Banto がします。誤りはファイルの名前と理由がそのまま出ます。資産を送り終える前に止まった版は、CLI が消します。
- `BANTO_URL` は `https://`（手元の `localhost` だけ `http://` も使えます。トークンを平文で送らないため）。混んでいるとき（429）と、読む・置く・消す要求の一時的な失敗はやり直しますが、版を作る・置き終える・公開する要求（POST）は、届いたか分からないときにやり直しません（版が二重にできないように）。
- 置き終えた版の資産は差し替えられません。置き終える処理は、先に資産の受け付けを締めてから揃っているかを確かめます（締めた後に届いた資産は捨てます）。
- `dev` はプレビューのリンクを毎回出します（版が変わるので、新しいリンクを開き直します）。手元でテーマを描くことはしません（描くのは Banto。手元にお店のデータを持ち出さないため）。
- 経路は AI 用 API の REST（`/api/v1/themes`、docs/ai-access.md）です。公開・取り下げ・プレビューを開いたことは監査ログにトークンの名前で残ります。
- **API で出したプレビューのリンクは、お店のオリジンから切り離して描きます**（CSP の `sandbox`）。リンクは開いた人に結ばれない（渡せばだれでも開ける）ので、`theme:write` だけで、まだ公開していない版の JS をお店のオリジンで買い物客に動かさせないためです。テーマの JS は動きますが、お店の Cookie を使った問い合わせ（`/cart.js` など）やフォームの送信はカートに届かず、`type="module"` のスクリプトは読み込めません。レジと会員ページはテーマで描きません。カート・レジまで確かめるときは、管理画面の「デザイン」からプレビューを開きます（そちらは切り離しません）。

### GitHub Actions から

プルリクエストでプレビュー、`main` への push で公開する例を `examples/theme-github-actions/` に置いています。プレビュー用（`theme:write`）と公開用（`theme:write` + `theme:publish`）でトークンを分け、公開用は GitHub の Environment の承認の後ろに置くのを勧めます。

## テーマのファイルの並び

| 置き場 | 中身 |
| --- | --- |
| `layout/theme.liquid` | ページの外枠（必須）。`{{ content_for_header }}` を `<head>` の中に、`{{ content_for_layout }}` を本文に書きます |
| `templates/index`・`collection`・`product`・`404`（`.json` か `.liquid`） | ページの種類ごとの中身。`.json` はセクションの並び（`sections` と `order`） |
| `sections/*.liquid` | セクション。`{% schema %}` に設定の宣言（既定値が使われます） |
| `sections/*.json` | セクションのまとまり（`{% sections 'header-group' %}`） |
| `snippets/*.liquid` | 部品（`{% render 'card', product: product %}`） |
| `snippets/page-products.liquid`（任意） | ショップのページの「商品を並べる」ブロックの見た目（下の「使える名前」のショップのページ） |
| `snippets/app-<連携>-<ブロック>.liquid`・`snippets/app-<ブロック>.liquid`（任意） | 外部プラグインのブロック（`::: app`、0086）の見た目。`block`・`product`・`reviews`・`data` を渡す。無ければ Banto の既定の見た目（レビューだけ）。docs/app-data.md §6 |
| `snippets/part-<部品>.liquid`（任意） | ショップのページを商品詳細・商品一覧の**ひな形**にしたとき（docs/pages.md「ひな形の割り当て」）の部品（`::: current part=<部品>`）の見た目。下の「ひな形の部品」 |
| `snippets/page-articles.liquid`（任意） | ショップのページ・記事の「記事を並べる」ブロックの見た目。`articles`（記事の一覧の形。`url` は記事ごとのブログのもの）・`blog`（ブログをまたぐブロック（0140）では空）・`blogs`（ブロックのブログ。1 つなら `blog` と同じ 1 件）・`block`（`layout`（`grid` / `list`）・`limit`・`tag`・`style`・`index`）を渡す。無ければ Banto の既定のカード（`ul.banto-articles__list`） |
| `config/banto_patterns.json`（任意） | 編集の画面のブロックの一覧に出す「パターン」（下の「パターンとブロックのスタイル」） |
| `config/banto_block_styles.json`（任意） | ブロックごとの見た目の選択肢（下の「パターンとブロックのスタイル」） |
| `blocks/*.liquid` | テーマのブロック（`{% content_for 'blocks' %}`・`{% content_for 'block', type: 'x', id: 'y' %}`）。`{% schema %}` に設定の宣言 |
| `config/settings_schema.json`・`settings_data.json` | テーマの設定の宣言と既定の値（`settings.*`） |
| `locales/ja.json`（・`*.default.json`） | 翻訳（`{{ 'products.add_to_cart' \| t }}`） |
| `assets/*` | CSS・JS・画像・フォント（`{{ 'theme.css' \| asset_url \| stylesheet_tag }}`）。HTML と SVG は置けません |

テンプレートが無い種類のページは、既定のテーマで描きます。テーマに誤りがある・上限を超えたときも、そのページは既定のテーマで描き、お店は止まりません（セクションの中の誤りは、そのセクションだけを空にします）。

## パターンとブロックのスタイル（メンテナの決定 2026-10-30）

ページと記事の本文は Banto の決まった書式で、ブロックは Banto のものだけです（テーマを替えても本文が崩れないように）。テーマはその上に 2 つを足せます。

**パターン**（`config/banto_patterns.json`）: よく使うブロックの組み合わせに名前を付けたもの。編集の画面のブロックの一覧の「テーマのパターン」に出て、選ぶとカーソルの位置に普通のブロックとして入ります（入れた後はテーマと結びつきません）。Banto にも既定のパターン（ヒーロー・特長を 3 つ・よくある質問・画像と文）があります。

```json
{
  "patterns": [
    {
      "name": "lookbook",
      "title": { "ja": "ルックブック", "en": "Lookbook" },
      "description": "画像を大きく見せる入口",
      "body": ":::: cover height=l\n## 秋の装い\n::::"
    }
  ]
}
```

- `name` は英小文字・数字・ハイフン（40 字まで、重ならない）、`title` は 60 字まで、`description` は 160 字まで、`body` は 20,000 字まで（docs/pages.md の書式）。40 個まで。
- `title` と `description` は文字か、言語ごとの文字（`{"ja": …, "en": …}`。デプロイの言語が無ければ最初のもの）。

**ブロックのスタイル**（`config/banto_block_styles.json`）: ブロックの種類ごとの見た目の選択肢。編集の画面のブロックの設定に「スタイル」として出て、本文には `style=<名前>` が残り、HTML には class `banto-style-<名前>` が付きます。見た目はテーマの CSS で書きます。

```json
{
  "group": [{ "name": "framed", "label": { "ja": "細い罫線で囲む", "en": "Framed" } }],
  "button": [{ "name": "outline", "label": "線だけ" }],
  "text": [{ "name": "lead", "label": "リード文" }, { "name": "eyebrow", "label": "小見出し" }]
}
```

- 付けられるブロック: `group`・`columns`・`column`・`cover`・`media`・`gallery`・`accordion`・`button`・`products`・`articles`・`text`。
- **`text`（文字のスタイル）**: 段落・見出し・リストの見た目（リード文・英字の小見出し・注記など）。本文は `::: text style=lead`〜`:::` の囲みになり、HTML は `<div class="banto-text banto-style-lead">` の中に今までどおりの `<p>`・`<h2>`・`<ul>` が並びます。CSS は `.banto-text.banto-style-lead p { … }` のように中の要素に書きます。テーマが `text` のスタイルを決めているときだけ、編集の画面のブロックの一覧に「文字のスタイル」が出て、段落・見出し・リストを選んだときの設定にもスタイルの欄が出ます（選ぶとその場で囲む。「既定」に戻すと囲みを外す）。1 つに 24 個まで、`name` は英小文字・数字・ハイフン（30 字まで）、`label` は 40 字まで。
- テーマを替えて、その名前がテーマに無くなっても本文はそのまま（class が付くだけで、見た目は既定に戻る）。編集の画面では前の名前も選んだまま残ります。
- どちらのファイルも、取り込むときに形を確かめます（誤りはファイル名と場所で知らせ、取り込まない）。

## ひな形の部品

ショップのページを商品詳細・商品一覧・ブログの一覧のひな形にしたとき（docs/pages.md「ひな形の割り当て」）、本文の部品（`::: current part=buy` など）は、テーマに `snippets/part-<部品>.liquid` があればそれで描きます。無い部品は既定のテーマの見た目のままです（色の見本・お店で試着のボタン・下に固定のバー・テーマの商品カードを、部品ごとにテーマに合わせられます）。

| ひな形 | 部品 | snippet に渡すもの |
| --- | --- | --- |
| 商品詳細 | `title`・`image`・`price`・`buy`・`content`・`tags`・`attributes`・`breadcrumb`・`size-chart`・`reviews` | `product`・`current_variant`（`templates/product` と同じ） |
| 商品一覧 | `title`・`image`・`content`・`products`・`filters`・`sort`・`subcategories`・`breadcrumb` | `collection`・`products`・`current_tags`・`paginate`（`templates/collection` と同じ） |
| ブログの一覧（0114） | `title`・`content`・`articles`・`filters`・`breadcrumb` | `blog`・`articles`（その 1 ページの記事）・`current_tags`・`paginate`（`templates/blog` と同じ） |

- どの部品にも `part`（`name` = 部品の名前、`default` = Banto の既定の部品の HTML）を渡します。`{{ part.default }}` を出せば、既定の部品をテーマの枠で包めます（例: `part-buy` で色の見本を足し、買うフォームは Banto のまま）。
- 買うフォームを自分で描くときは `{% form 'product' %}`（`templates/product` と同じ）です。値段・在庫・会員価格・買えるかは今までどおりカートと最終確認で Banto が引き直すので、テーマの部品からは変えられません。
- 描くのは本文で使っている部品だけです。snippet に誤りがある・上限を超えたときは、その部品だけ既定の見た目に戻します（ページは止まりません）。
- 置き方はテーマの版ごとです。テーマを替えて snippet が無くなっても、本文はそのまま既定の見た目で出ます。

## 使える名前

**お店の URL・管理画面の言葉・テンプレートの名前**: お客様の URL と管理画面の言葉は Banto のもの、テンプレートと渡すオブジェクトの名前は、テーマを書く人の共通の言葉として Shopify の名前を使います（docs/knowledge/02-decisions.md 2026-11-05）。

| お店の URL | 管理画面の言葉 | テンプレート | 渡すオブジェクト |
| --- | --- | --- | --- |
| `/` | お店のトップ | `index` | `collection`（すべての商品） |
| `/products` | すべての商品 | `collection` | `collection`（`handle` は `all`。並べ替えは `collection.sort_by`（今の並べ方、Shopify の名前）・`sort_options`（`name`・`value`）。`?sort_by=` か `?sort=` で並びます）・`products` |
| `/categories/<カテゴリー>` | カテゴリー | `collection` | `collection`（`handle` はカテゴリーの URL の名前）・`products` |
| `/products?q=…` | 検索 | `search`（任意）か `collection` | `search`・`collection`・`products` |
| `/products/<商品>` | 商品 | `product` | `product`・`current_variant` |

**ページの種類ごと**

| ページ | テンプレート | 渡すもの |
| --- | --- | --- |
| トップ（`/`。トップのひな形があればそのページ） | `index`（無ければ `collection`） | `collection`（すべての商品の 1 ページ目）・`products` |
| すべての商品（`/products`）・カテゴリーの一覧（`/categories/<カテゴリー>`）。`?tag=` で絞ったものも | `collection` | `collection`・`products`・`current_tags`（選んだタグすべて。`?tag=` をくり返すとすべてを持つ商品、0150）。`collection.filters` は 0153 から選択肢ごとの `list`（`label`（鍵の表示名）・`param_name`（`filter.v.option.<鍵>`）・`values`（`label`・`value`・`count`・`active`・`url_to_add`・`url_to_remove`）・`active_values`・`url_to_remove`。在庫のある値だけ）と、0150 から価格の絞り込み 1 つ（Shopify の `price_range` と同じ形: `param_name`（`filter.v.price`）・`min_value` / `max_value`（`param_name` が `filter.v.price.gte` / `lte`・`value` はほかの金額と同じく最小の単位の 100 倍か null、`| money_without_currency` で円に。URL の値は円）・`range_max`（公開の一覧のいちばん高い一覧の価格、同じ単位）・`url_to_remove`）。0162 からブランドの `list`（`param_name` は `filter.p.vendor`、`label` は「ブランド」、1 つだけ選べるので `url_to_add` は今のブランドを置き換える URL。`filter.p.vendor` を 2 つ以上送ると最初の値だけを使うので、絞り込みのフォームをまとめて送るテーマ（チェックボックス）では、ブランドの欄はリンク（`url_to_add` / `url_to_remove`）かラジオボタンで描いてください）と `collection.all_vendors`（公開の商品の多いブランドから 100 まで）。0187 から商品の独自項目ごとの `list`（`param_name` は `filter.p.m.custom.<鍵>`、`label` は項目の表示名。項目の定義で「絞り込み」に印を付けた公開の選択肢の項目だけ、値と件数は選択肢と同じ形で、くり返すと同じ項目はどれか・項目どうしはすべて）。0184 からセール中の `boolean`（`param_name` は `filter.v.sale`、`label` は「セール中」、`values` は値 `1` の 1 つだけで `count` はセール中の公開の商品の数。セール中の商品が無いショップでも出すので、`count` が 0 なら描かないなどはテーマで）。カテゴリーの `collection.description`（改行を `<br>` にした HTML）と `collection.image`（`featured_image` も同じ。無ければ空）は 0113 のカテゴリーの説明と画像（docs/storefront.md） |
| 商品 | `product` | `product`・`current_variant` |
| 見つからない | `404` | — |
| カート（`/cart`） | `cart` | `cart`（下の「カート」）・`cart_error`（在庫が足りない・クーポンが使えないなどの知らせ） |
| レジ: 配送先 | `checkout` | `checkout`（`values`（入れた値）・`error`・`prefectures`（`name`・`shipping_price`）・`delivery`（お届け日時を選べるショップ）・`marketing_consent`（案内メールの欄を出すか）・`save_address`（会員の住所の保存、0159: `"auto"` = 注文の住所を保存するお知らせ、`"ask"` = 「次回も使う」の欄 `save_address` を出す、`null` = 出さない。既定の住所が無い会員の注文はテーマが何も出さなくても保存されるので、`"auto"` のお知らせを描いてください）・`subtotal_price`・`shipping_summary`）。フォームは `{% form 'checkout_address' %}`（下の「レジ」） |
| レジ: 最終確認 | `checkout_confirm` | `checkout.confirmation`（要約に使う値）。中身は **`{% banto_confirmation %}` が必須**（下の「レジ」） |
| 検索（`/products?q=`・`/categories/<カテゴリー>?q=`） | `search`（任意。無ければ `collection` に同じ `search` を渡す） | `search`（`terms`・`results`（商品）・`results_count`・`performed`）。語は空白で区切ってすべてを含む商品（5 語まで）。3 文字以上の語が 1 つも無ければ（カテゴリー・タグで絞っていないとき）探さず `performed` が false、`too_short`（Banto の名前）が true になります（「3 文字以上の言葉を含めて」の案内に使えます） |
| 法務（`/legal`・`/privacy`・`/returns`） | `page` | `page`（`title`・`handle`（`legal` / `privacy` / `returns`）・`url`・`content`）。`content` は Banto が文面から作ります（改行を `<br>` にしてエスケープ）。連携サイトのページに向けていればそちらへ転送します（テーマでは描きません） |
| ショップのページ（`/pages/<名前>`、同梱モジュール「ページ」、docs/pages.md） | `page`（ページで選んだ名前があれば `page.<名前>`。テーマに無ければ `page`） | `page`（`id`・`title`・`handle`・`url`・`content`・`template_suffix`・`published_at`（予約していればその日時）・`updated_at`・`image`（アイキャッチ画像。`src`・`url`・`alt`、無ければ空）、アイキャッチがあれば `page_image`（OG の画像に使う）。`content` は Banto が本文の決まった書式から作った HTML（決まった形のタグだけ）。`template` は `page.faq` のように出て、`template.name` は `page`・`template.suffix` は `faq`。メニューに出すページは `linklists['main-menu']`（ヘッダー）の後ろと `linklists.footer` の前に入ります。本文の「商品を並べる」（`::: products`）は、テーマに `snippets/page-products.liquid` があれば `products`（一覧の形の商品）と `block`（`layout`（`grid` / `scroll`）・`limit`・`sort`・`category`・`tag`・`index`）を渡して描いた HTML が `content` のその場所に入ります（無ければ Banto の既定のカード `ul.banto-products__list`）。「ボタン」は `p.banto-button > a.banto-button__link` です。レイアウトのブロック（グループ・カラム・カバー・画像と文・ギャラリー・アコーディオン・スペーサー）は class だけの HTML と並べ方の最小の CSS で `content` に入り、色と大きさは CSS の変数（`--banto-bg-subtle`・`--banto-bg-accent`・`--banto-pad-m`・`--banto-cover-m` など、docs/pages.md「テーマで決まる値」）をテーマが決めます |
| ブログの記事の一覧（`/blogs/<名前>`、同梱モジュール「ブログ」、docs/blog.md） | `blog`（ブログで選んだ名前があれば `blog.<名前>`） | `blog`（`id`・`handle`・`title`・`url`・`description`・`articles`（その 1 ページの記事、新しい順）・`articles_count`・`all_tags`（そのページの記事のタグ）・`template_suffix`・`comments_enabled`（いつも false））・`current_tags`（`?tag=` で絞ったとき）・`paginate`（`{% paginate %}` の外でも読めます。1 ページは 12 本で Banto が決めます） |
| ブログの記事（`/blogs/<ブログ>/<記事>`） | `article`（記事で選んだ名前があれば `article.<名前>`） | `article`（`id`・`handle`・`title`・`url`・`content`（本文の HTML。ページと同じく決まった形のタグだけ。「商品を並べる」も入ります）・`excerpt`（抜粋か本文の頭の文字）・`image`・`tags`・`author`・`fields`（記事の項目の値。0117、docs/blog.md「記事の項目」）・`field_list`（`key`・`label`・`type`・`value`）・`published_at`・`updated_at`）・`blog`。アイキャッチがあれば `page_image`。一覧の `blog.articles` の記事は `content` が空です（`excerpt` を使います） |
| 購入の完了（`/checkout/done`） | `checkout_done` | `checkout`（`status`（`confirmed`・`pending`・`released`・`not_found`・`unknown`）・`order_number`（確定していれば）・`message`（既定のテーマと同じ文言）・`free`・`inquiry_url`・`continue_url`・`payment`（KOMOJU のお支払いに戻る、0180。戻れる予約・押した結果があるときだけ。`url`・`token`・`field`・`resumable`・`notice`。`resumable` なら `url` に、名前 `field`（完了画面は `s`、お支払いのお願いのリンクの先 `/checkout/resume` は `t`、0181）で `token` と、`action` = `pay` / `cancel` を POST するボタンを置く。`field` を書かずに `s` で送ると、お支払いのお願いのリンクの先では押せません。`notice` は押した結果の文））。確定を待つあいだは数秒ごとに読み込み直します |
| 会員ページ（`/account`） | `customers/account`（`templates/customers/account.liquid`） | `customer`（`email`・`name`・`default_address`・`accepts_marketing`・`notice_channel`（お知らせの受け取り方、0176。`all` / `line` / `mail`（0194）、選べない会員は空）・`notice_channel_url`（`channel` を POST すると変える。`{% banto_account %}` にも同じ欄があります）・`notice_mail_available`（`mail` を選べるか、0194）・`line_friend`（公式アカウントの友だちか、0194。`true` / `false`、分からない・LINE と結びついていなければ空）・`accepts_line_marketing`（LINE の宣伝を受け取るか、0194。LINE と結びついていなければ空）・`line_marketing_consent_url`（`line_marketing_consent=1` を POST すると受け取る、付けずに POST すると受け取らない）・`orders`（`name`（`#1001`）・`order_number`・`created_at`・`status`・`status_label`・`total_price`・`url`（注文照会））・`orders_count`・`pending_payments`（KOMOJU のお支払いが済んでいないお申し込み、0180。`reservation_id`・`created_at`・`expires_at`（お支払いの期限）・`total`・`items`（`name`・`qty`））・`payment_url`（`r` = `reservation_id` と `action` = `pay` / `cancel` を POST する）・`payment_notice`（押した結果の文。`{% banto_account %}` にも同じ表があります）・`favorites`（お気に入り、0123。一覧と同じ `product` の形）・`favorites_remove_url`（`product_id` を POST すると外す）・`news`（会員へのお知らせ、0155。同梱モジュールが ON のとき。`id`・`title`・`body`・`url`・`date`・`date_on`・`read`、新しい順・50 件）・`news_unread_count`・`news_read_url`（POST するとすべて既読）・`email_change`（メールアドレスの変更、0166。当たる前は空。`step`（`email` なら `email_change_url` に `email` を POST、`code` なら `email_verify_url` に `code` を POST）。`{% banto_account %}` にも同じフォームがあります）・`tryon_requests`（同梱モジュール「お店で試着」が ON のとき。`number`・`status`・`status_label`・`store_name`・`created_at`（ISO）・`created_on`（申込日。運営者の時間帯の `2026-11-06`）・`visit_label`・`hold_label`・`items`（`name`・`sku`・`qty`）・`cancellable`・`cancel_url`（POST すると取り消す。取り消せないときは空）・`extendable`・`extend_left`・`extend_url`（取り置きの延長、0151。POST すると延ばし、`?flash=tryon_extended` で会員ページに戻る。延ばせないときは空）・`hold_until`（今の期限 `2026-11-20`。延長のフォームに `hold_until` の隠しの値で添えると、二度押しで 2 回延ばしません））。注文の行にも `created_on` があります）。`{% banto_account %}` の注文と試着の表は、各行の `tr` に `data-number`・`data-date`（申込日・注文日、`2026-11-06`）・`data-status` を付け、日付の列は `<time datetime>` で出します。住所の保存・ログインの方法・クーポン・お気に入り・ログアウト・退会などは **`{% banto_account %}`** が Banto の部品として描きます。住所が載るので、レジと同じ CSP を付けます |
| 会員のログイン（`/account/login`・`/account/code`・`/account/verify`） | `customers/login`（`templates/customers/login.liquid`、メンテナの決定 2026-11-06） | `login`（`step`（`email`: アドレスを入れる・`code`: 届いた 6 桁を入れる・`verify`: メールのリンクを開いた先の確かめ）・`email`（code では送った先、verify では一部を隠したもの）・`error`・`info`・`password`（パスワードでもログインできるショップ）・`providers`（`id`・`name`・`url`。LINE・Google）・`passkey_url`（パスキーのショップ。Banto の画面へのリンク）・`login_url`）。フォームは `{% form 'customer_login' %}`（`email`）・`{% form 'customer_code' %}`（`code`）・`{% form 'customer_verify' %}`（中身はボタンだけ。リンクの券は Banto が隠しの値で入れます）・`{% form 'customer_password_login' %}`（`email`・`password`）。連絡先が載るので、レジと同じ CSP を付けます。パスキー・ログイン中の端末・パスワードを決める画面は既定のテーマです |
| お店で試着（`/tryon`・`/tryon/confirm`・`/tryon/done`、同梱モジュール「お店で試着」） | `tryon`（メンテナの決定 2026-11-06） | `tryon`（`step`（`store`: 店舗を選ぶ・`details`: 連絡先と来店日・`confirm`: 確かめ・`done`: 受け付けた）・`items`（カートの行と同じ形）・`stores`（`id`・`name`・`address`・`phone`・`note`・`today`・`week`・`specials`・`fields`（実店舗の公開の独自項目、`key`・`label`・`type`・`value`、0126）・`select_url`）・`store`（選んだ店舗）・`dates`（来店日を選ぶ形のとき `value`・`label`）・`mode`・`hold_days`・`max_items`・`notice`・`values`（`customer_name`・`customer_email`・`customer_phone`・`visit_date`・`note`）・`visit_label`・`error`・`number`（受付番号）・`change_store_url`・`edit_url`・`cart_url`・`continue_url`）。フォームは `{% form 'tryon_details' %}`（`customer_name`・`customer_email`・`customer_phone`・`visit_date`・`note`。店舗は Banto が隠しの値で入れます）と `{% form 'tryon_submit' %}`（中身はボタンだけ。確かめた値はすべて Banto が隠しの値で入れます）。連絡先が載るので CSP を付けます |
| 注文照会（`/orders/lookup`） | `order_lookup`（メンテナの決定 2026-11-17） | `lookup`（`member`（ログイン中の会員が注文メールのリンクから自分の注文を開いたとき true。番号とアドレスの欄は出さない）・`error`・`values`（`number`・`email`）・`order`（開いた注文。`number`・`name`（`#1001`）・`status`・`status_label`・`created_at`・`shipped_at`・`tracking`（`carrier`・`carrier_label`・`number`・`url`、無ければ空）・`line_items`（`title`・`variant_title`・`quantity`・`price`・`line_price`）・`discounts`（`code`・`title`・`amount`）・`shipping_price`・`total_price`。金額はほかと同じく `\| money` で。住所・メールアドレスは入れません）・`receipt`（番号とアドレスで開いた注文の領収書のフォームを出せる）・`inquiry`（この注文について問い合わせるフォームを出せる）・`receipt_url`・`inquiry_url`（会員の自分の注文のリンク））。フォームは `{% form 'order_lookup' %}`（`number`・`email`）・`{% form 'order_receipt' %}`（宛名の `name` だけを置く。番号とアドレスは Banto が隠しの値で入れます）・`{% form 'order_inquiry' %}`（中身はボタンだけ。注文の券は Banto が隠しの値で入れます）。領収書は印刷用の画面に移るので、既定の画面と同じく別のタブで開くなら `{% form 'order_receipt', target: '_blank' %}`。日付（`created_at`・`shipped_at`）は ISO の文字列なので `\| date` で。注文の中身が載るので、レジと同じ CSP を付けて覚えさせません。テンプレートが無ければ既定の画面 |
| お問い合わせ（`/inquiries`・`/inquiries/new`・`/inquiries/thread` など、同梱モジュール「お問い合わせ」） | `inquiry`（メンテナの決定 2026-11-17） | `inquiry`（`step`（`form`: 書く・`confirm`: 確かめる・`sent`: 受け付けた・`open`: メールのリンクを開いた先・`thread`: やり取り・`resend`: リンクの送り直し・`list`: 会員の一覧）・`error`・`info`・`categories`（`value`・`label`）・`values`（`category`・`body`・`body_html`・`name`・`email`・`order_number`）・`ask_email`（メールアドレスの欄を出す）・`order`（結ぶ注文の要約。`number`・`name`・`status`・`status_label`・`created_at`・`total_price`・`items`（`title`・`quantity`）。住所・連絡先は入れない）・`orders`（会員の注文から選ぶとき `number`・`label`）・`order_unmatched`・`sent`（`number`（受け付けだけ返したときは空）・`verified`・`mail_sent`）・`thread`（`number`・`status`・`status_label`・`category_label`・`created_at`・`order_number`・`claimed_order_number`・`messages`（`author`（`customer` / `shop`）・`body`・`body_html`・`created_at`・`attachments`（`url`・`filename`・`content_type`・`size`））・`can_reply`・`can_attach`・`attach_accept`）・`list`（`number`・`status_label`・`category_label`・`created_at`・`last_message_at`・`order_number`・`url`）・`new_url`・`list_url`・`resend_url`）。本文は `body` がテキスト、`body_html` は Banto がエスケープして改行を `<br>` にした HTML（そのまま出してよい）。フォームは `{% form 'inquiry_details' %}`（`category`・`body`・`name`・`email`・`order_number`）→ `{% form 'inquiry_submit' %}`（中身はボタンだけ。確かめた値は Banto が隠しの値で入れます）、直すのは `{% form 'inquiry_edit' %}`、リンクを開くのは `{% form 'inquiry_open' %}`（券を隠しの値で）、返事は `{% form 'inquiry_reply' %}`（`body` と、`can_attach` なら `<input type="file" name="files" multiple accept="{{ inquiry.thread.attach_accept }}">`。いつも `multipart/form-data`）、送り直しは `{% form 'inquiry_resend' %}`（`number`・`email`）。連絡先とやり取りが載るので、レジと同じ CSP を付けて覚えさせません。テンプレートが無ければ既定の画面 |

**どのページでも**: `shop`・`settings`・`routes`・`request`（`page_type` は `page.faq` でも `page`）・`cart`（`item_count`・`items`・`total_price` など。どのページでも読めるので、ヘッダーのカートの一覧に使えます）・`customer`（ログイン中の会員の `email`。同梱モジュール「会員の条件」が ON なら `logged_in`・`attributes`（条件で使っている独自項目の値だけ）・`audiences`（合う条件の名前）も。docs/audiences.md）・`linklists['main-menu']`（カテゴリーの木から作ります）・`linklists.footer`（法務と送料のページ）・`collections['<カテゴリーのスラッグ>']`（名前・URL・説明・画像。商品は入りません）・`page_title`・`page_description`・`canonical_url`・`template`。これらは `{% render %}` で描く snippet の中でも見えます（Shopify と同じ。ページの変数（`product` など）と親で `assign` した値は見えないので、引数で渡します）。

**商品**（`product`）: `id`・`handle`（スラッグ）・`title`・`url`・`description`（改行を `<br>` にした HTML）・`price` / `price_min` / `price_max` / `price_varies`・`compare_at_price`・`available`・`vendor`（ブランド）・`tags`・`featured_image`・`images`・`variants`（SKU。`id`・`title`・`sku`・`price`・`available`・`options`・`option1`〜`3`）・`options`・`options_with_values`（並びは商品の SKU を分ける軸の順。各 `values` の値は `{{ value }}` で名前になり、`==`・`contains` も名前で比べる。値は `name`・`swatch`（0115 の見本。`swatch.color` は `#rrggbb`、`swatch.image` は `src`・`width`・`height`、無ければ空）・`selected`・`available`・`variant`（その値を選んだときの SKU）も持つ。Shopify の product_option_value と同じ名前）・`selected_or_first_available_variant`・`created_at`・`updated_at`・`released_at`（発売日 = 販売開始日、0146。無ければ空）・`published_at`（Shopify と同じ名前。発売日、無ければ作った日。「NEW」の札はこれで。一覧の商品にもある）・`coming_soon`（発売日の前。見えるが買えない。商品のページでは `available` と各 `variant.available` も false。一覧の商品にも `coming_soon` はあるが、一覧の `available` は値段の有無のまま。0148、docs/storefront.md「発売日と公開日」）・`store_only`（店頭のみ、0149。ネットでは買えない。`available` はカートに入れられるか = お店で試着が ON なら在庫があれば true。商品のページで。docs/storefront.md「店頭のみの商品」）・`reviews`（外部プラグインのレビューの要約。`rating`・`rating_count`・`items`（`rating`・`title`・`body`・`author`・`created_at`・`verified_purchase`・`incentivized`）・`more_url`・`more_html`（「もっと見る」のボタンとスクリプト。`[data-banto-reviews]` の中の `ol.review-list` に足す。0087）。無ければ `nil`。構造化データは Banto が入れる。docs/app-data.md）・`apps`（`custom.v1` を `product.apps['<プラグイン>']['<名前>']` で。0085）・`app_data`（公開の拡張データすべて）・`fields`（商品の独自項目のうち公開のもので、値のあるもの。`{{ product.fields.material }}`。商品のページでだけ。メンテナの決定 2026-11-05）・`field_list`（同じものを定義の順に。`key`・`label`・`type`・`value`）・`size_chart`（採寸表。同梱モジュール size_charts が ON で表があるときだけ。`columns`・`rows`（`cells` は列と同じ並び、`selected` は選んだ SKU の行）・`note`・`image`。docs/size-charts.md）・`care`（洗濯表示。同梱モジュール care_labels が ON で決めてあるときだけ。`symbols`（`code`・`group`・`label`・`image`）・`notes`。商品のページでだけ。docs/care-labels.md）。在庫は「あるか」だけで、数は渡しません。一覧（`collection.products`）の `available` は「値段のついた SKU があるか」で、在庫の有無は商品のページでだけ分かります（一覧で在庫を引かないため）。

**金額**: Shopify と同じく、最小の単位の 100 倍の整数です（¥1,200 は `120000`）。`{{ product.price | money }}` で `¥1,200` になります。

**フィルター**（標準の Liquid のフィルターに加えて）: `money`・`money_with_currency`・`money_without_currency`・`money_without_trailing_zeros`・`image_url`（`width:`。Banto が持っている段（サムネイル 400px・中間・本画像、docs/images.md）のうち、求めた幅以上でいちばん小さいもの）・`img_url`・`image_tag`（求めた幅までの段を `srcset` に入れる）・`asset_url`・`asset_img_url`・`stylesheet_tag`・`script_tag`・`preload_tag`・`t`・`json`・`handleize`・`pluralize`・`link_to`・`within`・`default_pagination`・`placeholder_svg_tag`・`time_tag`。整数どうしの `divided_by` は切り捨てです。

`date` の書式は strftime の主なもの（`%Y` `%m` `%d` `%H` `%M` `%S` `%z` `%:z` `%Z` `%A` `%a` `%B` `%b` `%j` `%p` `%I` `%e` `%s` `%L` `%U` `%W` `%%` と、`%-d` `%_m` `%05Y` `%^A` のような幅・詰め方・大文字の指定）で、出力は liquidjs の `date` と同じです。時間帯はデプロイの `BANTO_TIMEZONE`（既定は日本時間）で、2 つ目の引数で変えられます（`{{ order.created_at | date: '%Y-%m-%d %H:%M', 'America/New_York' }}`。IANA の名前か分の数）。入力は日付の文字列・UNIX 秒・`'now'` です。描画のたびに `Intl.DateTimeFormat` を作り直さず使い回すので、ループの中で使っても重くなりません。1 ページの描画には手数（200,000）・範囲 `(a..b)` の大きさ（100,000）・出力の大きさの上限があり、超えたテーマは既定のテーマに戻ります（Node ではさらに 1 ページ 2 秒の時計の上限）。

**タグ**（標準の Liquid のタグに加えて）: `section`・`sections`・`schema`・`form`（`'product'`: カートに入れる（`id` = バリエーション、`quantity`）、`'cart'`: カートの数を変える・購入手続きへ、`'contact'`: お問い合わせ（同梱モジュール「お問い合わせ」が ON のショップ。`contact[email]`・`contact[name]`・`contact[body]` を Banto のお問い合わせの画面に写して続けます）、`'customer_login'` / `'create_customer'`: 会員のログイン（Banto はメールのコードでログインするので、`customer[email]` だけを使います）、`'customer_code'`・`'customer_verify'`・`'customer_password_login'`: ログインの続き、`'tryon_details'`・`'tryon_submit'`: お店で試着（上の表）、`'order_lookup'`・`'order_receipt'`・`'order_inquiry'`: 注文照会（上の表）。`'inquiry_details'`・`'inquiry_submit'`・`'inquiry_edit'`・`'inquiry_open'`・`'inquiry_reply'`・`'inquiry_resend'`: お問い合わせ（上の表）。Banto が決める値（試着の確かめた値・ログインのリンクの券・注文照会の番号とアドレスと注文の券）は、フォームの中に隠しの値として Banto が入れます。テーマの変数からは変えられません）・`content_for`（`'blocks'` と `'block'`。テーマのブロックは 8 段まで入れ子にできます）・`paginate`（1 ページの数は Banto が決めます（48）。Banto は位置で次のページへ進むので、`paginate.parts` は今のページと前後だけ、2 ページ目より先の `current_page` は 2 です。`paginate.pages`・`items` は全体の数から出します。`paginate.next.url` / `previous.url`）・`style`・`stylesheet`・`javascript`・`layout`。

知らないフィルター・タグは、テーマを取り込むときに断ります。

### レジ（配送先・最終確認）

Shopify では Plus のプランに限られる「チェックアウトの途中の画面」を、Banto ではテーマで作れます（メンテナの決定 2026-10-28）。カード番号を入れる画面はいつも Stripe・KOMOJU のページで、金額・在庫・送料は確定の直前に Banto が引き直す（確認画面と 1 円でも違えば確定しない）ので、画面をどう作っても値段は変わりません。

- **配送先**（`templates/checkout`）: `{% form 'checkout_address' %}` の中に、Banto の欄の名前（`customer_name`・`customer_email`・`phone`・`postal_code`・`state`・`city`・`line1`・`line2`、お届け日時の `delivery_date`・`delivery_slot`、案内メールの `marketing_consent`、会員の「この住所を次回も使う」の `save_address`（`checkout.save_address` が `"ask"` のときだけ、値は `1`））で置きます。送り先は選んだ決済手段の確認の画面です。誤りがあれば同じテンプレートを `checkout.error` つきで描き直します。送料無料の目安: `checkout.free_shipping_over` はショップ全体の送料無料の金額（会員の条件の金額は含まない）、見る人の金額は `checkout.banto_free_shipping`（0171、`cart.banto_free_shipping` と同じ形: `over`・`remaining`・`applied`・`member`・`coupon`）、`checkout.free_shipping_applied` は見る人の金額で判定します（どれも表示だけで、送料は最終確認の画面が正）。
- **最終確認**（`templates/checkout_confirm`）: 特定商取引法の最終確認画面です。表示しなければならない項目（品目・数・金額・送料・値引き・支払いの方法と時期・引渡しの時期・申込みの撤回の条件・お届け先・法務のページへのリンク）と「注文を確定する」ボタンは、**`{% banto_confirmation %}` が Banto の部品として描きます**（同梱テーマと同じもの）。テーマはその外側（見出し・注文の要約・案内）を作ります。`{% banto_confirmation %}` は `templates/checkout_confirm.liquid` 自身（`.json` なら並べたセクションの `sections/*.liquid`）に書きます（snippet や別のテンプレートに書いただけのテーマは取り込めません）。タグが書くのはリクエストごとに変わる印だけで、Banto は描き終えた HTML のその印を表示に差し替えます。テーマは表示の中身（確定の quote など）を `capture` で読めず、印を真似することもできません。描いた結果に印が無ければ（条件の中に置いて描かなかった・`capture` に閉じ込めたなど）、その画面は既定のテーマで描きます。
- レジの画面には **CSP** を付けます（`script-src 'self'; connect-src 'self'`）。動くスクリプトは、ショップのドメインから配るテーマの資産だけで、問い合わせ（fetch など）の宛先もショップのドメインだけです。インラインのスクリプトと外のスクリプト（分析のタグ・チャットなど）は、レジの画面では動きません。住所と連絡先が載る画面だからです。
- これらは、テーマを作る人のうっかりを止める安全網です。テーマの JS は画面を書き換えられるので、悪意のあるテーマへの守りではありません。テーマを取り込み・公開できるのは「デザイン（テーマ）」の項目を持つ人と `theme:publish` のトークンだけにしてください。
- テーマにレジのテンプレートが無ければ、既定のテーマで描きます。決済の後の完了画面は、今は既定のテーマです。

### カート

`cart` は Shopify と同じ形です（`items`・`item_count`・`items_subtotal_price`・`total_discount`・`total_price`・`cart_level_discount_applications`・`empty`）。行（`item`）は `key` と `id` が SKU の id で、`title`・`product_title`・`variant_title`・`sku`・`quantity`・`price`・`final_line_price`・`url`・`url_to_remove`・`options_with_values`・`variant`・`product`・`available`（在庫が足りなければ false）・`store_only`（店頭のみの商品の行。金額の合計に入れない、0149）を持ちます。`cart.has_store_only_items` は店頭のみの行があるか。金額は 100 倍の整数で、値引きは商品の値引きだけです（送料と送料無料のクーポンは、配送先が決まってから最終確認の画面で）。行の画像（`item.image`・`featured_image`）は、その SKU に合う商品の画像の最初の 1 枚です（SKU ごとの画像の当てはめは商品のページと同じ）。

**クーポンと決済手段**（Banto の名前。Shopify には無いもの）:

- `routes.account_login_url`（と `account_register_url`）には、今のページへ戻る `?return_to=` が付きます。ログインの後は会員ページを経てそのページへ戻ります。ログインのリンクを自分で組むときも、`?return_to=<お店の中のパス>` を付けられます。会員ページの「LINE を結ぶ」などのフォームでは、隠しの値 `return_to` を付けます。結んだ後はそのページへ戻り、`banto_linked=<line|google>` が付きます。受けるのは同じショップの中のパスだけです（外のサイト・ログインの途中の画面・`banto_` の鍵・`#` は受けず、会員ページへ戻します。レジの画面はカートへ）。
- `routes.cart_coupon_url`: 同梱モジュール「クーポン」が ON のショップだけにあります（OFF なら空）。そこへ `code`（入れる）か `remove`（外すコード）を POST します（カートのページに戻ります）。入っているコードは `cart.discount_codes`（Shopify と同じ `code`・`applicable`）。使えないコードは `applicable` が false で、`banto_message` に理由（「このクーポンは見つかりません」など）が入ります。値引きの額は `cart.cart_level_discount_applications` です。
- `cart.banto_login_required`: 注文は会員だけのショップ（0165）でゲストのとき、ログイン（その場で会員登録）してカートへ戻る URL。それ以外は空。購入手続きのボタンの代わりにこのリンクを出せます（出さなくても、購入手続きに進むとログインの画面へ回ります）。
- `cart.banto_payment_methods`: カートのページ（と `?sections=` で描くカート）で、使える決済手段の一覧（`id` は `stripe`・`komoju`・`amazon_pay` のどれか、`name` は表示名）。`{% form 'cart' %}` の中に `provider` の欄（ラジオボタンなど）で置けば、選んだ決済手段で購入手続きに進みます。置かなければ、使える最初の決済手段です。KOMOJU の中の支払い方法（コンビニ・銀行振込など）は、KOMOJU のページで選びます。

```liquid
{% if routes.cart_coupon_url %}
  <form method="post" action="{{ routes.cart_coupon_url }}"><input name="code"><button>使う</button></form>
{% endif %}
{% form 'cart', cart %}
  {% if cart.banto_payment_methods.size > 1 %}
    {% for m in cart.banto_payment_methods %}<label><input type="radio" name="provider" value="{{ m.id }}" {% if forloop.first %}checked{% endif %}> {{ m.name }}</label>{% endfor %}
  {% endif %}
  <button name="checkout">購入手続きへ</button>
{% endform %}
```

カートを変える書き方も Shopify と同じです。どれも同じオリジンからだけ受け付けます（ほかのサイトからの書き込みは断ります）。

| 書き方 | 中身 |
| --- | --- |
| `{% form 'cart', cart %}`（`/cart` に POST） | `updates[]`（画面に出ている行の順。公開をやめた品の行は数えません）か `updates[<key>]` で数を変える。`name="checkout"` のボタンで購入手続き（配送先 → 最終確認 → 決済）へ。決済手段は使える最初のもの（`provider` の欄を置けば選べます。選択肢は `cart.banto_payment_methods`） |
| `item.url_to_remove`・`/cart/change`（`id` か `line` と `quantity`） | 1 行の数を変える・外す。`url_to_remove` は Shopify と同じく GET のリンクなので、ほかのサイトのリンクからも開けます（変わるのはカートにある行の数だけで、値段は確定の前に引き直します） |
| `/cart.js`（GET） | カートの JSON |
| `/cart/add.js`（POST、`id`・`quantity` か `items: [...]`） | カートに入れる。応答は入れた行（`items` で送れば `{ items }`）。公開していない SKU は 404、在庫を超えるなら 422（入れません） |
| `/cart/change.js`・`/cart/update.js`・`/cart/clear.js`（POST） | 数を変える・まとめて変える・空にする。応答はカートの JSON（合計にはクーポンの値引きが入ります）。`change.js` でカートに無い `id` は 400、`update.js` でカートに無い SKU に 1 以上を書けば足します（公開中の SKU だけ） |
| `/cart/add`・`/cart/change` に JSON を求めて送る（`Accept: application/json` か `application/javascript`、または本文が JSON） | `.js` と同じ応答（Dawn などは `routes.cart_add_url`・`routes.cart_change_url` に fetch で送るため） |

### セクションだけを描く（Section Rendering API）

Shopify と同じく、セクションだけを描いて返せます（Dawn などのカートの引き出し・絞り込みの JS が使います）。

- テーマで描くページに `?sections=a,b`（JSON で `{ "a": "<div …>", "b": null }`）か `?section_id=a`（HTML）を付けます。1 回に 5 個まで。
- id は、そのページのテンプレート（JSON）・セクションのまとまり（`sections/*.json`）の中の id か、セクションのファイルの名前（`{% section %}` と同じく、置いたものとして描きます）です。見つからない id は `null`（`section_id` なら 404）です。
- AJAX のカート（`/cart/add.js`・`/cart/change.js`・`/cart/update.js`、`/cart.js` は `?sections=`）に `sections`（`"a,b"` か `["a", "b"]`）を付けると、変えた後のカートで描いたセクションを応答の `sections` に入れます。`sections_url` は見ません（カートのページとして描きます）。
- セクションの包みは Shopify と同じ `<div id="shopify-section-<id>" class="shopify-section">` です。
- レジ（配送先・最終確認）の画面では使えません。

## お気に入りのボタン（同梱モジュール favorites）

`shop.favorites_enabled` が true のショップでは、`data-banto-favorite="{{ product.id }}"` を付けた要素を押すと、Banto のスクリプトがお気に入りに足す・外します（押してあれば `aria-pressed="true"` と class `is-active`）。見た目はテーマの CSS で決めます。詳しくは docs/favorites.md。
