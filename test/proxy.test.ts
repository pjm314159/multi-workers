import { describe, expect, it } from 'vitest'
import {
  ConfigError,
  DEFAULT_CACHE_CONTROL,
  handleRequest,
  parseBackends,
  type BackendConfig,
  type CacheLike,
  type Env,
  type ExecutionContextLike,
} from '../src/proxy'

const BACKENDS = JSON.stringify([
  {
    prefix: 'a',
    accountId: 'acc-a',
    bucket: 'bucket-a',
    accessKeyId: 'AK-A',
    secretAccessKey: 'SK-A',
  },
  {
    prefix: 'b',
    accountId: 'acc-b',
    bucket: 'bucket-b',
    accessKeyId: 'AK-B',
    secretAccessKey: 'SK-B',
  },
])

const ENV: Env = {
  OSS_BACKENDS: BACKENDS,
  ALLOWED_ORIGINS: 'https://app.example.com,http://localhost:3000',
  CACHE_CONTROL: DEFAULT_CACHE_CONTROL,
  ALLOWED_KEY_PREFIX: 'images/local/',
}

const ORIGIN = 'https://app.example.com'

class MemoryCache implements CacheLike {
  readonly store = new Map<string, Response>()

  match(request: Request): Promise<Response | undefined> {
    return Promise.resolve(this.store.get(request.url)?.clone())
  }

  put(request: Request, response: Response): Promise<void> {
    this.store.set(request.url, response.clone())
    return Promise.resolve()
  }
}

interface UpstreamCall {
  url: string
  method: string
  headers: Headers
  backend: BackendConfig
}

function createUpstream(handler?: (call: UpstreamCall) => Response | Promise<Response>) {
  const calls: UpstreamCall[] = []
  const upstreamFetch = (
    url: string,
    init: RequestInit,
    backend: BackendConfig,
  ): Promise<Response> => {
    const call: UpstreamCall = {
      url,
      method: String(init.method || 'GET'),
      headers: new Headers(init.headers),
      backend,
    }
    calls.push(call)
    return Promise.resolve().then(() =>
      handler
        ? handler(call)
        : new Response('img-bytes', {
            status: 200,
            headers: {
              'content-type': 'image/png',
              'content-length': '9',
              etag: '"etag-1"',
              'cache-control': DEFAULT_CACHE_CONTROL,
            },
          }),
    )
  }
  return { calls, upstreamFetch }
}

function makeRangeRequest(): Request {
  return new Request('https://img.example.com/a/images/local/a.png', {
    headers: { Range: 'bytes=0-3' },
  })
}

function createContext() {
  const pending: Promise<unknown>[] = []
  const ctx: ExecutionContextLike = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise)
    },
  }
  return {
    ctx,
    async flush() {
      await Promise.all(pending.splice(0))
    },
  }
}

describe('parseBackends', () => {
  it('解析路由并推导 R2 endpoint 与默认 key 前缀', () => {
    const backends = parseBackends(BACKENDS)
    expect(backends).toHaveLength(2)
    expect(backends[0]).toMatchObject({
      prefix: 'a',
      bucket: 'bucket-a',
      endpoint: 'https://acc-a.r2.cloudflarestorage.com',
      keyPrefix: 'images/local/',
    })
  })

  it('支持自定义 keyPrefix 与嵌套 prefix 排序', () => {
    const backends = parseBackends(
      JSON.stringify([
        {
          prefix: 'r2/a',
          endpoint: 'https://custom.example.com/',
          bucket: 'bucket-a',
          accessKeyId: 'ak',
          secretAccessKey: 'sk',
          keyPrefix: '/custom/',
        },
        {
          prefix: 'r2',
          accountId: 'acc',
          bucket: 'bucket-b',
          accessKeyId: 'ak',
          secretAccessKey: 'sk',
        },
      ]),
    )
    expect(backends[0]).toMatchObject({
      prefix: 'r2/a',
      endpoint: 'https://custom.example.com',
      keyPrefix: 'custom/',
    })
    expect(backends[1].keyPrefix).toBe('images/local/')
  })

  it.each([
    ['missing', undefined],
    ['bad json', 'not-json'],
    ['empty array', '[]'],
    [
      'duplicate prefix',
      JSON.stringify([
        { prefix: 'a', accountId: 'acc', bucket: 'b1', accessKeyId: 'ak', secretAccessKey: 'sk' },
        { prefix: 'a', accountId: 'acc', bucket: 'b2', accessKeyId: 'ak', secretAccessKey: 'sk' },
      ]),
    ],
    [
      'http endpoint',
      JSON.stringify([
        {
          prefix: 'a',
          endpoint: 'http://acc.r2.cloudflarestorage.com',
          bucket: 'b1',
          accessKeyId: 'ak',
          secretAccessKey: 'sk',
        },
      ]),
    ],
    ['missing credentials', JSON.stringify([{ prefix: 'a', accountId: 'acc', bucket: 'b1' }])],
  ])('配置非法时抛错：%s', (_name, raw) => {
    expect(() => parseBackends(raw as string | undefined)).toThrow(ConfigError)
  })
})

describe('请求路由与对象路径', () => {
  it('A 路由映射到 bucket-a，并避免中文/空格路径重复编码', async () => {
    const { calls, upstreamFetch } = createUpstream()
    const { ctx, flush } = createContext()
    const cache = new MemoryCache()

    const response = await handleRequest(
      new Request(
        'https://img.example.com/a/images/local/%E4%B8%AD%E6%96%87%20A/%E5%B0%81%E9%9D%A2.png?x=1',
        { headers: { Origin: ORIGIN } },
      ),
      ENV,
      ctx,
      { cache, upstreamFetch },
    )
    await flush()

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(
      'https://acc-a.r2.cloudflarestorage.com/bucket-a/images/local/%E4%B8%AD%E6%96%87%20A/%E5%B0%81%E9%9D%A2.png',
    )
    expect(calls[0].url).not.toContain('%25')
    expect(calls[0].method).toBe('GET')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(response.headers.get('etag')).toBe('"etag-1"')
    expect(response.headers.get('x-edge-cache')).toBe('MISS')
    expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    expect(response.headers.get('vary')).toContain('Origin')
    expect(await response.text()).toBe('img-bytes')
  })

  it('B 路由映射到 bucket-b', async () => {
    const { calls, upstreamFetch } = createUpstream()
    const { ctx } = createContext()
    const response = await handleRequest(
      new Request('https://img.example.com/b/images/local/cover.png'),
      ENV,
      ctx,
      { cache: new MemoryCache(), upstreamFetch },
    )
    expect(response.status).toBe(200)
    expect(calls[0].url).toBe(
      'https://acc-b.r2.cloudflarestorage.com/bucket-b/images/local/cover.png',
    )
    expect(calls[0].backend.bucket).toBe('bucket-b')
  })

  it('拒绝未匹配前缀、越界 key 前缀、非法路径', async () => {
    const { calls, upstreamFetch } = createUpstream()
    const { ctx } = createContext()
    const run = (path: string) =>
      handleRequest(new Request(`https://img.example.com${path}`), ENV, ctx, {
        cache: new MemoryCache(),
        upstreamFetch,
      })

    expect((await run('/c/images/local/a.png')).status).toBe(404)
    expect((await run('/a/audio/a.mp3')).status).toBe(404)
    expect((await run('/a/images/local/a.png/')).status).toBe(404)
    expect((await run('/a/images/local/%E0%A4%A/bad.png')).status).toBe(400)
    expect((await run('/a/images/local/%2e%2e/a.png')).status).toBe(404)
    expect(calls).toHaveLength(0)
  })

  it('只允许 GET / HEAD / OPTIONS', async () => {
    const { calls, upstreamFetch } = createUpstream()
    const { ctx } = createContext()
    const response = await handleRequest(
      new Request('https://img.example.com/a/images/local/a.png', {
        method: 'POST',
      }),
      ENV,
      ctx,
      { cache: new MemoryCache(), upstreamFetch },
    )
    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('GET, HEAD, OPTIONS')
    expect(calls).toHaveLength(0)
  })

  it('配置缺失时返回 500 且不访问上游', async () => {
    const { calls, upstreamFetch } = createUpstream()
    const { ctx } = createContext()
    const response = await handleRequest(
      new Request('https://img.example.com/a/images/local/a.png'),
      { ...ENV, OSS_BACKENDS: undefined },
      ctx,
      { cache: new MemoryCache(), upstreamFetch },
    )
    expect(response.status).toBe(500)
    expect(await response.text()).not.toContain('AK-')
    expect(calls).toHaveLength(0)
  })
})

describe('Cache API 缓存', () => {
  it('GET 首次 MISS 并缓存，二次 HIT 不再访问上游且 CORS 按请求源生成', async () => {
    const { calls, upstreamFetch } = createUpstream()
    const { ctx, flush } = createContext()
    const cache = new MemoryCache()
    const url = 'https://img.example.com/a/images/local/a.png'

    const first = await handleRequest(new Request(url), ENV, ctx, {
      cache,
      upstreamFetch,
    })
    await flush()
    expect(first.headers.get('x-edge-cache')).toBe('MISS')
    expect(await first.text()).toBe('img-bytes')
    expect(cache.store.size).toBe(1)
    expect(calls).toHaveLength(1)

    const second = await handleRequest(
      new Request(url, { headers: { Origin: ORIGIN } }),
      ENV,
      ctx,
      { cache, upstreamFetch },
    )
    expect(second.status).toBe(200)
    expect(second.headers.get('x-edge-cache')).toBe('HIT')
    expect(second.headers.get('etag')).toBe('"etag-1"')
    expect(second.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    expect(await second.text()).toBe('img-bytes')
    expect(calls).toHaveLength(1)
  })

  it('HEAD 命中 GET 缓存时不访问上游并返回空 body', async () => {
    const { calls, upstreamFetch } = createUpstream()
    const { ctx, flush } = createContext()
    const cache = new MemoryCache()
    const url = 'https://img.example.com/a/images/local/a.png'

    await handleRequest(new Request(url), ENV, ctx, { cache, upstreamFetch })
    await flush()

    const head = await handleRequest(new Request(url, { method: 'HEAD' }), ENV, ctx, {
      cache,
      upstreamFetch,
    })
    expect(head.status).toBe(200)
    expect(head.headers.get('x-edge-cache')).toBe('HIT')
    expect(head.headers.get('content-length')).toBe('9')
    expect(await head.text()).toBe('')
    expect(calls).toHaveLength(1)
  })

  it('HEAD 未命中走上游 HEAD，且不会把 HEAD 结果写入 GET 缓存', async () => {
    const { calls, upstreamFetch } = createUpstream((call) => {
      if (call.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'content-type': 'image/png',
            'content-length': '9',
            etag: '"etag-1"',
          },
        })
      }
      return new Response('img-bytes', {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': '9' },
      })
    })
    const { ctx, flush } = createContext()
    const cache = new MemoryCache()
    const url = 'https://img.example.com/a/images/local/a.png'

    const head = await handleRequest(new Request(url, { method: 'HEAD' }), ENV, ctx, {
      cache,
      upstreamFetch,
    })
    await flush()
    expect(head.status).toBe(200)
    expect(head.headers.get('x-edge-cache')).toBe('BYPASS')
    expect(await head.text()).toBe('')
    expect(calls[0].method).toBe('HEAD')
    expect(cache.store.size).toBe(0)

    await handleRequest(new Request(url), ENV, ctx, { cache, upstreamFetch })
    await flush()
    expect(calls).toHaveLength(2)
    expect(calls[1].method).toBe('GET')
  })

  it('Range 请求透传上游 206，不读也不写缓存', async () => {
    const { calls, upstreamFetch } = createUpstream(
      () =>
        new Response('img-', {
          status: 206,
          headers: {
            'content-type': 'image/png',
            'content-range': 'bytes 0-3/9',
            'content-length': '4',
          },
        }),
    )
    const { ctx, flush } = createContext()
    const cache = new MemoryCache()

    const response = await handleRequest(makeRangeRequest(), ENV, ctx, {
      cache,
      upstreamFetch,
    })
    await flush()
    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe('bytes 0-3/9')
    expect(response.headers.get('x-edge-cache')).toBe('BYPASS')
    expect(calls[0].headers.get('range')).toBe('bytes=0-3')
    expect(cache.store.size).toBe(0)

    await handleRequest(makeRangeRequest(), ENV, ctx, { cache, upstreamFetch })
    expect(calls).toHaveLength(2)
  })

  it('条件请求透传 304，不缓存', async () => {
    const { calls, upstreamFetch } = createUpstream(
      () => new Response(null, { status: 304, headers: { etag: '"etag-1"' } }),
    )
    const { ctx, flush } = createContext()
    const cache = new MemoryCache()
    const response = await handleRequest(
      new Request('https://img.example.com/a/images/local/a.png', {
        headers: { 'If-None-Match': '"etag-1"' },
      }),
      ENV,
      ctx,
      { cache, upstreamFetch },
    )
    await flush()
    expect(response.status).toBe(304)
    expect(response.headers.get('etag')).toBe('"etag-1"')
    expect(response.headers.get('x-edge-cache')).toBe('BYPASS')
    expect(await response.text()).toBe('')
    expect(calls[0].headers.get('if-none-match')).toBe('"etag-1"')
    expect(cache.store.size).toBe(0)
  })

  it('404 和上游错误不进入缓存', async () => {
    const { calls, upstreamFetch } = createUpstream((call) =>
      call.url.includes('missing')
        ? new Response('no', { status: 404 })
        : new Response('denied', { status: 403 }),
    )
    const { ctx, flush } = createContext()
    const cache = new MemoryCache()
    const url = 'https://img.example.com/a/images/local/missing.png'

    const first = await handleRequest(new Request(url), ENV, ctx, {
      cache,
      upstreamFetch,
    })
    await flush()
    const second = await handleRequest(new Request(url), ENV, ctx, {
      cache,
      upstreamFetch,
    })
    await flush()
    expect(first.status).toBe(404)
    expect(second.status).toBe(404)
    expect(cache.store.size).toBe(0)
    expect(calls).toHaveLength(2)

    const denied = await handleRequest(
      new Request('https://img.example.com/a/images/local/denied.png'),
      ENV,
      ctx,
      { cache, upstreamFetch },
    )
    expect(denied.status).toBe(502)
    expect(await denied.text()).toBe('Bad Gateway')
  })

  it('上游抛错返回 502', async () => {
    const { ctx } = createContext()
    const response = await handleRequest(
      new Request('https://img.example.com/a/images/local/a.png'),
      ENV,
      ctx,
      {
        cache: new MemoryCache(),
        upstreamFetch: () => Promise.reject(new Error('network down')),
      },
    )
    expect(response.status).toBe(502)
  })

  it('CACHE_CONTROL=no-store 时禁用缓存', async () => {
    const { calls, upstreamFetch } = createUpstream()
    const { ctx, flush } = createContext()
    const cache = new MemoryCache()
    const env = { ...ENV, CACHE_CONTROL: 'no-store' }
    const url = 'https://img.example.com/a/images/local/a.png'

    const first = await handleRequest(new Request(url), env, ctx, {
      cache,
      upstreamFetch,
    })
    await flush()
    const second = await handleRequest(new Request(url), env, ctx, {
      cache,
      upstreamFetch,
    })
    await flush()
    expect(first.headers.get('cache-control')).toBe('no-store')
    expect(second.headers.get('cache-control')).toBe('no-store')
    expect(cache.store.size).toBe(0)
    expect(calls).toHaveLength(2)
  })
})

describe('CORS', () => {
  it('OPTIONS 预检返回 204 与允许的源/方法/头', async () => {
    const { ctx } = createContext()
    const response = await handleRequest(
      new Request('https://img.example.com/a/images/local/a.png', {
        method: 'OPTIONS',
        headers: {
          Origin: ORIGIN,
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'range, if-none-match',
        },
      }),
      ENV,
      ctx,
    )
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    expect(response.headers.get('access-control-allow-methods')).toBe('GET, HEAD, OPTIONS')
    expect(response.headers.get('access-control-allow-headers')).toBe('range, if-none-match')
    expect(response.headers.get('access-control-max-age')).toBe('86400')
  })

  it('未允许的 Origin 不返回 ACAO，GET 仍可公开访问', async () => {
    const { upstreamFetch } = createUpstream()
    const { ctx } = createContext()
    const cache = new MemoryCache()
    const origin = 'https://evil.example.com'
    const options = await handleRequest(
      new Request('https://img.example.com/a/images/local/a.png', {
        method: 'OPTIONS',
        headers: { Origin: origin },
      }),
      ENV,
      ctx,
      { cache, upstreamFetch },
    )
    expect(options.status).toBe(204)
    expect(options.headers.get('access-control-allow-origin')).toBeNull()

    const get = await handleRequest(
      new Request('https://img.example.com/a/images/local/a.png', {
        headers: { Origin: origin },
      }),
      ENV,
      ctx,
      { cache, upstreamFetch },
    )
    expect(get.status).toBe(200)
    expect(get.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('ALLOWED_ORIGINS=* 时返回通配源', async () => {
    const { upstreamFetch } = createUpstream()
    const { ctx } = createContext()
    const response = await handleRequest(
      new Request('https://img.example.com/a/images/local/a.png', {
        headers: { Origin: 'https://any.example.com' },
      }),
      { ...ENV, ALLOWED_ORIGINS: '*' },
      ctx,
      { cache: new MemoryCache(), upstreamFetch },
    )
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
    expect(response.headers.get('vary')).toBeNull()
  })
})
