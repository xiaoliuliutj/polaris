# docs/code-map 分片说明

- 每个功能组只维护自己 topic 的分片：`docs/code-map/<topic>.md`（如 `service-code-bridge.md`、`tianquan-ui.md`）。
- 聚合文件 `docs/CODE-MAP.md` 由 `node scripts/build-code-map.mjs` 生成，**不要手改**。
- 分片建议包含：模块职责、关键文件、对外接口/契约、不变量、测试命令、变更注意点。
- 并行修改不同分片不会冲突；合并队列里会重新生成 `docs/CODE-MAP.md`。
