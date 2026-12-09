# oVRCerlay

VRMアバターをデスクトップに背景透過で重ねて表示する、個人利用向けの Windows / macOS アプリです。
Discordの画面全体共有などで、ゲームや作業画面の手前に自分のアバターを映せます。

## 入れる

[Releases](https://github.com/VNMWNA/oVRCerlay/releases) から、使うOSのファイルを取得します。アプリには署名をしていないので、初回は警告が出ます。

### Windows 10 / 11（64ビット）

1. `oVRCerlay-Setup-<バージョン>.exe` を開く。管理者の権限は要らず、インストールが終わるとそのまま起動します。
2. 「WindowsによってPCが保護されました」と出たら、「詳細情報」→「実行」を押す。

アンインストールは「設定」→「アプリ」→「インストールされているアプリ」から行います。設定ファイルは残ります（場所は下の「開発」に記載）。

### macOS（Apple シリコン）

1. `oVRCerlay-<バージョン>-arm64.dmg` を開き、`oVRCerlay` を「アプリケーション」フォルダへドラッグする。
2. 初めて開くときに、開発元を確認できないという表示が出て開けなかったら、「システム設定」→「プライバシーとセキュリティ」の下のほうにある「このまま開く」を押す。
3. 「壊れているため開けません」と出たときは、ターミナルで次を実行してから開き直す。

   ```sh
   xattr -dr com.apple.quarantine /Applications/oVRCerlay.app
   ```

Intel の Mac では、下の「開発」の手順で自分でビルドしてください。

### ほかに用意するもの

- **VRM のアバター**（VRM 0.x / 1.0）。VRChat 用のアバターは、下の「VRChatアバターをVRMにする」の手順で VRM にできます。
- **iPhone で動かす場合**: iPhone アプリは配布していないので、Mac の Xcode でビルドして入れます（下の「iPhone でトラッキングする」）。

## 使い方

1. `VRMを選ぶ` から `.vrm` を開く（画面へのドロップも可）。次回からは自動で読み込まれます。開けるのは、このPCのドライブにある512MBまでのファイルです。
2. 「位置を調整中」の間に、アバターをドラッグで移動、ホイール（またはトラックパッド）で拡大・縮小。
3. 位置が決まったら、アバターをダブルクリックして固定する。枠が消え、クリックは背後のアプリへ通ります。`Ctrl + Alt + L` か操作パネルの「位置ロック中」で、また動かせるようになります。
4. `トラッキング` でカメラ、`口パク` でマイクをONにする（初期状態はどちらもOFF）。
5. 正面を向いた無表情の状態で「基準姿勢をリセット」を押す。

操作パネルを閉じても、アプリはタスクトレイ（macOS ではメニューバー）に残ります。終了はアイコンのクリック／右クリックから行います。

| 初期ショートカット | 動作 |
| --- | --- |
| Ctrl + Alt (macOS は Option) + 0〜5 | 通常 / 喜び / 怒り / 悲しみ / リラックス / 驚き |
| Ctrl + Alt (macOS は Option) + L | 位置ロックの切替 |
| Ctrl + Alt (macOS は Option) + H | 表示 / 非表示 |
| Ctrl + Alt (macOS は Option) + K | 持ち物を出す / しまう（対応アバターのみ） |
| Ctrl + Alt (macOS は Option) + N | 基準姿勢をリセット |

※ macOS ではショートカット変更時に `Cmd + Shift + キー` なども設定できます。

## iPhone でトラッキングする（Mac / Windows 共通）

専用の iOS アプリ（`ios/oVRCerlayTracker`）を使うと、iPhone の TrueDepth カメラと iPhone 側の処理能力（ARKit 52 ブレンドシェイプ + Apple Vision の体・両手21点）でトラッキングし、Mac / Windows の負荷を抑えつつ高精度に動かせます。

1. Mac の Xcode で `ios/oVRCerlayTracker/oVRCerlayTracker.xcodeproj` を開き、Signing Team を選んで実機の iPhone へビルドします（iOS 16 以上・TrueDepth カメラ搭載機）。選んだ Team の ID は `project.pbxproj` に書き込まれるので、コミットには含めないでください。無料の Apple アカウントで入れた場合は、7日ごとに入れ直しが必要です。
2. PC 側（Mac / Windows）の操作パネルで `トラッキング` タブを開き、`認識に使う機器` を「iPhone（専用アプリ・高精細）」に切り替え、「iPhone で動かす」を ON にします。
3. iPhone アプリで **「QR コード読取」** を押して PC 画面の QR コードを映す（または「LAN 自動検出」＋6桁のペアリングコードを入力）と接続されます。

- 同じ Wi-Fi 上の Mac でも Windows でも同じ手順で使えます（Windows ファイアウォールの確認が出た場合はプライベートネットワークを許可してください）。
- カメラ映像は iPhone 内で処理されるだけで、PC へは顔・体・手の数値データのみを送信します。6桁コードが一致しないパケットは破棄し、違うコードが続けて届いたときは新しい接続を1分ほど止めます。

## OBS に接続する

追加の OBS プラグインなしで、背景透過のままアバターを OBS へ取り込めます。

1. 操作パネルの `OBS` タブで「OBS 用ローカルサーバーを有効にする」を ON にします（`127.0.0.1` のみで待ち受けます）。
2. **1クリック追加（おすすめ）**: OBS 28 以降の「ツール > WebSocket サーバー設定」で WebSocket サーバーを有効にし、`OBS` タブの **「OBS の現在のシーンに追加 / 更新」** を押します。現在のシーンに `oVRCerlay` ブラウザソースが自動で追加されます。
3. **手動で追加する場合**: 「URLをコピー」を押して、OBS のソース追加から「ブラウザ」を選び、URL と幅・高さを貼り付けます。

- アプリを終了したときや URL を再発行したときは、OBS 側のアバターも消えます。再発行したあとは、新しい URL を OBS に設定し直してください。
- 「OBS 接続中はデスクトップのオーバーレイを隠す」を ON にすると、描画の二重負荷を防ぎつつ OBS だけに透過出力できます。

## VRChatアバターをVRMにする

Unityのプロジェクトに書き出しツールを入れると、アバターの右クリックからVRMを作れます。元のアバターとシーンは変わりません。

1. プロジェクトをUnityで開き、[`unity/oVRCerlayExporter.unitypackage`](unity/oVRCerlayExporter.unitypackage) をProject欄へドロップして「Import」を押す（プロジェクトごとに1回。更新するときも同じ手順で上書きされます）。
2. ヒエラルキーでアバターを右クリックし、`oVRCerlay用VRMに書き出し` を選ぶ。初回は変換用パッケージの追加を確認されるので「追加する」を押す。
3. 「喜び」などに使う表情を画像を見ながら選び、写したくない小物は「写すもの」で外す（顔は外せません）。
4. `書き出す` を押す。`ドキュメント\oVRCerlay` に保存され、そのまま `oVRCerlayで開く` を選べます。

シーンで表示中の衣装と小物がVRMになります。表情の割り当ては、同じ素体を使う別のプロジェクトにも引き継がれます。

- 必要なもの: Unity 2022.3、VRChat SDK 3.7以上、NDMF 1.8以上、lilToon 1.8以上。足りないときは、右クリックメニューから何が必要か表示されます。
- ファー、宝石、屈折などの特殊な質感は、近い見た目に置き換えます。
- VRMへの変換と利用は、アバターや衣装それぞれの利用規約の範囲で行ってください。

## カメラ映像の扱い

- 映像を扱うのは、画面を持たない `tracker` と、確認後にだけ作られる `calibration` の2つだけです。オーバーレイと操作パネルには映像用の要素がなく、カメラを開く権限もありません。
- `tracker` は `<video>` を使わず、受け取ったコマを認識後すぐに破棄します。他の画面へ渡すのは角度などの数値だけです。
- 例外として、Mac の連携カメラのようにキャリブレーション画面が直接開けないカメラでは、その画面を開いている間だけ、縮小した画像を `tracker` からキャリブレーション画面へ渡します。画像はPCのメモリ上だけで扱い、画面を閉じると破棄します。ファイルへの保存や外部への送信はしません。
- キャリブレーション画面は、メインプロセスの確認ダイアログで「確認して開く」を押したときだけ開きます。開いている間、アバターは隠れます。さらに、Windows では画面共有・録画の対象からも除外しています（macOS では画面共有アプリによって除外できない場合があるため、共有・配信中は開かないでください）。
- アバターを非表示にしたとき、PCをロックしたとき、描画が止まって復旧できないときは、カメラ・iPhone 受信・マイクを停止します。
- iPhone 連携は6桁のペアリングコード付き LAN UDP で数値データのみを受け取り、映像は一切送受信しません。OBS 連携のローカルサーバーは `127.0.0.1` 限定かつトークン付きで、VRM パスやペアリングコードなどの設定値は配信しません。
- 画面ごとに使える操作を `src/shared/channels.ts` で決めています。メインプロセスは送信元と値の形も確かめ、合わないものは無視します。
- 外部通信は、名前解決・リクエスト・CSPの3段階で遮断しています。MediaPipeには利用統計をGoogleへ送る処理が含まれているため、この遮断は外さないでください。

## 開発

Node.js 22.18以上が必要です。

```sh
npm install
npx install-electron
npm run setup        # 認識モデルとWASMを用意（初回のみ）
npm run dev          # 開発モードで起動
npm test             # 計算と、入力の検証のテスト
npm run dist:win     # release に Windows 用インストーラーを作成
npm run dist:mac     # release に macOS 用 .dmg を作成
npm run unity        # Unity用ツールを変えたとき、配るファイル（unity フォルダ）を作り直す
```

- Windows では、`dev` の初回に `node.exe` の通信を許可するか確認されることがあります。開発サーバーはこのPCの中だけで使うので、許可しなくても動きます。
- macOS では、初回のカメラ／マイク利用時に権限許可ダイアログが表示されます。拒否した場合は「システム設定 > プライバシーとセキュリティ」から許可してください。
- Developer ID 証明書がないローカル環境では ad-hoc 再署名されたアプリが生成されます。配布・公証を行う場合は `CSC_LINK` / `CSC_KEY_PASSWORD` 等の環境変数を設定してください。

### ファイルの置き場所

| 場所 | 役割 |
| --- | --- |
| `src/main` | メインプロセス。起動と終了（`index.ts`）、全体への反映（`sync.ts`）、画面とのやり取り（`ipc.ts`）、トレイ、ショートカット、安全設計 |
| `src/main/settings` | 設定の変更と保存 |
| `src/main/overlay` | デスクトップに重ねるウィンドウ。位置、ドラッグ、最前面 |
| `src/main/avatar` | VRMファイルの選択・確認・読み込み |
| `src/main/tracking` | 認識の管理。Webカメラ（非表示の画面）、iPhoneからの受信、基準姿勢 |
| `src/main/obs` | OBS用のローカルサーバーと、OBSへの自動追加 |
| `src/renderer/overlay` | デスクトップに重ねる画面 |
| `src/renderer/obs` | OBSのブラウザソースで開く画面 |
| `src/renderer/avatar` | アバターの描画と動き（上の2つの画面で共用） |
| `src/renderer/tracker` | カメラ・マイクの認識（非表示） |
| `src/renderer/control` | 操作パネル。タブごとの中身は `tabs` |
| `src/renderer/calibration` | カメラ映像つきの調整画面 |
| `src/renderer/ui` | 操作パネルと調整画面で共用する部品 |
| `src/shared` | メインプロセスと画面の両方で使うもの。設定の定義、やり取りの取り決め、共通の計算 |
| `tests` | テスト。ファイル名は、対象のファイルか機能の名前に合わせる |
| `ios/oVRCerlayTracker` | iPhone側でARKit + Visionのトラッキングを行う専用iOSアプリ |
| `unity` | VRChatアバターをVRMに書き出すUnityエディター拡張 |

メインプロセスでは、どの機能も `app-state.ts` の設定や状態を書き換えてから `sync()` を呼びます。カメラを動かすか、アバターを出すかといった判断は、すべて `sync.ts` で行います。

### 機能を足すとき

| 足すもの | 変える場所 |
| --- | --- |
| 設定の項目 | `src/shared/settings.ts` に1行足し、操作パネルのタブ（`src/renderer/control/tabs`）に並べる。初期値・保存データの確認・つまみの範囲は、足した1行から決まる |
| アバターの描画や動きに使う設定 | 上に加えて `src/shared/render-settings.ts`。ここに書いた項目だけがOBSの画面に渡る |
| 認識に使う機器 | `src/shared/settings.ts` の `tracking.source` と `src/shared/tracking-source.ts`。受信の処理は `src/main/tracking`、操作パネルの項目は `tabs/tracking.ts` に置く |
| ショートカット | `src/shared/shortcuts.ts`、初期のキー（`src/shared/settings.ts`）、動作（`src/main/actions.ts`）、操作パネルでの名前（`src/renderer/control/shortcuts.ts`）。足し忘れは型の確認で見つかる |
| 画面とメインプロセスのやり取り | `src/shared/channels.ts` に名前と、使ってよい画面を書き、`src/main/ipc.ts` に処理をつなぐ |

プルリクエストと `main` への変更では、型の確認・テスト・ビルドがGitHub上で自動で走ります（`.github/workflows/test.yml`）。

設定の保存先（読み込めないほど壊れていたときは、控えを `settings.json.broken` に残して初期設定で起動します）:
- Windows: `%APPDATA%\oVRCerlay\settings.json`
- macOS: `~/Library/Application Support/oVRCerlay/settings.json`

### 持ち物つきのアバター

VRMのノードの `extras` に次の情報があると、そのノードを持ち物として出し入れできます。`grip` は握ったときの指の回転（正規化ボーンのクォータニオン）で、省略もできます。

```json
{ "ovrcerlayProp": { "name": "缶", "hand": "left", "grip": { "IndexProximal": [0, 0, -0.4, 0.92] } } }
```

## 制限

- 排他フルスクリーンのゲームの上には表示できません。ウィンドウ表示かボーダーレスで使ってください。
- macOS の画面共有（ScreenCaptureKit を用いるアプリ等）では、「この画面を配信に映さない」やキャリブレーション画面の除外が効かない場合があります。
- 眉の動きは、アバターに眉のモーフか、パーフェクトシンク用の表情がある場合だけ反映されます。
- 初めてカメラをONにしたときは、認識が始まるまで数秒かかります。

## ライセンス

[MIT License](LICENSE) です。

アプリには、次のソフトウェアを同梱しています。インストールしたアプリでは、`resources` フォルダ（macOS は `oVRCerlay.app/Contents/Resources`）の `THIRD_PARTY_LICENSES.txt` に、それぞれのライセンス文をまとめています。

- [three.js](https://github.com/mrdoob/three.js)（MIT）、[three-vrm](https://github.com/pixiv/three-vrm)（MIT）
- [MediaPipe](https://github.com/google-ai-edge/mediapipe) の Tasks Vision（Apache-2.0）と、顔・体・手の認識モデル（Google）
- [Electron](https://github.com/electron/electron)（MIT）

Unity用の導入ファイルには、[NDMF VRM Exporter](https://github.com/hkrn/ndmf-vrm-exporter)（MPL-2.0）を改変せずに同梱しています。

このリポジトリには、アバターや衣装のデータは含まれていません。それぞれの権利は作者にあります。
