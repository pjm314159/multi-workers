# multi-workers

一个可复用的 Cloudflare Worker：把多个 Cloudflare R2（或任意 S3 兼容存储）桶聚合到统一域名下，按路径前缀路由，提供只读对象访问、签名代理、CORS 与 Cache API 边缘缓存。

适合场景：多个 Cloudflare 账号 / 多个 R2 桶只有一个统一公开读域名、不方便暴露 r2.dev 或桶直连、需要由边缘节点统一做缓存和访问控制的静态资源（图片、音频等）分发。

## 特性

- **多账户 / 多桶聚合**：通过路径前缀（如 `/a/...`、`/b/...`）映射到不同桶，支持嵌套前缀（`r2/a` 优先于 `r2`）。
- **S3 兼容签名**：基于 [aws4fetch](https://github.com/mhart/aws4fetch) 对上游发起 AWS Signature V4 请求，每个桶可使用独立的只读 Token。
- **只读代理**：仅允许 `GET` / `HEAD` / `OPTIONS`，其余方法返回 `405`。
- **路径安全**：逐段解码与重新编码，避免中文 / 空格 / `%` 双重编码；拒绝 `..`、`.`、`%2F`、反斜杠、空段、空字节以及解码失败路径。
- **Key 前缀限制**：默认只允许访问桶内 `images/local/` 前缀（可通过环境变量或路由级 `keyPrefix` 覆盖）。
- **Cache API 边缘缓存**：完整 `GET 200` 响应可缓存；`Range`、条件请求、`HEAD` 未命中、`404/502` 与 `no-store` 不缓存；`HEAD` 可命中已缓存的 `GET` 响应。响应头 `X-Edge-Cache` 标识 `HIT` / `MISS` / `BYPASS`。
- **CORS**：支持白名单或 `*`，`OPTIONS` 预检返回 `204`；缓存命中时按当前请求的 `Origin` 生成 CORS 头。
- **透明转发**：透传 `content-type`、`content-length`、`content-range`、`accept-ranges`、`etag`、`last-modified`、`cache-control`、`expires`、`content-encoding`、`content-language`、`content-disposition`。

## 请求路径

```
https://<your-domain>/<prefix>/<object-key>
```

例如某条路由配置 `prefix: "files"`、`keyPrefix: "images/local/"`、`bucket: "my-bucket"`：

```
GET https://<your-domain>/files/images/local/cover.png
  -> https://<accountId>.r2.cloudflarestorage.com/my-bucket/images/local/cover.png
```

未匹配前缀、访问 `keyPrefix` 之外的 key 返回 `404`；上游 `404` 返回 `404`；上游 `403` / 异常 / `5xx` 统一返回 `502`（不泄漏上游细节与凭证）。

## 配置

Worker 环境变量（推荐通过 Secret 或 Cloudflare Dashboard 配置，不要提交私有值）：

| 变量                 | 必填 | 说明                                                                                                              |
| -------------------- | ---- | ----------------------------------------------------------------------------------------------------------------- |
| `OSS_BACKENDS`       | 是   | 路由配置 JSON 数组，含只读凭证，**请务必放在 Worker Secret**                                                      |
| `ALLOWED_ORIGINS`    | 否   | 允许的浏览器来源，逗号分隔；`*` 表示任意来源；为空时不输出 CORS 头                                                |
| `CACHE_CONTROL`      | 否   | 响应 `Cache-Control` 默认值，默认 `public, max-age=31536000, immutable`；设为包含 `no-store` 可关闭缓存与响应缓存 |
| `ALLOWED_KEY_PREFIX` | 否   | 桶内默认允许访问的 key 前缀，默认 `images/local/`                                                                 |

### `OSS_BACKENDS` 结构

JSON 数组，每个元素对应一条路由：

```json
[
  {
    "prefix": "files",
    "accountId": "REPLACE_ACCOUNT_ID",
    "bucket": "REPLACE_BUCKET",
    "accessKeyId": "REPLACE_ACCESS_KEY_ID",
    "secretAccessKey": "REPLACE_SECRET_ACCESS_KEY"
  },
  {
    "prefix": "r2/a",
    "endpoint": "https://REPLACE_ACCOUNT_ID.r2.cloudflarestorage.com",
    "bucket": "REPLACE_BUCKET_2",
    "accessKeyId": "REPLACE_ACCESS_KEY_ID_2",
    "secretAccessKey": "REPLACE_SECRET_ACCESS_KEY_2",
    "keyPrefix": "assets/"
  }
]
```

| 字段                              | 必填                  | 说明                                                                                      |
| --------------------------------- | --------------------- | ----------------------------------------------------------------------------------------- |
| `prefix`                          | 是                    | 公开路径前缀，支持 `a`、`r2/a` 等，字符限 `A-Za-z0-9._-` 与 `/`，不可重复；按段数降序匹配 |
| `bucket`                          | 是                    | 桶名                                                                                      |
| `accountId`                       | 与 `endpoint` 二选一  | Cloudflare 账号 ID，缺省推导 `https://<accountId>.r2.cloudflarestorage.com`               |
| `endpoint`                        | 与 `accountId` 二选一 | S3 API Endpoint，必须为 `https`，且不能携带用户名密码                                     |
| `accessKeyId` / `secretAccessKey` | 是                    | 该桶的 S3 访问密钥                                                                        |
| `keyPrefix`                       | 否                    | 该路由允许的桶内 key 前缀；不填时使用 `ALLOWED_KEY_PREFIX` / `images/local/`              |

### 创建只读 R2 Token

在 Cloudflare Dashboard → R2 → Manage R2 API Tokens 创建 **Object Read only** 权限的 Token，并尽可能限制到单个桶，然后填写到对应路由的 `accessKeyId` / `secretAccessKey`。

## 本地开发

依赖 Node.js 与 pnpm。

```bash
pnpm install
cp .dev.vars.example .dev.vars   # 填入本地测试用的 OSS_BACKENDS 等配置
pnpm dev
```

`.dev.vars` 已在 `.gitignore` 中忽略，不要提交真实凭证。

## 检查与测试

```bash
pnpm lint          # oxlint
pnpm format:check  # oxfmt
pnpm typecheck     # tsc --noEmit
pnpm test          # vitest
pnpm verify        # 以上全部
```

## 部署

### 配置 Secret

`OSS_BACKENDS` 含访问密钥，请用 Secret 而非明文 vars：

```bash
pnpm dlx wrangler secret put OSS_BACKENDS
```

`.dev.vars` 中的 `OSS_BACKENDS` 可参考 `.dev.vars.example`。`ALLOWED_ORIGINS` 等非敏感配置可在 Cloudflare Dashboard → Worker → Settings → Variables 中设置，或通过部署参数 `--var ALLOWED_ORIGINS:https://your-app.example.com` 覆盖。

### 自定义域名 / Route 与缓存注意

- 本仓库的 `wrangler.toml` 不包含任何私有域名或路由；请在 Cloudflare Dashboard 配置 Custom Domain / Route，或在部署时通过 `--route` 指定。
- **Cache API 需要自定义域名或 Route 才会生效**，`*.workers.dev` 默认不缓存。若需要边缘缓存，请绑定自定义域名或 Route。

### GitHub Actions

仓库内置 `.github/workflows/ci.yml` 与 `.github/workflows/deploy.yml`：

- `ci.yml`：`push` / `pull_request` 时执行 `pnpm verify`。
- `deploy.yml`：`main` 分支 push 或手动 `workflow_dispatch` 时，先执行 `pnpm verify`，再部署 Worker。

需要在 GitHub 仓库配置：

| 类型     | 名称                    | 说明                                                                |
| -------- | ----------------------- | ------------------------------------------------------------------- |
| Secret   | `CLOUDFLARE_API_TOKEN`  | Cloudflare API Token（需 Workers Scripts 编辑权限）                 |
| Secret   | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 账号 ID                                                  |
| Variable | `WORKER_ROUTE`          | 可选，部署时的 `--route`，例如 `img.example.com/*` 或自定义域名模式 |
| Variable | `ALLOWED_ORIGINS`       | 可选，部署时通过 `--var ALLOWED_ORIGINS:<value>` 覆盖               |

`OSS_BACKENDS` 仍需在 Cloudflare Worker 中通过 Secret 单独配置，不会从仓库读取。

## 缓存与 CORS 行为

- 缓存键为规范化后的请求 URL（仅 `GET` 命中，忽略 `Origin`）；缓存响应不预置 CORS，命中时根据当前请求 `Origin` 设置。
- 不缓存：带 `Range` 的请求、带条件请求头的请求、`HEAD` 未命中、非 `200` 响应、响应 `Cache-Control` 包含 `no-store` / `private`、`CACHE_CONTROL` 包含 `no-store` 时的所有请求。
- 仅转发以下请求头到上游：`range`、`if-range`、`if-none-match`、`if-modified-since`、`if-match`、`if-unmodified-since`。
- 默认缓存一年 `immutable`，适合内容寻址 / 不覆盖写入的对象；若对象会原地覆盖，请调小 `CACHE_CONTROL`。

## 安全说明

- 仓库不含任何真实域名、账号 ID、桶名、Token 或路径映射；所有私有配置通过环境变量 / Secret 注入。
- 凭证不会出现在错误响应中；配置错误返回 `500` 且不访问上游。
- 只读设计：Worker 不会向 R2 写入或删除对象；请为每条路由使用只读 Token。
- 项目不提供鉴权；请仅代理公开可读对象，或自行在 Worker 前增加鉴权逻辑。

## License

[MIT](./LICENSE)
