import assert from 'node:assert/strict'
import test from 'node:test'
import { useMarket } from '../src/dashboard/use-market.js'
import { ApiError } from '../src/services/api.js'

const snapshot = { tradeDate: '2026-09-04', advancing: 42, indices: [] }

test('connection details retain individual failures and clear after valid responses recover', async () => {
  const client=makeClient()
  client.getDataStatus=async()=>{throw new ApiError('offline',{code:'NETWORK_ERROR'})}
  client.getStrategies=async()=>{throw new ApiError('denied',{status:403})}
  const state=useMarket(client);await state.initialise()
  assert.equal(state.interfaceStatus.value[0].code,'NETWORK_ERROR')
  assert.equal(state.interfaceStatus.value[1].state,'ready')
  assert.match(state.interfaceStatus.value[3].message,/访问被拒绝/)
  assert.equal(state.assetCatalog.value[0].symbol,'510300')
  client.getDataStatus=async()=>({status:'ready',assetCount:1,latestTradeDate:'2026-09-04'})
  client.getStrategies=async()=>({items:[{id:'ma_cross'}]})
  client.getMarketOverview=async()=>snapshot
  await state.initialise()
  assert.equal(state.connection.live,true)
  assert.equal(state.market.value.advancing,42)
  assert.equal(state.dataStatus.value.latestTradeDate,'2026-09-04')
  assert.ok(state.interfaceStatus.value.every(item=>item.state==='ready'&&!item.code))
})

test('malformed publication is a response error, not a fabricated network failure', async () => {
  const client=makeClient();client.getDataStatus=async()=>({status:'unknown'})
  const state=useMarket(client);await state.initialise()
  assert.equal(state.interfaceStatus.value[0].code,'INVALID_RESPONSE')
  assert.match(state.interfaceStatus.value[0].message,/格式/)
  assert.equal(state.connection.loading,false)
})

test('unloaded or failed strategy catalog never exposes placeholder strategies as available', async () => {
  const client = makeClient()
  client.getStrategies = async () => { throw Error('offline') }
  const state = useMarket(client)
  assert.deepEqual(state.strategies.value, [])
  assert.equal(state.dataStatus.value.assetCount, null)
  assert.equal(state.dataStatus.value.source, null)
  await state.initialise()
  assert.deepEqual(state.strategies.value, [])
  assert.equal(state.connection.live, false)
})
const makeClient = () => ({
  getDataStatus: async () => ({ status: 'stale', components: {
    history: { status: 'ready', message: 'complete' },
    overview: { status: 'failed', message: 'unavailable' }
  } }),
  listAssets: async () => ({ items: [{
    symbol: '510300', assetId: 'etf:SSE:510300', assetType: 'etf',
    exchange: 'SSE', name: '沪深300ETF', active: true
  }], total: 1, matchedTotal: 1, offset: 0, nextOffset: null, catalogVersion: 'a'.repeat(64) }),
  getMarketOverview: async () => { throw new Error('503') },
  getStrategies: async () => ({ items: [{ id: 'ma_cross' }] }),
  getStrategyRanking: async () => ({ items: [] })
})

test('overview outage is partial availability, with no fabricated metrics', async () => {
  const state = useMarket(makeClient())
  await state.initialise()
  assert.match(state.connection.message, /部分接口可用/)
  assert.doesNotMatch(state.connection.message, /待接入/)
  assert.equal(state.historyStatusText.value, '更新完成')
  assert.equal(state.overviewStatusText.value, '暂不可用')
  assert.equal(state.market.value.advancing, null)
  assert.match(state.marketNotice.value, /暂不可用/)
})

test('cached snapshot is explicitly labelled stale', async () => {
  const client = makeClient()
  client.getDataStatus = async () => ({ status: 'stale', components: {
    overview: { status: 'stale', message: 'cached' }
  } })
  client.getMarketOverview = async () => snapshot
  const state = useMarket(client)
  await state.initialise()
  assert.equal(state.market.value.advancing, 42)
  assert.match(state.marketNotice.value, /上次成功快照（2026-09-04）/)
  assert.match(state.connection.message, /需关注/)
})

test('recovery clears unavailable notice', async () => {
  const client = makeClient()
  const state = useMarket(client)
  await state.initialise()
  client.getMarketOverview = async () => snapshot
  client.getDataStatus = async () => ({ status: 'ready', components: {
    overview: { status: 'ready', message: 'complete' }
  } })
  await state.initialise()
  assert.equal(state.marketNotice.value, '')
  assert.equal(state.connection.message, '接口数据')
  assert.equal(state.market.value.advancing, 42)
})
test('startup does not compute a legacy or research ranking implicitly', async () => {
  const client = makeClient()
  client.getStrategyRanking = () => { throw Error('legacy ranking must not run at startup') }
  client.calculateStrategyRanking = () => { throw Error('research ranking requires an explicit action') }
  const state = useMarket(client)
  await state.initialise()
  assert.equal(state.connection.loading, false)
  assert.equal(state.historyStatusText.value, '更新完成')
  assert.match(state.marketNotice.value, /暂不可用/)
})

test('late responses from an earlier reload never overwrite current state', async () => {
  const client = makeClient()
  let finish
  client.getDataStatus = () => new Promise(resolve => { finish = resolve })
  const state = useMarket(client)
  const first = state.initialise()
  client.getDataStatus = async () => ({ status: 'ready' })
  await state.initialise()
  finish({ status: 'failed' })
  await first
  assert.equal(state.dataStatus.value.status, 'ready')
})

test('failed reload clears old ready status', async () => {
  const client = makeClient()
  client.getDataStatus = async () => ({ status: 'ready', assetCount: 327, dataContext: { dataVersion: 'old' } })
  const state = useMarket(client)
  await state.initialise()
  client.getDataStatus = async () => null
  await state.initialise()
  assert.equal(state.dataStatus.value.status, 'stale')
  assert.equal(state.dataStatus.value.dataContext, undefined)
  assert.equal(state.dataStatus.value.assetCount, null)
  assert.equal(state.connection.live, false)
})


test('partial publication exposes per-asset dates and clears them on failed reload', async () => {
  const client = makeClient()
  client.getDataStatus = async () => ({ status: 'stale', availability: {
    complete: false, readyCount: 326, assets: {
      '510300': { state: 'stale', lastTradeDate: '2026-09-04', suspended: false }
    }
  }, components: { overview: { status: 'stale' } } })
  client.getMarketOverview = async () => ({ ...snapshot, partial: true,
    coverage: { total: 300, priced: 299 }, suspended: 0, unavailable: 1 })
  const state = useMarket(client)
  await state.initialise()
  assert.match(state.marketNotice.value, /299\/300/)
  assert.doesNotMatch(state.marketNotice.value, /上次成功快照/)
  assert.equal(state.assetCatalog.value[0].availability.lastTradeDate, '2026-09-04')
  client.getDataStatus = async () => { throw Error('503') }
  await state.initialise()
  assert.equal(state.assetCatalog.value[0].availability, undefined)
})
