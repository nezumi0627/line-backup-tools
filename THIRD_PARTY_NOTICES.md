# Third-party code and license notices

The application is licensed under MIT; see [LICENSE](LICENSE). The root package remains `private` to prevent accidental npm publication.

## Vendored source

- `vendor/protocol-stack`, `vendor/line-types`, and `vendor/loose-types` are copied from the Vyline project. Vyline is MIT-licensed; the copyright notice for those portions is retained in the root `LICENSE`.
- `vendor/ios-backup` is treated as original project code based on the maintainer's confirmation. If its source is later found to come from another project, add the upstream origin and required license notice here before redistributing that code.
- Keep the vendored source and this notice together when redistributing. Record upstream versions/commits when refreshing snapshots.

## Runtime dependencies

The runtime dependencies are declared in the root/workspace `package.json` files and pinned by `bun.lock`. They are installed separately by Bun; `node_modules` is not part of this repository. Each upstream package retains its own license and notice requirements. Before shipping a bundled executable or redistributing dependency source, generate and review a full license inventory for the resolved lockfile and include notices required by those packages.

The root `private: true` flag controls npm publication only; it does not replace the MIT license or third-party notices.
