/**
 * 天气查询（Open-Meteo，免 API Key）
 *
 * 地理编码支持中英文地名；当前天气 + 未来 1~7 天预报。
 * fetchImpl 可注入，便于离线冒烟。
 */

const WMO_CODES = {
  0: '☀️ 晴天', 1: '🌤 基本晴朗', 2: '⛅ 局部多云', 3: '☁️ 阴天',
  45: '🌫 雾', 48: '🌫 冻雾',
  51: '🌦 小毛毛雨', 53: '🌦 中毛毛雨', 55: '🌧 大毛毛雨',
  56: '🌨 冻毛毛雨（小）', 57: '🌨 冻毛毛雨（大）',
  61: '🌧 小雨', 63: '🌧 中雨', 65: '🌧 大雨',
  66: '🌨 冻雨（小）', 67: '🌨 冻雨（大）',
  71: '❄️ 小雪', 73: '❄️ 中雪', 75: '❄️ 大雪', 77: '🌨 冰粒',
  80: '🌦 小阵雨', 81: '🌧 中阵雨', 82: '⛈ 大阵雨',
  85: '🌨 小阵雪', 86: '🌨 大阵雪',
  95: '⛈ 雷雨', 96: '⛈ 雷雨夹小冰雹', 99: '⛈ 雷雨夹大冰雹',
}

const WIND_DIR = ['北', '北偏东', '东北', '东偏北', '东', '东偏南', '东南', '南偏东',
  '南', '南偏西', '西南', '西偏南', '西', '西偏北', '西北', '北偏西']

function windDirName(deg) {
  const n = Number(deg)
  if (!Number.isFinite(n)) return ''
  return WIND_DIR[Math.round(n / 22.5) % 16] + '风'
}

export async function queryWeather({ location, days = 1, fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const place = String(location || '').trim()
  if (!place) throw new Error('缺少 location（地点），例如：北京、上海、Tokyo')
  const forecastDays = Math.max(1, Math.min(7, Math.floor(Number(days) || 1)))

  const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(place)}&count=1&language=zh&format=json`
  const geoRes = await fetchImpl(geoUrl, { signal: AbortSignal.timeout(timeoutMs) })
  if (!geoRes.ok) throw new Error(`地理编码失败：HTTP ${geoRes.status}`)
  const geoData = await geoRes.json()
  const loc = geoData.results?.[0]
  if (!loc) throw new Error(`未找到「${place}」，请检查地名是否正确`)

  const params = new URLSearchParams({
    latitude: String(loc.latitude),
    longitude: String(loc.longitude),
    current: [
      'temperature_2m', 'relative_humidity_2m', 'apparent_temperature',
      'weather_code', 'wind_speed_10m', 'wind_direction_10m',
      'surface_pressure', 'visibility', 'precipitation', 'cloud_cover',
    ].join(','),
    daily: 'temperature_2m_max,temperature_2m_min,sunrise,sunset,precipitation_probability_max,weather_code',
    wind_speed_unit: 'kmh',
    timezone: loc.timezone || 'auto',
    forecast_days: String(forecastDays),
  })
  const wRes = await fetchImpl(`https://api.open-meteo.com/v1/forecast?${params}`, { signal: AbortSignal.timeout(timeoutMs) })
  if (!wRes.ok) throw new Error(`天气查询失败：HTTP ${wRes.status}`)
  const w = await wRes.json()
  const c = w.current || {}
  const d = w.daily || {}

  const desc = WMO_CODES[c.weather_code] ?? `代码 ${c.weather_code}`
  const locationStr = [loc.name, loc.admin1, loc.country].filter(Boolean).join(', ')
  const sunrise = d.sunrise?.[0]?.slice(11) || '-'
  const sunset = d.sunset?.[0]?.slice(11) || '-'
  const maxTemp = d.temperature_2m_max?.[0] ?? '-'
  const minTemp = d.temperature_2m_min?.[0] ?? '-'

  let forecastLines = ''
  if (forecastDays > 1 && Array.isArray(d.time)) {
    forecastLines = d.time.slice(1).map((dateStr, i) => {
      const idx = i + 1
      const wc = d.weather_code?.[idx]
      const wDesc = WMO_CODES[wc] ?? `代码 ${wc}`
      const tMin = d.temperature_2m_min?.[idx] ?? '-'
      const tMax = d.temperature_2m_max?.[idx] ?? '-'
      const rainProb = d.precipitation_probability_max?.[idx]
      const probStr = rainProb != null ? `，降水概率${rainProb}%` : ''
      return `${dateStr}：${wDesc}，${tMin}°C ～ ${tMax}°C${probStr}`
    }).join('\n')
  }
  const forecastPart = forecastLines ? `\n\n📅 未来预报\n${forecastLines}` : ''

  const visibilityKm = Number.isFinite(Number(c.visibility)) ? (Number(c.visibility) / 1000).toFixed(1) : '-'
  return `📍 ${locationStr} 实时天气

${desc}
🌡  当前气温：${c.temperature_2m}°C（体感 ${c.apparent_temperature}°C）
📊  今日温度：${minTemp}°C ～ ${maxTemp}°C
💧  相对湿度：${c.relative_humidity_2m}%
🌧  降水量：${c.precipitation} mm
☁️  云量：${c.cloud_cover}%
🌬  风速风向：${windDirName(c.wind_direction_10m)} ${c.wind_speed_10m} km/h
👁  能见度：${visibilityKm} km
🔵  气压：${c.surface_pressure} hPa
🌅  日出 / 日落：${sunrise} / ${sunset}${forecastPart}`.trim()
}

export { WMO_CODES, windDirName }
