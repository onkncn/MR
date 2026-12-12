// Web Push 订阅端点行为测试（探针订阅用后删，保持 data 干净）
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
const fs = require('fs')
const path = require('path')
const BASE = process.env.MR_URL || 'https://127.0.0.1:6800'
const FILE = path.join(__dirname, '..', 'data', 'push-subscriptions.json')
let pass = 0, fail = 0
const ok = (m) => { pass++; console.log('  ✅ ' + m) }
const bad = (m, d) => { fail++; console.log('  ❌ ' + m + (d ? ': ' + d : '')) }
const post = (u, b) => fetch(BASE + u, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b),
}).then((r) => r.json())
const readList = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf-8')) } catch (e) { return [] } }

async function main() {
  const EP = 'https://push.selftest.invalid/ep-' + Date.now()
  const v = await (await fetch(BASE + '/api/push/vapid-public')).json()
  v && typeof v === 'object' ? ok('vapid-public 返回对象') : bad('vapid-public', JSON.stringify(v))

  let r = await post('/api/push/subscribe', { endpoint: EP, keys: { p256dh: 'x', auth: 'y' }, user: 'push测试' })
  r && r.ok ? ok('subscribe ok') : bad('subscribe', JSON.stringify(r))
  readList().some((x) => x.endpoint === EP) ? ok('订阅已落盘 push-subscriptions.json') : bad('落盘', FILE)

  await post('/api/push/subscribe', { endpoint: EP, keys: { p256dh: 'x', auth: 'y' }, user: 'push测试' })
  readList().filter((x) => x.endpoint === EP).length === 1 ? ok('重复订阅 upsert 幂等') : bad('幂等', '多条')

  const r400 = await fetch(BASE + '/api/push/subscribe', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  })
  r400.status === 400 ? ok('缺字段 → 400') : bad('400', String(r400.status))

  await post('/api/push/unsubscribe', { endpoint: EP })
  readList().some((x) => x.endpoint === EP) ? bad('unsubscribe', '仍存在') : ok('unsubscribe 已移除（探针清理 ✓）')

  console.log('\n📊 Push API: ' + pass + ' 通过, ' + fail + ' 失败, 共 ' + (pass + fail) + ' 项')
  process.exit(fail ? 1 : 0)
}
main().catch((e) => { console.error('异常:', e.message); process.exit(1) })
