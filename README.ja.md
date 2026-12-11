# line-backup-tools

自分が管理するLINEアカウントの情報を、Windows上にローカル保存して閲覧するCLIです。LINEから取得したデータと、利用者が指定した暗号化iOSバックアップを統合します。メッセージ送信機能はありません。

英語ガイド: [README.md](README.md)

## 必要なもの

- Windows 10 / 11（認証情報の保護にWindows DPAPI CurrentUserを使います）
- [Bun](https://bun.sh/) 1.x
- 自分が管理するLINEアカウント
- `import-ios` を使う場合は暗号化Appleデバイスバックアップとそのパスワード

## はじめ方

```powershell
git clone <repository-url>
cd line-backup-tools
bun install --frozen-lockfile
bun run start accounts
bun run start login personal
bun run start backup personal 1
bun run start gui personal
```

`login` はメールアドレスとパスワードを対話入力します。パスワードは画面に表示せず、保存もしません。LINEアプリに端末確認が出た場合は、ターミナルに表示されたPINをLINEアプリへ入力します。ログインを繰り返さず、レート制限・本人確認・認証エラーが出たら停止してください。

## コマンド

```powershell
bun run start accounts
bun run start status <account-id>
bun run start login <account-id>
bun run start backup <account-id> [ページ数|--all] [--skip-albums <chat-mid>] [--skip-albums-over <枚数>]
bun run start repair <account-id> [--retry-media] [--retry-profiles] [--preserve-encrypted-media]
bun run start recover-media <account-id>
bun run start profile-backup <account-id> <user-mid>
bun run start profile-backup-all <account-id>
bun run start openchat-backup <account-id>
bun run start inspect <account-id>
bun run start search <account-id> <キーワード>
bun run start gui <account-id>
bun run start import-ios <account-id> <backup-root> <udid>
```

- `backup` は既定で各トーク100件の1ページを取得します。`--all` は多くの読み取りリクエストを発生させる場合があります。
- 500枚以上のアルバムは既定で写真を取得せず、アルバム情報だけ記録します。`--skip-albums <chat-mid>` は指定トークのアルバム全体を飛ばします。
- `repair` は保存済み履歴を使った復号を試み、不足メディアやプロフィールを追加取得します。履歴全体を再取得する操作ではありません。
- `recover-media` は保存済み暗号化データをローカル復号し、ネットワーク通信をしません。
- `gui` は読み取り専用のアーカイブビューアを `127.0.0.1` で起動します。

機能と取得範囲の詳細は[英語ガイド](README.md)を参照してください。完全な復元を保証するものではなく、期限切れメディア、LINEが返さない履歴、未対応APIなどは取得できない場合があります。
このツールはLINEの非公式クライアントです。LINE側のプロトコル変更により、ログインや取得機能が動かなくなることがあります。

## 個人情報と利用許諾

トーク履歴、プロフィール、画像・動画などは機微な個人情報です。アーカイブは既定で平文のSQLiteとメディアファイルとして保存されます。公開リポジトリや共有フォルダーにアーカイブを置かないでください。認証情報・プロトコル状態はWindowsユーザー単位のDPAPIで保護します。

アプリ本体はMITライセンスです。Vyline由来のコードは元の著作権表示を保持しています。`vendor/ios-backup` の由来と、配布物に含める依存パッケージのライセンスを確認してから再配布してください。詳細は[第三者コードとライセンス](THIRD_PARTY_NOTICES.md)を参照してください。[データとプライバシー](docs/data-and-privacy.md)と[安全な利用](SECURITY.md)も確認してください。

## ドキュメント

- [データ保存と削除](docs/data-and-privacy.md)
- [セキュリティ報告と安全な利用](SECURITY.md)
- [開発・貢献ガイド](CONTRIBUTING.md)
- [第三者コードとライセンス状況](THIRD_PARTY_NOTICES.md)
- [リポジトリ共有前の点検結果](docs/repo-readiness-review.md)
