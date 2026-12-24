import { AwsClient } from 'aws4fetch'

export interface Env {
  /** 路由配置 JSON 数组，包含只读 R2 凭证，请存放于 Worker Secrets。 */
  OSS_BACKENDS?: string
  /** 允许的浏览器来源，逗号分隔；"*" 表示允许任意来源。 */
  ALLOWED_ORIGINS?: string
  /** 响应 Cache-Control 默认值；设为 "no-store" 可关闭 Cache API 与响应缓存。 */
  CACHE_CONTROL?: string
  /** 桶内默认允许访问的 key 前缀。 */
  ALLOWED_KEY_PREFIX?: string
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void
}

export interface BackendConfig {
  prefix: string
  bucket: string
  endpoint: string
  accessKeyId: string
  secretAccessKey: string
  keyPrefix: string
}

export interface CacheLike {
  match(request: Request): Promise<Response | undefined>
  put(request: Request, response: Response): Promise<void>
}

export type UpstreamFetcher = (
  url: string,
  init: RequestInit,
  backend: BackendConfig,
) => Promise<Response>

export interface WorkerDeps {
  cache?: CacheLike | null
  upstreamFetch?: UpstreamFetcher
}

export const DEFAULT_CACHE_CONTROL = 'public, max-age=31536000, immutable'
export const DEFAULT_KEY_PREFIX = 'images/local/'

const ALLOWED_METHODS = 'GET, HEAD, OPTIONS'
const DEFAULT_ALLOWED_REQUEST_HEADERS =
  'Range, If-None-Match, If-Modified-Since, If-Range, Cache-Control'

const FORWARD_REQUEST_HEADERS = [
  'range',
  'if-range',
  'if-none-match',
  'if-modified-since',
  'if-match',
  'if-unmodified-since',
] as const

const FORWARD_RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'etag',
  'last-modified',
  'cache-control',
  'expires',
  'content-encoding',
  'content-language',
  'content-disposition',
] as const

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

export class ConfigError extends Error {}

interface Target {
  backend: BackendConfig
  keySegments: string[]
  canonicalPath: string
}

interface RawRoute {
  prefix?: unknown
  bucket?: unknown
  accountId?: unknown
  endpoint?: unknown
  accessKeyId?: unknown
  secretAccessKey?: unknown
  keyPrefix?: unknown
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ConfigError(`OSS_BACKENDS 缺少 ${field}`)
  }
  return value.trim()
}

function trimSlashes(value: string): string {
  return value.replace(/^\/+/u, '').replace(/\/+$/u, '')
}

function normalizePrefix(value: unknown): string {
  const raw = trimSlashes(requiredString(value, 'prefix'))
  if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u.test(raw)) {
    throw new ConfigError('OSS_BACKENDS prefix 不合法')
  }
  return raw
}

function normalizeKeyPrefix(value: string): string {
  return value.trim().replace(/^\/+/u, '')
}

export function parseBackends(
  raw: string | undefined,
  defaultKeyPrefix: string = DEFAULT_KEY_PREFIX,
): BackendConfig[] {
  if (!raw || !raw.trim()) {
    throw new ConfigError('OSS_BACKENDS 未配置')
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new ConfigError('OSS_BACKENDS 不是合法 JSON')
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new ConfigError('OSS_BACKENDS 必须是非空数组')
  }

  const fallbackKeyPrefix = normalizeKeyPrefix(defaultKeyPrefix || DEFAULT_KEY_PREFIX)
  const seenPrefixes = new Set<string>()
  const backends: BackendConfig[] = []

  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ConfigError('OSS_BACKENDS 路由项必须是对象')
    }
    const route = item as RawRoute
    const prefix = normalizePrefix(route.prefix)
    if (seenPrefixes.has(prefix)) {
      throw new ConfigError('OSS_BACKENDS prefix 重复')
    }
    seenPrefixes.add(prefix)

    const bucket = requiredString(route.bucket, 'bucket')
    if (!/^[A-Za-z0-9._-]+$/u.test(bucket)) {
      throw new ConfigError('OSS_BACKENDS bucket 不合法')
    }

    const accountId = typeof route.accountId === 'string' ? route.accountId.trim() : ''
    let endpoint = typeof route.endpoint === 'string' ? route.endpoint.trim() : ''
    if (!endpoint) {
      if (!accountId || !/^[A-Za-z0-9-]+$/u.test(accountId)) {
        throw new ConfigError('OSS_BACKENDS 需要 accountId 或 endpoint')
      }
      endpoint = `https://${accountId}.r2.cloudflarestorage.com`
    }
    let parsedEndpoint: URL
    try {
      parsedEndpoint = new URL(endpoint)
    } catch {
      throw new ConfigError('OSS_BACKENDS endpoint 不合法')
    }
    if (parsedEndpoint.protocol !== 'https:') {
      throw new ConfigError('OSS_BACKENDS endpoint 必须为 https')
    }
    if (parsedEndpoint.username || parsedEndpoint.password) {
      throw new ConfigError('OSS_BACKENDS endpoint 不允许携带凭证')
    }
    endpoint = endpoint.replace(/\/+$/u, '')

    const accessKeyId = requiredString(route.accessKeyId, 'accessKeyId')
    const secretAccessKey = requiredString(route.secretAccessKey, 'secretAccessKey')

    const keyPrefix =
      typeof route.keyPrefix === 'string' ? normalizeKeyPrefix(route.keyPrefix) : fallbackKeyPrefix

    backends.push({
      prefix,
      bucket,
      endpoint,
      accessKeyId,
      secretAccessKey,
      keyPrefix,
    })
  }

  // 支持 "r2/a" 这类嵌套前缀，不依赖配置顺序。
  return backends.toSorted(
    (left, right) => right.prefix.split('/').length - left.prefix.split('/').length,
  )
}

function resolveTarget(url: URL, backends: BackendConfig[]): Target | null {
  const rawSegments = url.pathname.split('/')
  const encodedSegments = rawSegments.slice(1)
  if (encodedSegments.length === 0) {
    return null
  }

  const decodedSegments: string[] = []
  for (const segment of encodedSegments) {
    if (segment === '') {
      throw new HttpError(404, 'Not Found')
    }
    let decoded: string
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      throw new HttpError(400, 'Bad Request')
    }
    if (
      decoded === '' ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0')
    ) {
      throw new HttpError(404, 'Not Found')
    }
    decodedSegments.push(decoded)
  }

  for (const backend of backends) {
    const prefixParts = backend.prefix.split('/')
    if (decodedSegments.length <= prefixParts.length) {
      continue
    }
    if (!prefixParts.every((part, index) => decodedSegments[index] === part)) {
      continue
    }
    const keySegments = decodedSegments.slice(prefixParts.length)
    const key = keySegments.join('/')
    if (backend.keyPrefix && !key.startsWith(backend.keyPrefix)) {
      throw new HttpError(404, 'Not Found')
    }
    return {
      backend,
      keySegments,
      canonicalPath: `/${decodedSegments.map((segment) => encodeURIComponent(segment)).join('/')}`,
    }
  }

  return null
}

export function buildUpstreamUrl(backend: BackendConfig, keySegments: string[]): string {
  const encodedKey = keySegments.map((segment) => encodeURIComponent(segment)).join('/')
  return `${backend.endpoint.replace(/\/+$/u, '')}/${encodeURIComponent(
    backend.bucket,
  )}/${encodedKey}`
}

function buildCacheKeyUrl(url: URL, canonicalPath: string): string {
  return `${url.origin}${canonicalPath}${url.search}`
}

function resolveAllowedOrigin(origin: string | null, env: Env): string | null {
  if (!origin) {
    return null
  }
  const configured = (env.ALLOWED_ORIGINS || '').trim()
  if (!configured) {
    return null
  }
  if (configured === '*') {
    return '*'
  }
  const allowed = configured
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  return allowed.includes(origin) ? origin : null
}

function appendVary(headers: Headers, value: string): void {
  const existing = headers.get('vary')
  if (!existing) {
    headers.set('vary', value)
    return
  }
  const values = existing.split(',').map((item) => item.trim().toLowerCase())
  if (!values.includes(value.toLowerCase())) {
    headers.set('vary', `${existing}, ${value}`)
  }
}

function withCors(response: Response, request: Request, env: Env): Response {
  const headers = new Headers(response.headers)
  const allowedOrigin = resolveAllowedOrigin(request.headers.get('origin'), env)
  if (allowedOrigin) {
    headers.set('access-control-allow-origin', allowedOrigin)
    headers.set(
      'access-control-expose-headers',
      'ETag, Content-Length, Content-Range, Accept-Ranges, Cache-Control, Last-Modified',
    )
    if (allowedOrigin !== '*') {
      appendVary(headers, 'Origin')
    }
  } else {
    headers.delete('access-control-allow-origin')
  }

  if (request.method === 'HEAD' || response.status === 204 || response.status === 304) {
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function handleOptions(request: Request, env: Env): Response {
  const headers = new Headers({ allow: ALLOWED_METHODS })
  headers.set('access-control-allow-methods', ALLOWED_METHODS)
  headers.set(
    'access-control-allow-headers',
    request.headers.get('access-control-request-headers') || DEFAULT_ALLOWED_REQUEST_HEADERS,
  )
  headers.set('access-control-max-age', '86400')
  const allowedOrigin = resolveAllowedOrigin(request.headers.get('origin'), env)
  if (allowedOrigin) {
    headers.set('access-control-allow-origin', allowedOrigin)
    if (allowedOrigin !== '*') {
      appendVary(headers, 'Origin')
    }
  }
  return new Response(null, { status: 204, headers })
}

function getDefaultCache(): CacheLike | null {
  const globalCaches = (globalThis as unknown as { caches?: { default?: CacheLike } }).caches
  return globalCaches?.default ?? null
}

function defaultUpstreamFetch(
  url: string,
  init: RequestInit,
  backend: BackendConfig,
): Promise<Response> {
  const client = new AwsClient({
    accessKeyId: backend.accessKeyId,
    secretAccessKey: backend.secretAccessKey,
    service: 's3',
    region: 'auto',
  })
  return client.fetch(url, init)
}

function normalizeCacheControl(value: string | undefined): string {
  return (value || '').trim()
}

function isCachingDisabled(setting: string): boolean {
  return setting.toLowerCase().includes('no-store')
}

export async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContextLike,
  deps: WorkerDeps = {},
): Promise<Response> {
  const method = request.method.toUpperCase()
  if (method === 'OPTIONS') {
    return handleOptions(request, env)
  }
  if (method !== 'GET' && method !== 'HEAD') {
    return withCors(
      new Response('Method Not Allowed', {
        status: 405,
        headers: { allow: ALLOWED_METHODS },
      }),
      request,
      env,
    )
  }

  let backends: BackendConfig[]
  try {
    backends = parseBackends(env.OSS_BACKENDS, env.ALLOWED_KEY_PREFIX || DEFAULT_KEY_PREFIX)
  } catch {
    return withCors(new Response('Worker configuration error', { status: 500 }), request, env)
  }

  const url = new URL(request.url)
  let target: Target | null
  try {
    target = resolveTarget(url, backends)
  } catch (error) {
    if (error instanceof HttpError) {
      return withCors(new Response(error.message, { status: error.status }), request, env)
    }
    throw error
  }
  if (!target) {
    return withCors(new Response('Not Found', { status: 404 }), request, env)
  }

  const { backend, keySegments, canonicalPath } = target
  const rangeHeader = request.headers.get('range')
  const hasConditional = [
    'if-range',
    'if-none-match',
    'if-modified-since',
    'if-match',
    'if-unmodified-since',
  ].some((name) => request.headers.has(name))

  const cacheControlSetting = normalizeCacheControl(env.CACHE_CONTROL)
  const cachingDisabled = isCachingDisabled(cacheControlSetting)
  const cache = cachingDisabled ? null : (deps.cache ?? getDefaultCache())
  const canUseCache = Boolean(cache) && !rangeHeader && !hasConditional
  const cacheKey = canUseCache
    ? new Request(buildCacheKeyUrl(url, canonicalPath), { method: 'GET' })
    : null

  if (cache && cacheKey) {
    try {
      const cached = await cache.match(cacheKey)
      if (cached && cached.status === 200) {
        const headers = new Headers(cached.headers)
        headers.set('x-edge-cache', 'HIT')
        const cachedBody = method === 'HEAD' ? null : cached.body
        return withCors(new Response(cachedBody, { status: cached.status, headers }), request, env)
      }
    } catch {
      // 缓存只是优化，异常时回源即可。
    }
  }

  const forwardedHeaders = new Headers()
  for (const name of FORWARD_REQUEST_HEADERS) {
    const value = request.headers.get(name)
    if (value !== null && value !== '') {
      forwardedHeaders.set(name, value)
    }
  }

  const upstreamUrl = buildUpstreamUrl(backend, keySegments)
  const fetcher = deps.upstreamFetch ?? defaultUpstreamFetch
  let upstream: Response
  try {
    upstream = await fetcher(
      upstreamUrl,
      {
        method: method === 'HEAD' ? 'HEAD' : 'GET',
        headers: forwardedHeaders,
        redirect: 'manual',
      },
      backend,
    )
  } catch {
    return withCors(new Response('Bad Gateway', { status: 502 }), request, env)
  }

  if (upstream.status === 404) {
    return withCors(new Response('Not Found', { status: 404 }), request, env)
  }
  const passThroughStatus =
    upstream.status === 200 ||
    upstream.status === 206 ||
    upstream.status === 304 ||
    upstream.status === 412 ||
    upstream.status === 416
  if (!passThroughStatus) {
    return withCors(new Response('Bad Gateway', { status: 502 }), request, env)
  }

  const headers = new Headers()
  for (const name of FORWARD_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name)
    if (value !== null && value !== '') {
      headers.set(name, value)
    }
  }
  if (!headers.has('content-type') && upstream.status !== 304) {
    headers.set('content-type', 'application/octet-stream')
  }
  if (cachingDisabled) {
    headers.set('cache-control', 'no-store')
  } else if (!headers.has('cache-control')) {
    headers.set('cache-control', cacheControlSetting || DEFAULT_CACHE_CONTROL)
  }

  const cacheTag =
    cachingDisabled || rangeHeader || hasConditional || method === 'HEAD' ? 'BYPASS' : 'MISS'
  headers.set('x-edge-cache', cacheTag)

  const noBody = method === 'HEAD' || upstream.status === 304 || upstream.status === 204
  const response = new Response(noBody ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  })

  const responseCacheControl = (headers.get('cache-control') || '').toLowerCase()
  const canStore =
    Boolean(cache) &&
    Boolean(cacheKey) &&
    method === 'GET' &&
    upstream.status === 200 &&
    !rangeHeader &&
    !hasConditional &&
    !cachingDisabled &&
    !responseCacheControl.includes('no-store') &&
    !responseCacheControl.includes('private')

  if (canStore && cache && cacheKey) {
    ctx.waitUntil(
      cache.put(cacheKey, response.clone()).catch(() => {
        // cache.put 失败不影响图片正常返回。
      }),
    )
  }

  return withCors(response, request, env)
}
