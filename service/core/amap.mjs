/**
 * 高德地图（Web 服务 API）
 *
 * 配置来源：每用户工具配置 data/users/<uid>/app/tools.json 的 amap（settings 页可配 / action=setup 保存），
 * 或环境变量 POLARIS_AMAP_KEY / POLARIS_AMAP_PRIVATE_KEY。
 * action：regeo / poi / route / traffic / weather / setup
 */
import crypto from 'node:crypto'
import { getToolConfig, getToolSecrets, setToolSecret } from './tool-settings.mjs'

const BASE = 'https://restapi.amap.com/v3'

export function resolveAmapConfig(dataDir, userId, env = process.env) {
  const cfg = { ...getToolConfig(dataDir, userId, 'amap'), ...getToolSecrets(dataDir, userId, 'amap') }
  const key = String(cfg.key || '').trim() || String(env.POLARIS_AMAP_KEY || '').trim()
  if (!key) return null
  return {
    key,
    privateKey: String(cfg.privateKey || '').trim() || String(env.POLARIS_AMAP_PRIVATE_KEY || '').trim(),
  }
}

function buildQuery(cfg, params) {
  const all = { ...params, key: cfg.key }
  for (const k of Object.keys(all)) {
    if (all[k] === undefined || all[k] === null || all[k] === '') delete all[k]
  }
  const sorted = Object.keys(all).sort()
  if (cfg.privateKey) {
    const signStr = sorted.map((k) => `${k}=${all[k]}`).join('&') + cfg.privateKey
    const sig = crypto.createHash('md5').update(signStr).digest('hex')
    return sorted.map((k) => `${k}=${encodeURIComponent(all[k])}`).join('&') + `&sig=${sig}`
  }
  return sorted.map((k) => `${k}=${encodeURIComponent(all[k])}`).join('&')
}

function requireLocation(args) {
  if (typeof args.lat !== 'number' || typeof args.lon !== 'number') {
    throw new Error('需要 lat（纬度）和 lon（经度）参数')
  }
  return `${args.lon},${args.lat}`
}

export async function handleAmap({ dataDir, userId, args = {}, fetchImpl = fetch } = {}) {
  const action = String(args.action || '')
  if (action === 'setup') {
    const key = String(args.key || '').trim()
    if (!key) throw new Error('缺少 key：请提供高德开放平台「Web服务」类型的 Key')
    setToolSecret(dataDir, userId, 'amap', 'key', key)
    const privateKey = String(args.privateKey || '').trim()
    if (privateKey) setToolSecret(dataDir, userId, 'amap', 'privateKey', privateKey)
    return '✅ 高德配置已保存。可以试 action=regeo 传一个坐标验证。'
  }

  const cfg = resolveAmapConfig(dataDir, userId)
  if (!cfg) {
    throw new Error('高德 key 未配置：请提供你的高德开放平台「Web服务」Key（lbs.amap.com 注册 → 创建应用 → 添加 Key，服务平台选 Web服务），在设置页的工具配置里填写，或调用本工具 action=setup 传 key 配置')
  }

  async function amapGet(apiPath, params) {
    const url = `${BASE}${apiPath}?${buildQuery(cfg, params)}`
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(15000) })
    const data = await res.json()
    if (String(data.status) !== '1') {
      throw new Error(`高德接口返回错误：${data.info || 'unknown'}（${data.infocode || '?'}）`)
    }
    return data
  }

  async function resolvePoint(input, fallbackLon, fallbackLat) {
    if ((input == null || String(input).trim() === '') && fallbackLon != null && fallbackLat != null) {
      return `${fallbackLon},${fallbackLat}`
    }
    if (input == null || String(input).trim() === '') throw new Error('缺少起点或终点')
    const value = String(input).trim()
    if (/^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(value)) {
      const parts = value.split(',')
      return `${parts[0].trim()},${parts[1].trim()}`
    }
    const geo = await amapGet('/geocode/geo', { address: value })
    const first = Array.isArray(geo.geocodes) ? geo.geocodes[0] : null
    if (!first || !first.location) throw new Error(`找不到地点：${value}`)
    return first.location
  }

  async function doRegeo() {
    const location = requireLocation(args)
    const data = await amapGet('/geocode/regeo', { location, extensions: 'base' })
    const regeo = data.regeocode
    if (!regeo) return '未找到该坐标对应的地址'
    const ac = regeo.addressComponent || {}
    const lines = [`地址：${regeo.formatted_address || '未知'}`]
    const region = [ac.province, ac.city, ac.district, ac.township].filter(Boolean).join('')
    if (region) lines.push(`行政区：${region}`)
    if (ac.adcode) lines.push(`adcode：${ac.adcode}`)
    if (Array.isArray(ac.poi) && ac.poi.length) {
      lines.push('附近：' + ac.poi.slice(0, 3).map((p) => p.name).filter(Boolean).join('、'))
    }
    return lines.join('\n')
  }

  async function doPoi() {
    const location = requireLocation(args)
    const radius = args.radius || 2000
    const params = {
      location,
      keywords: args.keywords || '',
      radius: String(radius),
      offset: '20',
      page: '1',
      extensions: 'base',
    }
    if (args.type) params.types = args.type
    const data = await amapGet('/place/around', params)
    const pois = Array.isArray(data.pois) ? data.pois : []
    if (!pois.length) return `附近 ${radius} 米内没有找到「${args.keywords || '相关'}」的结果`
    const lines = [`附近「${args.keywords || '全部'}」共 ${pois.length} 条（半径 ${radius} 米）：`]
    for (const p of pois) {
      const typeName = String(p.type || '').split(';').filter(Boolean).pop() || ''
      const segments = [p.name || '未命名']
      if (p.distance) segments.push(`${p.distance}m`)
      if (typeName) segments.push(typeName)
      if (p.address && typeof p.address === 'string') segments.push(p.address)
      const rating = p.biz_ext && p.biz_ext.rating
      if (rating && rating !== '[]') segments.push(`评分${rating}`)
      lines.push('- ' + segments.join(' | '))
    }
    return lines.join('\n')
  }

  async function doRoute() {
    const origin = await resolvePoint(args.origin, args.lon, args.lat)
    const destination = await resolvePoint(args.destination, null, null)
    const mode = args.mode || 'driving'

    if (mode === 'transit') {
      const data = await amapGet('/direction/transit/integrated', {
        origin,
        destination,
        city: args.city || '',
      })
      const transits = Array.isArray(data.route && data.route.transits) ? data.route.transits : []
      if (!transits.length) return '没有找到公共交通方案'
      const lines = [`公交方案（${transits.length} 条）：`]
      transits.slice(0, 3).forEach((item, index) => {
        const duration = item.duration ? `${Math.round(Number(item.duration) / 60)}分钟` : ''
        const cost = item.cost ? `￥${item.cost}` : ''
        const segments = (item.segments || []).map((seg) => {
          const walk = seg.walking ? `步行${seg.walking.distance}米` : ''
          const bus = seg.bus && seg.bus.buslines && seg.bus.buslines[0]
            ? `${seg.bus.buslines[0].name || ''}(${seg.bus.buslines[0].departure_stop ? seg.bus.buslines[0].departure_stop.name : ''}上)`
            : ''
          return [walk, bus].filter(Boolean).join('→')
        })
        lines.push(`方案${index + 1}：${duration} ${cost}`.trim())
        lines.push(`  ${segments.filter(Boolean).join(' / ')}`)
      })
      return lines.join('\n')
    }

    let apiPath
    let params
    if (mode === 'walking') {
      apiPath = '/direction/walking'
      params = { origin, destination }
    } else if (mode === 'riding') {
      apiPath = '/direction/bicycling'
      params = { origin, destination }
    } else {
      apiPath = '/direction/driving'
      params = { origin, destination, extensions: 'base' }
    }
    const data = await amapGet(apiPath, params)
    const pathInfo = Array.isArray(data.route && data.route.paths) ? data.route.paths[0] : null
    if (!pathInfo) return '没有找到路线'
    const km = (Number(pathInfo.distance || 0) / 1000).toFixed(1)
    const minutes = Math.round(Number(pathInfo.duration || 0) / 60)
    const steps = (pathInfo.steps || []).map((s) => s.instruction).filter(Boolean)
    const lines = [`路线：${km} 公里，约 ${minutes} 分钟`]
    steps.slice(0, 12).forEach((step, index) => lines.push(`${index + 1}. ${step}`))
    return lines.join('\n')
  }

  async function doTraffic() {
    const location = requireLocation(args)
    const radius = args.radius || 1000
    const data = await amapGet('/traffic/status/circle', { location, radius: String(radius) })
    const info = data.trafficinfo
    if (!info) return '暂无路况数据'
    const evaluation = info.evaluation || {}
    const lines = [`区域路况：${evaluation.status || '未知'}${evaluation.description ? '，' + evaluation.description : ''}`]
    if (evaluation.expedite || evaluation.congested) {
      lines.push(`畅通 ${evaluation.expedite || '?'}，缓行 ${evaluation.congested || '?'}，拥堵 ${evaluation.blocked || '?'}`)
    }
    const roads = Array.isArray(info.roads) ? info.roads : []
    const statusMap = { 0: '未知', 1: '畅通', 2: '缓行', 3: '拥堵', 4: '严重拥堵' }
    for (const road of roads.slice(0, 10)) {
      lines.push(`- ${road.name || '未命名道路'}：${statusMap[String(road.status)] || '未知'}${road.speed ? '（' + road.speed + ' km/h）' : ''}`)
    }
    return lines.join('\n')
  }

  async function doWeather() {
    let city = args.city
    if (!city) {
      if (typeof args.lat !== 'number' || typeof args.lon !== 'number') throw new Error('weather 需要 city 或 lat/lon')
      const regeo = await amapGet('/geocode/regeo', { location: `${args.lon},${args.lat}`, extensions: 'base' })
      city = regeo.regeocode && regeo.regeocode.addressComponent ? regeo.regeocode.addressComponent.adcode : null
      if (!city) throw new Error('无法从坐标反查城市编码')
    } else if (!/^\d{6}$/.test(String(city))) {
      const geo = await amapGet('/geocode/geo', { address: String(city) })
      const first = Array.isArray(geo.geocodes) ? geo.geocodes[0] : null
      city = first ? first.adcode : null
      if (!city) throw new Error(`找不到城市：${args.city}`)
    }
    const extensions = args.extensions || 'base'
    const data = await amapGet('/weather/weatherInfo', { city, extensions })
    if (extensions === 'all') {
      const forecast = Array.isArray(data.forecasts) ? data.forecasts[0] : null
      if (!forecast) return '暂无天气预报数据'
      const lines = [`${forecast.city} 天气预报：`]
      for (const cast of forecast.casts || []) {
        lines.push(`${cast.date}（${cast.week || ''}）${cast.dayweather || ''}/${cast.nightweather || ''}，${cast.nighttemp || '?'}~${cast.daytemp || '?'}°C，${cast.daywind || ''}风${cast.daypower || ''}级`)
      }
      return lines.join('\n')
    }
    const live = Array.isArray(data.lives) ? data.lives[0] : null
    if (!live) return '暂无实时天气数据'
    return `${live.city} 实时天气：${live.weather || '未知'}，${live.temperature || '?'}°C，湿度 ${live.humidity || '?'}%，${live.winddirection || ''}风 ${live.windpower || '?'} 级（${live.reporttime || ''}）`
  }

  switch (action) {
    case 'regeo': return doRegeo()
    case 'poi': return doPoi()
    case 'route': return doRoute()
    case 'traffic': return doTraffic()
    case 'weather': return doWeather()
    default: throw new Error(`未知 action：${action || '（空）'}；可用：setup / regeo / poi / route / traffic / weather`)
  }
}
