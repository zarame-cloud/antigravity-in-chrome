<p align="center"><img src="assets/icon.svg" width="96" height="96" alt=""></p>

<h1 align="center">Antigravity in Chrome</h1>

<p align="center">Google Antigravity のエージェントが、普段の Chrome で作業できるようにする道具。操作できるのは 1 つのタブグループの中だけです。</p>

<p align="center"><a href="README.md">English</a></p>

---

Antigravity in Chrome は、**Google Antigravity™** のエージェントを、普段お使いの Chrome™ につなぎます。ログインしたままの状態や、入れている拡張機能もそのまま使えます。エージェントは、ページを開く・読む・クリックする・入力する・撮影する、といった操作ができます。ただし、操作できるのは **「Antigravity in Chrome」という名前のシアン色のタブグループの中のタブだけ**です。グループの外のタブは、エージェントからは見えません。

`--remote-debugging-port` を使わず、ネットワークの口も開きません。ブラウザとエージェントは、Chrome の Native Messaging と、ご自身の Windows のアカウントだけが開ける名前付きパイプでやり取りします。

## できること

- **タブグループの境界**: エージェントが見て操作できるのは、グループの中のタブだけです。タブをグループの外へ出すと、エージェントはすぐにそのタブに触れなくなります。
- **ご自身のタブは守られる**: ご自身のタブをグループにドラッグすると、エージェントと共有できます。エージェントはそのタブを読んで操作できますが、閉じる・別のページへ移る・スクリプトを動かすことはできません。
- **何をしているか見える**: 作業中のページには、光るふち・看板・動くカーソルが出ます。カーソルは、ホバー・クリック・ドラッグの位置を示します。これらはエージェントの撮影には写りません。
- **停止ボタン**: 看板に停止ボタンがあります。押すと、エージェントの接続が切れます。拡張機能の小窓で「再開」を押すまで、エージェントからの操作はすべて断られます。
- **裏のタブで作業**: エージェントは裏のタブで作業し、ご覧になっているタブを奪いません。
- **Chrome・Edge・Brave**: どれでも動きます（同時に使えるのは 1 つだけ）。

## 必要なもの

- Windows 10 または 11
- Google Chrome、Microsoft Edge、Brave のどれか
- [Node.js](https://nodejs.org/) 18 以降（LTS 版をお勧めします）
- [Google Antigravity](https://antigravity.google/)

## 入れ方

1. **ファイルを、ずっと置いておくフォルダーに取ってきます**（後から動かさないでください）。

   ```powershell
   git clone https://github.com/zarame-cloud/antigravity-in-chrome.git
   cd antigravity-in-chrome
   ```

   GitHub から ZIP を落として展開してもかまいません。

2. **インストーラーを流します**（管理者の権限は要りません）。

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1
   ```

   中では次のことをします。
   - 必要な部品を入れる
   - Chrome・Edge・Brave に Native Messaging のホストを登録する
   - Antigravity の `mcp_config.json` に `agy-chrome` を足す（元のファイルの控えを同じ場所に残します）

   `mcp_config.json` をご自身で編集したい場合は、`-NoMcpConfig` を付けてください。

3. **拡張機能を読み込みます**: `chrome://extensions`（Edge は `edge://extensions`、Brave は `brave://extensions`）を開きます。「デベロッパー モード」をオンにして、「パッケージ化されていない拡張機能を読み込む」で `extension` フォルダーを選びます。デベロッパー モードはオンのままにしてください。オフにすると、Chrome はこの拡張機能を止めます。

4. **Antigravity で MCP を読み直します**（または Antigravity を起動し直します）。

5. **試します**: エージェントに「Chrome で example.com を開いて、ページの題名を教えて」と頼みます。次の 3 つが起きれば成功です。
   - シアン色のタブグループができる
   - Chrome に「デバッグを開始しました」という帯が出る
   - ページに光るふちが出る

## 使い方

- **エージェントが開いたタブ**は、「Antigravity in Chrome」グループに入ります。ふつうは裏のタブとして開きます。
- **ご自身のタブをエージェントに見せたいとき**は、グループにドラッグします（拡張機能の小窓のボタンでも入れられます）。グループの外へ出せば、取り戻せます。
- **エージェントが作業を終えると**、接続が切れます。5 分間なにもしなかったときも切れます。そのとき、光るふち・看板・Chrome の帯は消えます。
- **停止とキャンセルの違い**
  - **看板の停止ボタン**: 拡張機能の小窓で「再開」を押すまで、エージェントを止めます。
  - **Chrome の帯の「キャンセル」**: その場で接続を切るだけです。エージェントは、次の操作のときにつながり直します。
- **エージェントが使っていたタブを閉じると**、エージェントに「タブが外から閉じられた。開き直さずに、理由をユーザーに訊くこと」と伝わります。ページのアドレスや題名は伝えません。

## 更新

```powershell
git pull
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

そのあと `chrome://extensions` で拡張機能の再読み込みボタンを押し、Antigravity で MCP を読み直してください。

## 消し方

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
```

そのあと `chrome://extensions`（Edge や Brave で使っていた場合はそちらも）から拡張機能を削除し、Antigravity で MCP を読み直してください。

## 困ったとき

| 起きたこと | すること |
|---|---|
| エージェントが「Chrome is not connected」と言う | ブラウザが起動しているか、拡張機能が有効か、デベロッパー モードがオンかを確かめてください。フォルダーを動かした場合や、Node.js を入れ直した場合は、`install.ps1` をもう一度流してください。 |
| 拡張機能の小窓に「ほかのブラウザが既に接続中です」と出る | 同時につなげるブラウザは 1 つだけです。もう一方のブラウザを完全に閉じてください。 |
| エージェントが別のブラウザに届く・「ブラウザの窓が無い」と言う | Edge と Chrome は、窓を閉じても裏で動き続けることがあります（Edge は「スタートアップ ブースト」と「Microsoft Edge が終了してもバックグラウンドの拡張機能およびアプリの実行を続行する」、Chrome は「Google Chrome を閉じた際にバックグラウンド アプリの処理を続行する」）。そのブラウザにも拡張機能が入っていると、接続を取ってしまうことがあります。これらの設定をオフにするか、使わない方のブラウザから拡張機能を削除してください。 |
| `install.ps1` が動かない | 上に書いたとおりに起動してください（`powershell -ExecutionPolicy Bypass -File .\install.ps1`）。 |
| 撮影に失敗する・遅い | 最小化された窓や、ほかの窓に完全に隠れた窓を、Chrome は描きません。窓を見える位置に出すか、エージェントに文字のスナップショットを使わせてください。 |

## 安全について

エージェントは、ご自身がログインしている本物のブラウザで動きます。使う前に [SECURITY.md](SECURITY.md) を読んでください（英語）。特に、エージェントを操ろうとする Web ページの話と、同じ Windows のアカウントで動くほかのプログラムの話が大切です。

## 制限

- Windows だけで動きます。
- 同時に使えるブラウザは 1 つだけです。

## ライセンス

MIT です。[LICENSE](LICENSE) をご覧ください。他者のコードの表示は [NOTICE](NOTICE) にあります。

Google、Google Chrome、Chrome、Google Antigravity は Google LLC の商標です。この道具は個人による独立したプロジェクトで、Google とは提携しておらず、Google の支援や推奨も受けていません。
