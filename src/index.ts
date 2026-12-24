import { handleRequest, type Env, type ExecutionContextLike } from './proxy'

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
    return handleRequest(request, env, ctx)
  },
}

export { handleRequest, parseBackends } from './proxy'
export type { BackendConfig, Env, ExecutionContextLike } from './proxy'
