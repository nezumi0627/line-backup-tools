# Vyline protocol stack (vendored)

Vyline の `@vyline/protocol` から取り込んだ LINE プロトコル RPC スタックです。Desktop 準拠の Legy トランスポートは `RequestClient` + `patchDesktopTransport` / `patchDesktopLogin` で実装しています。

このスナップショットは `line-backup-tools` と同じワークスペースで管理しています。Vyline の MIT 著作権表示はリポジトリルートの `LICENSE` に保持しています。更新時は [第三者コードの案内](../../THIRD_PARTY_NOTICES.md)に従って出所・ライセンス表記を確認してください。

- Talk: `/S4` (Compact Thrift)
- Auth: `/api/v3p/rs`, getRSAKeyInfo: `/api/v3/TalkService.do`
- E2EE: `letterSealing`（protocol）+ stack `e2ee/`
- OBS: stack `obs/`

型定義ビルド (本リポジトリのルートで):

```powershell
bun run stack:types
```

外部プロトコルライブラリ / JSR 依存なし。Thrift 型は `@vyline/line-types`、実装は Desktop 解析に基づく自前スタック。
