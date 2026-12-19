// Versioned, secret-free Lenny Pi adapter fixture used by hermetic v0.2.5 tests.
// It intentionally preserves the exact public structure/anchors of the upstream
// adapter while containing no host-specific paths, accounts, or credentials.
import fs from 'node:fs'
import { join } from 'node:path'

const HOME = process.env.HOME || '/tmp'
const LENNY = process.env.LENNY_HOME || join(HOME, '.local', 'share', 'lenny')
const GATEWAY = process.env.LENNY_GATEWAY || 'http://127.0.0.1:3425/v1'
const CACHE = join(process.env.PI_CODING_AGENT_DIR || join(HOME, '.pi', 'agent'), 'lenny-models.json')
export const SOURCES = new Set(['factory', 'cursor', 'devin', 'warp', 'grok', 'chatgpt-web'])

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}
function writeJson(file, value) {
  fs.mkdirSync(join(file, '..'), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value))
}
function gatewayKey() {
  const catalog = readJson(join(LENNY, 'unified-catalog.json'), {})
  return (catalog.customModels || []).find(m => m.apiKey)?.apiKey
}

const EXTENDED_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
function toPiLevel(level) {
  const raw = String(level || '').toLowerCase()
  if (raw === 'none' || raw === 'off') return 'off'
  if (raw === 'auto' || raw === 'default') return 'medium'
  return EXTENDED_LEVELS.includes(raw) ? raw : 'medium'
}
function makeThinkingLevelMap(levels) {
  return Object.fromEntries(levels.map(level => [level, level]))
}
function isGroup(m) {
  return typeof m?.id === 'string' && (m.id.startsWith('group/') || m.id.includes('/group/'))
}

function baseEntry(m, id, name) {
  return {
    type: 'chat',
    id,
    name,
    reasoning: false,
    input: (m.modalities?.input || []).includes('image') ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: m.context_length || m.context_window || m.max_input_tokens || 128000,
    maxTokens: m.max_output_tokens || 32768,
  }
}

async function loadServed() {
  try {
    const headers = {}
    const key = gatewayKey()
    if (key) headers.authorization = 'Bearer ' + key
    const response = await fetch(GATEWAY.replace(/\/+$/, '') + '/models', { headers })
    if (!response.ok) throw new Error('gateway models failed')
    const payload = await response.json()
    const served = Array.isArray(payload.data) ? payload.data : []
    fs.mkdirSync(process.env.PI_CODING_AGENT_DIR || join(HOME, '.pi', 'agent'), { recursive: true })
    fs.writeFileSync(CACHE, JSON.stringify({ at: Date.now(), served }))
    return served
  } catch {
    return readJson(CACHE, { served: [] }).served || []
  }
}

function buildModels(served) {
  const out = []
  const covered = new Set()
  const seenIds = new Set()

  for (const m of served.filter(m => isGroup(m))) {
    if (!m?.id || seenIds.has(m.id)) continue
    seenIds.add(m.id)
    covered.add(m.id)
    const item = baseEntry(m, m.id, m.display_name || m.id)
    item.samplingParams = { model: m.id }
    out.push(item)
  }

  // 3. Uncovered raw models in Lenny's subscriptions
  for (const m of served.filter(m => !isGroup(m))) {
    const provider = m.id.split('/')[0]
    if (!SOURCES.has(provider) || covered.has(m.id) || seenIds.has(m.id)) continue
    seenIds.add(m.id)
    const item = baseEntry(m, m.id, (m.display_name || m.id) + ' (' + provider + ')')
    item.samplingParams = { model: m.id }
    const rawEfforts = Array.isArray(m.reasoning_levels) ? m.reasoning_levels : []
    const piLevels = EXTENDED_LEVELS.filter(l => rawEfforts.some(e => toPiLevel(e) === l))
    if (m.reasoning && piLevels.some(l => l !== 'off')) {
      item.reasoning = true
      item.thinkingLevelMap = makeThinkingLevelMap(piLevels)
    }
    out.push(item)
  }

  return out
}

export default async function registerLenny(pi) {
  const key = gatewayKey()
  if (!key) return
  const served = await loadServed()
  pi.registerProvider('lenny', {
    baseUrl: GATEWAY,
    apiKey: key,
    models: buildModels(served),
  })
}
