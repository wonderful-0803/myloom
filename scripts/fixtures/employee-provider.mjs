/** Test-child preload only. These four Feishu replies are synthetic; every other network request is restricted to loopback. */
const request = globalThis.fetch
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.hostname === '127.0.0.1') return request(input, init)
  if (url.origin !== 'https://open.feishu.cn') throw Error('Unexpected fixture network operation')
  const fields = JSON.parse(init.body || '{}')
  const token = new Headers(init.headers).get('authorization')?.slice(7)
  const ok = data => Response.json({ code: 0, ...data })
  switch (url.pathname) {
    case '/open-apis/auth/v3/tenant_access_token/internal': return ok({tenant_access_token:fields.app_id})
    case '/open-apis/bot/v3/info': return ok({bot:{open_id:'ou_bot'+token.slice(4),app_name:'Synthetic '+token}})
    case '/open-apis/authen/v2/oauth/token': return ok({access_token:fields.client_id + '/' + fields.code,expires_in:3600})
    case '/open-apis/authen/v1/user_info': {
      const [app, user] = token.split('/')
      return ok({data:{open_id:'ou_'+app.slice(4)+user,union_id:'on_'+user,tenant_key:'synthetic-tenant'}})
    }
    default: throw Error('Unexpected fixture operation')
  }
}
