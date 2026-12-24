# multi-workers

可复用的 Cloudflare Worker：把多个 Cloudflare R2（或 S3 兼容存储）桶聚合到同一域名下，按路径前缀路由，提供只读对象访问、S3 签名代理、CORS 与 Cache API 边缘缓存。

适用于多个账号 / 多个桶需要统一公开读域名、且希望由边缘节点缓存静态资源（图片、音频等）的场景。

## 请求路径

```
GET https://<your-domain>/<prefix>/<object-key>
```

例如路由配置 `prefix: "files"`、`bucket: "my-bucket"`：

```
https://<your-domain>/files/images/local/cover.png
  -> https://<accountId>.r2.cloudflarestorage.com/my-bucket/images/local/cover.png
```

- 仅支持 `GET` / `HEAD` / `OPTIONS`，其他方法返回 `405`。
- 支持嵌套前缀（`r2/a` 优先于 `r2`）；路径逐段解码，拒绝 `..`、`%2F`、反斜杠、空段与非法编码。
- 未匹配前缀或超出 `keyPrefix` 的请求返回 `404`；上游 `404` 原样返回；其他上游错误统一返回 `502`。
- 响应头 `X-Edge-Cache` 标识缓存状态：`HIT` / `MISS` / `BYPASS`。

## 配置

| 变量                 | 必填 | 说明                                                                                   |
| -------------------- | ---- | -------------------------------------------------------------------------------------- |
| `OSS_BACKENDS`       | 是   | 路由配置 JSON 数组，含只读凭证，**必须作为 Worker Secret 配置**                        |
| `ALLOWED_ORIGINS`    | 否   | 允许的浏览器来源，逗号分隔；`*` 允许任意来源；为空时不输出 CORS 头                     |
| `CACHE_CONTROL`      | 否   | 默认 `public, max-age=31536000, immutable`；包含 `no-store` 时关闭响应缓存与 Cache API |
| `ALLOWED_KEY_PREFIX` | 否   | 桶内默认允许的 key 前缀，默认 `images/local/`                                          |

### `OSS_BACKENDS`

JSON 数组，每个元素对应一条路由：

```json
[
  {
    "prefix": "files",
    "accountId": "REPLACE_ACCOUNT_ID",
    "bucket": "REPLACE_BUCKET",
    "accessKeyId": "REPLACE_ACCESS_KEY_ID",
    "secretAccessKey": "REPLACE_SECRET_ACCESS_KEY"
  }
]
```

| 字段                              | 必填                  | 说明                                                                |
| --------------------------------- | --------------------- | ------------------------------------------------------------------- |
| `prefix`                          | 是                    | 公开路径前缀，字符限 `A-Za-z0-9._-` 与 `/`，不可重复                |
| `bucket`                          | 是                    | 桶名                                                                |
| `accountId`                       | 与 `endpoint` 二选一  | 缺省时推导 `https://<accountId>.r2.cloudflarestorage.com`           |
| `endpoint`                        | 与 `accountId` 二选一 | 必须为 `https`，不能携带用户名密码                                  |
| `accessKeyId` / `secretAccessKey` | 是                    | 该桶的访问密钥                                                      |
| `keyPrefix`                       | 否                    | 该路由允许的桶内 key 前缀；不填时使用 `ALLOWED_KEY_PREFIX` 的默认值 |

在 Cloudflare Dashboard → R2 → Manage R2 API Tokens 创建 **Object Read only** 权限的 Token，并尽可能限制到单个桶。

## 本地开发与检查

```bash
pnpm install
cp .dev.vars.example .dev.vars   # 填入本地配置
pnpm dev

pnpm verify                      # lint + format:check + typecheck + test
```

`.dev.vars` 已在 `.gitignore` 中忽略，不要提交真实凭证。

## 部署

### 首次配置

```bash
npx --yes wrangler secret put OSS_BACKENDS   # 写入路由与只读凭证
```

`ALLOWED_ORIGINS` 可在 Cloudflare Dashboard → Worker → Settings → Variables 配置，或在部署时通过 `--var` 覆盖。

`wrangler.toml` 不包含域名 / 路由。请在 Cloudflare Dashboard 绑定 Custom Domain / Route，或部署时通过 `--route` 指定。**Cache API 仅对自定义域名或 Route 生效**，`*.workers.dev` 默认不缓存。

### GitHub Actions

- `ci.yml`：推送到 `main` 或创建 Pull Request 时执行 `pnpm verify`。
- `deploy.yml`：推送 `v*` 标签（如 `git tag v1.0.0 && git push origin v1.0.0`）或手动 `workflow_dispatch` 时执行 `pnpm verify` 并部署。

| 类型     | 名称                    | 说明                                                   |
| -------- | ----------------------- | ------------------------------------------------------ |
| Secret   | `CLOUDFLARE_API_TOKEN`  | Cloudflare API Token（需 Workers Scripts 编辑权限）    |
| Secret   | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 账号 ID                                     |
| Variable | `WORKER_ROUTE`          | 可选，部署时的 `--route`，为路由模式而非自定义域名绑定 |
| Variable | `ALLOWED_ORIGINS`       | 可选，部署时的 `--var ALLOWED_ORIGINS:<value>`         |

## 缓存与 CORS

- 仅缓存完整的 `GET 200` 响应；带 `Range`、条件请求头、非 `200` 响应、`Cache-Control` 含 `no-store` / `private` 时跳过缓存。
- `HEAD` 可命中已缓存的 `GET` 响应；缓存命中时按当前请求的 `Origin` 生成 CORS 头。
- 转发请求头仅限 `range`、`if-range`、`if-none-match`、`if-modified-since`、`if-match`、`if-unmodified-since`。
- 默认缓存一年 `immutable`，适合不覆盖写入的对象；对象可能原地覆盖时请调小 `CACHE_CONTROL`。

## 安全说明

- 仓库不含真实域名、账号、桶名、Token 或路径映射，全部通过环境变量 / Secret 注入。
- Worker 只读，不写入或删除对象；请使用只读 Token。项目本身不提供鉴权，仅用于公开可读对象。

## License

[MIT](./LICENSE)
