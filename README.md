# playland

家族向けお出かけ発見アプリ（家族限定・非公開）。
現在は常設スポット（施設・公園など）だけを扱う。イベント（開催日のある企画）は次のフェーズで対応する
（DB の `event_occurrences` 等は残してあり、開催日の処理はコミット `4e4a18b` までの履歴にある）。
保存は家族で 1 つを共有する（プロフィールはない）。

構成: React + Vite（画面） / Hono on Cloudflare Workers（API） / D1（データ） / 非公開 R2（写真） / MapLibre GL JS + OpenFreeMap（地図。予備は地理院タイル）。
候補の取り込みは、リポジトリ内のスキルと固定の登録コマンドで手動実行する（本番へは親の承認後に `--target production --confirm` で登録し、候補も写真も確認待ちで入る）。

## ローカル開発

```bash
pnpm install
cp .dev.vars.example .dev.vars   # AUTH_MODE=dev-mock（localhost に限り認証を省略）、管理 PIN=1234
pnpm db:reset:local              # マイグレーション適用 + 架空データ投入
pnpm dev                         # http://localhost:5173
```

```bash
pnpm test        # Workers ランタイム上でのテスト（D1 を含む）
pnpm typecheck
pnpm build
```

### 並行開発（ワークツリー）

```bash
pnpm wt feat/<名前>              # 隣の playland.worktrees/ に作り、.dev.vars とローカルの D1・R2 をコピーする
cd ../playland.worktrees/feat-<名前> && pnpm dev   # 5173 が使用中なら 5174… で起動する
git worktree remove ../playland.worktrees/feat-<名前>   # 片付け（コピーしたデータも消える）
```

- ローカルのデータはワークツリーごとに独立する（ブランチで足したマイグレーションが他に混ざらない）。
  コピーはメインの作業ツリーの `pnpm dev` を止めてから行うと確実。
- `.local/`（取り込みの JSON・バックアップ）はコピーしない。取り込みはメインの作業ツリーで行う。

## ディレクトリ

| パス | 内容 |
| --- | --- |
| `src/domain/` | 画面と API で共有する型・検索・参加条件・距離・移動の判定、タグとカテゴリの定義（`tags.ts`）、入力検証 |
| `src/server/` | Worker（認証境界、API、D1 アクセス） |
| `src/web/` | 画面 |
| `public/` | そのまま配信するファイル（PWA のマニフェスト・Service Worker・オフライン案内・アイコン） |
| `migrations/` | D1 マイグレーション |
| `fixtures/` | 架空のテストデータのみ（実在の施設・人物を入れない） |
| `test/` | テスト |

## 候補の取り込み

LLM（コードエージェント）が候補を調べて登録用 JSON を作り、固定コードが検証・照合・登録する。手順の原本は
[skills/collect-outings/SKILL.md](skills/collect-outings/SKILL.md)。収集元は `config/sources.yaml`、タグは `src/domain/tags.ts`。

候補も写真も **確認待ち** で登録され、家族の画面には出ない。親は管理画面の「確認する」（`/admin/inbox`）で 1 件ずつ
内容・根拠・確かめてほしいこと・写真を見て、残す写真と一覧に使う 1 枚を選んで「公開する」か「見送る」を押す（見送った候補は非公開で残り、再び取り込まれない）。
コマンドの実行はエージェントが行い、親は確認画面の URL を開くだけにする。

**公開の条件**：雨の日・地図の位置・種類（定義済みのタグが 1 つ以上）の 3 つが決まっていること（`src/domain/publish.ts`。画面とサーバーで同じ判定を使う）。
そろっていない候補の公開と、公開中の候補でこれらを新しく空にする変更（位置のない場所への付け替え、使っている場所の座標の消去、
タグの付け直しで 0 件にすることを含む）は断る。前から空のある公開中の候補は、ほかの項目を今までどおり直せる。非公開にするのはいつでもできる。
管理画面の「お出かけ先」にある「＋ お出かけ先を追加」で足した候補も確認待ちで入る。
「お出かけ先」の一覧は、状態と足りないもの（雨の日・地図の位置・種類・写真）で絞り込め、条件は URL に残る。

```bash
pnpm ingest export-known --target local              # 照合用の既存データ（家族の情報は含めない）
pnpm ingest validate .local/ingest/<batch>.json      # 形式・根拠・整合（DB を見ない）
pnpm ingest run      .local/ingest/<batch>.json --target local [--photos .local/ingest/<photos>.json]
                                                     # 確認待ちで登録→座標→距離→写真を確認待ちで保存（通常はこれだけ）
pnpm ingest preview  .local/ingest/<batch>.json --target local
pnpm ingest apply    .local/ingest/<batch>.json --target local [--accept 1,3|all]   # 確認待ちで登録だけ
pnpm ingest geocode --target local [--apply]         # 住所から座標（国土地理院 住所検索・おおよその位置）
pnpm ingest distances --target local                 # すべての場所の自宅からの距離を計算し直す（既存データの補完）
pnpm ingest photos-fetch .local/ingest/<photos>.json --target local   # 写真を取得して確認待ちで保存
pnpm ingest enrich-export --target local [--all]                  # 空欄の残る候補（既定は管理画面で追加した候補）
pnpm ingest enrich-preview .local/ingest/<enrich>.json --target local
pnpm ingest enrich-apply   .local/ingest/<enrich>.json --target local --accept 0,2|all
pnpm ingest retag-export   --target local                         # 既存の候補の今のタグ・カテゴリ・出典キー
pnpm ingest retag-validate .local/ingest/retag-<batch>.json        # 付け直し用 JSON の検証（DB を見ない）
pnpm ingest retag-preview  .local/ingest/retag-<batch>.json --target local   # 今のタグ → 変更後・カテゴリの変化
pnpm ingest retag-apply    .local/ingest/retag-<batch>.json --target local [--accept 0,2|all]
```

- 補足（enrich）は、既存の候補の空欄（unknown・null・未判定のタグ・場所の住所）だけを埋める。値の入った項目は変えず、
  書き出したときの版と一致する候補だけを更新する。親の確認日時は変えず、根拠は出典（`source_entries`）に残す。
  写真のない候補も書き出し、写真リストでは出典キーの代わりに `item_id` で候補を指定できる（取得と確認待ちでの保存は photos-fetch）。
- タグの付け直し（retag）は、タグ再編（タグの廃止・追加）のあとに既存の候補のタグだけを増減（`add` / `remove`）で書き換える。
  候補は出典キー（`source_id` + `source_key`、出典のない候補は `item_id`）で指し、タイトルと書き出したときの版が一致するときだけ書く。
  書き換えるのは `item_tags` と候補の版・更新日時だけで、他の項目・判定状況（`*_tags_status`）・親の確認日時は変えない。
  適用済みのエントリは「変更なし」になり、再実行しても変わらない。変更履歴は操作者 `ingest:retag:<batch_id>`。
  結果（前後のタグ）は `.local/ingest/retag-<batch>.result.json`、戻し用の入力（add と remove を入れ替えたもの）は
  `.local/ingest/retag-<batch>.undo.json` に書き出す（既にあれば `.2` などを付けて上書きしない。外した未定義のタグは戻し用に入らない）。
  形式は `fixtures/ingest/sample-retag.json` と `src/ingest/retag.ts`。

- 写真は家族内の私的な利用として、掲載ページ・画像 URL・クレジットを記録して非公開 R2 に「確認待ち」で保存する。
  親が確認画面で残すと選んだものだけを表示し、選ばなかったものは消す（画面に出ていない写真が届いていたら、消さずに読み込み直してもらう）。同じ画面で、いまの写真を外す（非公開にする）ことと、
  一覧に使う 1 枚の指定もできる（候補の編集画面でも変えられる）。
- 写真の入手元は Wikimedia Commons を優先し、なければ公式サイト（規約で複製を禁じるもの・条件を確認できないものは使わない）。
  Google マップの写真は使わない。
- 画像の取得は https のみ・内部アドレス拒否（名前解決後に確認）・リダイレクト先も再検査・5MB まで・実際の内容で形式を判定。
  長い辺が 640px 未満の画像と、縦横を読み取れない画像は登録しない（管理画面からの手動の追加には適用しない）。
  混雑の応答（429・503）は、`Retry-After` が 60 秒以内なら待って最大 3 回まで再試行する。wikimedia.org からは 1 枚ごとに 5 秒空ける。
- 座標は、住所があり座標がなく親が指定していない場所だけを埋める。親が地図で直した位置は上書きしない。

- 取り込みは新しい候補を INSERT するだけで、既存の候補・場所・親の修正・お気に入り・家族設定を変更しない（テストで確認）。
- 同じ出典キー（`source_id` + `source_key`）は登録済みとしてスキップ。タイトルや場所名だけの一致は要確認にする。
- 候補ごとに 1 トランザクション。途中で失敗しても、同じコマンドの再実行で残りを完了できる。
- `--target` は `local` か `production`。本番への書き込み（run・apply・geocode --apply・distances・photos-fetch・enrich-apply・retag-apply）には `--confirm` が必要（親の承認後に付ける。手順は [docs/production.md](docs/production.md) の「8. 今後の取り込み」）。
  本番の `retag-apply` は、親が承認した番号の `--accept` も必須。
- 終了コード（全コマンド共通）: 0 は成功、1 は失敗（検証 NG・登録の失敗など）、2 は使い方の誤り（引数・`--target` の指定・本番での `--confirm` の不足など）。
  `run` と `retag-apply` は 3 もある。`run` は一部の候補の登録に失敗したか、写真の取得に失敗があったこと、`retag-apply` は
  一部のエントリを適用できなかった（書き出し後の変更・タイトル不一致・公開中のタグが 0 件になる・候補なし・DB エラー）ことを表す（再実行で残りを完了できる）。
  `retag-apply` は、適用できたものがなく失敗だけがあるとき 1、検証 NG も 1、本番で `--confirm` / `--accept` がないときは 2。
- Claude Code から使うには `.claude/skills/collect-outings/SKILL.md` に原本へのリンクを置く（下記）。

```bash
mkdir -p .claude/skills/collect-outings && ln -s ../../../skills/collect-outings/SKILL.md .claude/skills/collect-outings/SKILL.md
```

## 認証

- すべてのリクエスト（画面・API・写真）を Worker で認証してから返す（`assets.run_worker_first`）。
- 本番は `AUTH_MODE=access`。Cloudflare Access の JWT を `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` で検証し、設定が欠けていれば拒否する。
- 公開 URL は `workers.dev`。Worker 単位の Access で保護し（workers.dev・プレビュー URL を含む）、プレビュー URL は無効にしている。
- Worker でも、Access が渡す検証済みの情報（`ctx.access` の aud 一致）か、`Cf-Access-Jwt-Assertion` の JWT を検証する。
- 親の編集はアプリ内 PIN で開始する 30 分のセッション（HttpOnly・Secure・SameSite=Strict の署名付き Cookie、Access の利用者に紐付け）。
  PIN の失敗は利用者ごと 5 回・全体 20 回／15 分で一時的に拒否する。`PARENT_PIN` / `ADMIN_SESSION_SECRET` が未設定なら管理機能は使えない。

## ホーム画面に追加（PWA）

- スマホのブラウザで開き「ホーム画面に追加」すると、アドレスバーのない単独の画面で開ける（`public/manifest.webmanifest`、開始は `/search`）。
- マニフェスト・アイコン・Service Worker も Access の内側にあるため、マニフェストは `crossorigin="use-credentials"` で取る。
- Service Worker（`public/sw.js`、本番ビルドのときだけ登録）は、通信できないときの案内（`/offline.html`）を出すだけ。
  家族のデータ（`/api/*`）・写真・画面のスクリプトは端末のキャッシュに保存しない。
- アイコンの原画は `scripts/dev/icon.svg` と `icon-small.svg`（ブラウザのタブ用、顔なし）。直したら `pnpm icons` で
  `public/icons/v2/` の PNG とマニフェストの `icons` を書き出す（どちらも手で直さない）。
- マニフェストのアイコンは PNG を data: URI で埋め込む。Android の Chrome はアイコンをログイン情報なしで取りに行くため、
  Access の内側の別ファイルは読めない恐れがある。
- `public/icons/` 直下の古い 5 枚は、家族の端末の入れ替えが済むまで残す。
- 端末のアイコンの入れ替え：iPhone は Safari で「ホーム画面に追加」し直し、新しい方が開けるのを確かめてから古い方を消す。
  Android は自動で変わらなければ追加し直す。

## データの扱い

- 決まっていない値は `unknown` / `null` で持つ。検索は「合う」「合わない」だけで、値が決まっていないものは、その条件を選んだときは合わないとする。
  家族の画面には「不明」「未確認」を出さない（詳細画面は値が決まっている項目だけを行にする）。
- 絞り込みに使う雨の日（`rain_policy`）は、取り込みのときに必ず `ok` / `conditional` / `not_suitable` のどれかに決める
  （公式の記載がなければ施設の種類から。`unknown` のままだと検証で警告になる）。年齢・予約・料金・同伴は推測で埋めない。
- 親の編集は版番号付き。古い版での保存は 409 で拒否し、何も書き換えない。
- 所要時間は出発地の版・手段・取得元（manual / api）ごとに保存し、親の値を優先する。出発地を変えると古い値は使わない。
- 保存したものは「ランキング」画面で家族共有の順に並べ替えられる（誰でも可。非公開・興味なしは外し、順位は残す。新しく保存したものは最後）。
- 絞り込みは「ことば（文字列検索）」「カテゴリ（1 つ選ぶ。含まれるタグのどれかに当てはまれば一致）」「条件（保存済み・雨の日・近さ）」の 3 段。
- 雨の日は `ok`（遊べる）と `conditional`（一部遊べる）の両方に一致し、`ok` を先に並べる（それぞれの中は新着順）。
- 近さは、自宅から場所までの直線距離で 10km・30km・100km 以内（ちょうどを含む）か 100km より遠いを選ぶ
  （API は `distance=10|30|100|over100`、画面の URL は `near`。判定は `src/domain/trip.ts`）。
  距離は場所ごとに保存する（`places.home_distance_km`）。取り込みで場所を登録したとき・住所検索や親のピン修正で座標が変わったとき・
  管理画面で自宅を保存したときに計算する。自宅の座標は Git に置かず、管理画面の設定（DB）だけに持つ。座標がなければ、近さのどの条件にも合わない。
- 移動手段と片道時間（`modes` / `max_minutes`）は API だけに残し、画面からは選べない。時間が登録されていないものは時間の条件に合わない。
- 以前の画面の URL のうち `trip=day_trip` は `near=100`、`trip=trip` は `near=over100` と読み替え、なくした条件（`modes` `max` `unknown`）とカテゴリは無視する。
- 家族で「興味なし」にした候補は、一覧の最後（地図では地図の上）の「興味なしにした候補も見る（N件）」を押したときだけ、
  一覧の末尾・地図のピンに加わる。N は今の条件に合う数で、一覧と地図の API が `hidden_count` で返す。
- 地図は一覧と同じ検索条件・検索関数を使い（`GET /api/map-items`、ページ分割なし・最大 500 か所）、同じ場所の候補を 1 つのマーカーにまとめる。
  座標のない候補は地図から消さず「ちずに だせない ○けん」と表示する。背景地図の設定は `src/web/map/tiles.ts` だけで差し替えられる。
- 背景地図は OpenFreeMap（OpenStreetMap のデータ、キー不要）の liberty スタイルを、地名を日本語だけにして使う。
  スタイルが 8 秒以内に取れない、またはタイルが 1 枚も読めないときは、地理院の標準地図に自動で切り替える（`src/web/map/background.ts`）。
  表示には WebGL が必要で、使えない端末では一覧（管理画面では緯度・経度の入力）に案内する。
- 管理画面の「家族の設定」（自宅の位置）の地図は、自宅周辺を新しい相手に伝えないよう、地理院タイルだけを使い OpenFreeMap とは通信しない。
- 写真は実際のファイル内容で形式を判定し（JPEG・PNG・WebP、5MB まで）、`GET /media/:id` から認証後にだけ返す。

## 本番

手順は [docs/production.md](docs/production.md)。workers.dev を Worker 単位の Cloudflare Access で保護し、ローカルのデータを `pnpm ops copy-to-production --confirm` で移す。

**リリースは main へのマージで行う。** GitHub Actions（`.github/workflows/ci.yml`）が PR で typecheck・test・build を行い、
main に入ったらリモートの D1 にマイグレーションを当ててから `wrangler deploy` する。feature ブランチからはデプロイしない。

```bash
pnpm db:migrate:remote && pnpm run deploy     # CI が使えないときだけ。main・変更なし・origin/main と一致のときだけ通る
pnpm ops status  --target production
pnpm ops backup  --target production          # .local/backups へ（家族の情報を含む。Git に置かない）
pnpm ops restore <DIR> --target local --state <別の保存場所>   # 復元の確認
```
