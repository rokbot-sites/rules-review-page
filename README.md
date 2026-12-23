# 大改审核页站点

只有空壳页面和校验代码。审核内容、访问串摘要只存 D1，由 `rules-tools/rules_review_page.py` 用签名请求写入和删除。
**不要往这个目录放审核内容、盐值、摘要、私钥**；仓库是公开的，`vars` 里只有公钥和停用开关。

- 不依赖任何第三方包，没有编译步骤（`npm run build` 只做语法检查）。
- 时长和上限是 `worker/index.js` 开头的常量：串 24 小时、会话固定 60 分钟、输错 5 次、意见 500 字、每份 30 项。

## 首次发布（主公同意后）
1. 正式生成密钥时：私钥是单行 base64（32 字节原始私钥，或 `openssl genpkey -algorithm ed25519 -outform DER` 的 PKCS8 转 base64），直接存进保险箱（两个字段 key、note，key 放私钥），不落在别处；公钥是 32 字节原始公钥的 base64，填进 `wrangler.json` 的 `ADMIN_PUBLIC_KEY`。
2. `site_check_name` → `site_create`（kind=dynamic）。
3. `site_upload_url` → `python3 rules-tools/rules_review_deploy.py '<上传地址>'` → `site_publish` → `site_job`。
4. 把返回的地址填进 `rules_review_page.py` 的 `SITE_URL`，`COPY_BUILD` 改成 `False`。

私钥路径这样传（变量里是临时文件路径，不是私钥）：
`vault run --file SIGN_KEY=rules/review-sign:key -- sh -c 'python3 rules_review_page.py status --doc 编号 --sign-key-file "$SIGN_KEY"'`

## 整站停用
先对所有文档 `sync`、`revoke`，再把 `SITE_DISABLED` 改成 `"1"` 重新发布，然后运行 `rules_review_page.py verify-closed --site`。
停用后管理接口也是 410，所以要先删内容再停用。
