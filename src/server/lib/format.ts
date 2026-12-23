/** Turns game data into text for the model. Pure functions only. */

export type Json = Record<string, unknown>

export const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

export const truncate = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 3)}...`

// --- YAML ---

const needsQuotes = (text: string) =>
  ['', 'true', 'false', 'null', '~'].includes(text) || /\n|: |^[{['"#]|^[\d.e+-]+$/i.test(text)

const scalar = (value: unknown): string => {
  if (value === null || value === undefined) return '~'
  if (typeof value === 'string' && needsQuotes(value)) return JSON.stringify(value)
  return String(value)
}

export const toYaml = (value: unknown, indent = 0): string => {
  const pad = '  '.repeat(indent)
  if (typeof value !== 'object' || value === null) return `${pad}${scalar(value)}`

  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}[]`
    if (value.every(item => typeof item !== 'object' || item === null)) {
      const line = `${pad}[${value.map(scalar).join(', ')}]`
      if (line.length < 120) return line
    }
    return value.map(item => `${pad}- ${toYaml(item, indent + 1).trimStart()}`).join('\n')
  }

  const entries = Object.entries(value)
  if (entries.length === 0) return `${pad}{}`
  return entries
    .map(([key, item]) => typeof item === 'object' && item !== null && Object.keys(item).length > 0
      ? `${pad}${key}:\n${toYaml(item, indent + 1)}`
      : `${pad}${key}: ${toYaml(item).trimStart()}`)
    .join('\n')
}

// --- Server pushes ---

/**
 * One line for a server push frame ({ type: msg_type, payload }).
 * Empty for `ok` frames: they only repeat what the command itself returns.
 */
export const summarizeEvent = ({ type = 'event', payload }: { type?: string; payload?: unknown }): string => {
  if (type === 'ok') return ''
  const data = isRecord(payload) ? payload : {}
  if (type === 'chat_message') {
    const { channel = '?', sender = 'Unknown', content = '' } = data as Record<string, string>
    if (sender === '[ADMIN]') return `[BROADCAST] ${content}`
    if (channel === 'private') return `[DM from ${sender}] ${content}`
    return `[CHAT ${channel.toUpperCase()}] ${sender}: ${content}`
  }
  const text = [payload, data.message, data.content].find(item => typeof item === 'string' && item) ?? JSON.stringify(payload ?? {})
  return `[${type.toUpperCase()}] ${truncate(String(text), 1000)}`
}

const MAX_EVENTS = 20

/** The newest events, so a busy system can't bury the result that they arrive with. */
export const formatEvents = (events: string[]): string => {
  if (events.length === 0) return ''
  const older = events.length - MAX_EVENTS
  return ['## Events', ...(older > 0 ? [`(${older} older events not shown)`] : []), ...events.slice(-MAX_EVENTS).map(e => `> ${e}`)].join('\n')
}

// --- Own state ---

type Item = { item_id: string; quantity: number }

const isEmpty = (value: unknown) =>
  value === null || value === undefined || value === '' || value === false || value === 0 || (typeof value === 'object' && Object.keys(value).length === 0)

const COSMETIC = new Set(['primary_color', 'secondary_color', 'status_message', 'description'])

const compact = (value: Json): string =>
  Object.entries(value)
    .filter(([key, item]) => !COSMETIC.has(key) && (item === 0 || !isEmpty(item)))
    .map(([key, item]) => `${key}=${typeof item === 'object' ? JSON.stringify(item) : item}`)
    .join(' ')

const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isRecord) : [])

const MAX_NEARBY = 12

/** The place the ship is at: what is here and where it leads. Only worth sending when the place changes. */
const formatPlace = (location: Json): string => {
  const { connections, resources } = location
  const known = new Set(['system_id', 'system_name', 'poi_id', 'poi_name', 'poi_type', 'docked_at', 'connections', 'resources'])
  const rest = Object.entries(location).filter(([key, value]) => !known.has(key) && !isEmpty(value) && !key.endsWith('_count'))
  return [
    Array.isArray(connections) && connections.length > 0 && `Connections: ${connections.join(', ')}`,
    ...list(resources).map(resource => `Resource: ${compact(resource)}`),
    ...rest.flatMap(([key, value]) => {
      const rows = list(value)
      if (rows.length === 0) return [`${key}: ${typeof value === 'object' ? JSON.stringify(value) : value}`]
      const more = rows.length - MAX_NEARBY
      return [`${key}:`, ...rows.slice(0, MAX_NEARBY).map(row => `- ${compact(row)}`), ...(more > 0 ? [`- and ${more} more (get_nearby lists them)`] : [])]
    }),
  ].filter(Boolean).join('\n')
}

const SHIP_WARNINGS = ['incapacitated', 'burn_ticks_remaining', 'armor_melt_ticks_remaining', 'disruption_ticks_remaining', 'damage_penalty', 'speed_penalty']

/** Two short lines: where the player is and what shape the ship is in. */
export const formatState = (state: Json, tick = 0): string => {
  const { player, ship, location, queue } = state as Record<string, Json | undefined>
  if (!player || !ship || !location) return ''
  const place = location.in_transit
    ? `in transit to ${location.transit_dest_poi_name ?? location.transit_dest_system_name ?? '?'}, arrival tick ${location.transit_arrival_tick ?? '?'}`
    : `${location.system_name} (${location.system_id}) / ${location.poi_name} (${location.poi_id}, ${location.poi_type}), ${location.docked_at ? 'docked' : 'undocked'}`
  const nearby = ['player', 'pirate', 'empire_npc', 'prize']
    .filter(kind => Number(location[`nearby_${kind}_count`]) > 0)
    .map(kind => `${location[`nearby_${kind}_count`]} ${kind}(s)`)
  return [
    `[State at tick ${tick}] ${player.credits}cr | ${place}${nearby.length ? ` | nearby: ${nearby.join(', ')}` : ''}${player.is_cloaked ? ' | cloaked' : ''}`,
    [
      `Ship ${ship.class_id}: hull ${ship.hull}/${ship.max_hull}`,
      `shield ${ship.shield}/${ship.max_shield}`,
      `fuel ${ship.fuel}/${ship.max_fuel}`,
      `cargo ${ship.cargo_used}/${ship.cargo_capacity}`,
      ...SHIP_WARNINGS.filter(key => !isEmpty(ship[key])).map(key => `${key} ${ship[key]}`),
      ...(queue?.has_pending ? ['an action is pending'] : []),
    ].join(', '),
  ].join('\n')
}

const formatMissions = (missions: unknown): string[] =>
  list(isRecord(missions) ? missions.active : undefined).map(mission =>
    [
      `Mission ${mission.title} (${mission.mission_id}): ${mission.percent_complete}%${mission.no_expiry ? '' : `, ${mission.expires_in_ticks} ticks left`}`,
      ...list(mission.objectives).filter(({ completed }) => !completed).map(({ description, current, required }) => `${description} ${current}/${required}`),
    ].join('; '))

/** The state line plus cargo, modules and missions: enough to plan a turn without a query. */
export const formatBriefing = (state: Json, tick = 0): string =>
  [
    formatState(state, tick),
    list(state.cargo).length > 0 && `Cargo: ${list(state.cargo).map(item => `${item.quantity} ${item.item_id}`).join(', ')}`,
    list(state.modules).length > 0 && `Modules: ${list(state.modules).map(module => module.type_id).join(', ')}`,
    ...formatMissions(state.missions),
  ].filter(Boolean).join('\n')

const quantities = (cargo: unknown) => new Map(list(cargo).map(item => item as unknown as Item).map(({ item_id, quantity }) => [item_id, quantity]))

const diffCargo = (before: unknown, after: unknown): string => {
  const [old, now] = [quantities(before), quantities(after)]
  return [...new Set([...old.keys(), ...now.keys()])]
    .map(id => ({ id, change: (now.get(id) ?? 0) - (old.get(id) ?? 0) }))
    .filter(({ change }) => change !== 0)
    .map(({ id, change }) => `${change > 0 ? '+' : ''}${change} ${id} (now ${now.get(id) ?? 0})`)
    .join(', ')
}

const diffModules = (before: unknown, after: unknown): string[] => {
  const old = new Map(list(before).map(module => [module.module_id, JSON.stringify(module)]))
  const ids = new Set(list(after).map(module => module.module_id))
  return [
    ...list(after).filter(module => old.get(module.module_id) !== JSON.stringify(module)).map(module => `Module: ${compact(module)}`),
    ...[...old.keys()].filter(id => !ids.has(id)).map(id => `Module removed: ${id}`),
  ]
}

const diffSkills = (before: unknown, after: unknown): string[] =>
  Object.entries(isRecord(after) ? after : {})
    .map(([id, skill]) => ({ id, level: Number((skill as Json).level), old: Number(((isRecord(before) ? before[id] : undefined) as Json | undefined)?.level ?? 0) }))
    .filter(({ level, old }) => level > old)
    .map(({ id, level }) => `Skill up: ${id} is now level ${level}`)

const SUMMARIZED = new Set(['player', 'ship', 'modules', 'cargo', 'location', 'missions', 'queue', 'skills', 'credits', 'message', 'details'])

/**
 * An action answers with a full copy of every state section that it touched
 * (about 3 KB for one `mine`). The model gets the action's own message and
 * details, what changed, and the state line.
 */
export const formatMutation = ({ delta, before, tick }: { delta: Json; before: Json; tick: number }): string => {
  const after = { ...before, ...delta }
  const [was, now] = [before.location, after.location].map(location => (isRecord(location) ? location : {}))
  const moved = was.poi_id !== now.poi_id || was.system_id !== now.system_id
  const cargo = diffCargo(before.cargo, after.cargo)
  const sameMissions = JSON.stringify(before.missions) === JSON.stringify(after.missions)
  const rest = Object.fromEntries(Object.entries(delta).filter(([key, value]) => !SUMMARIZED.has(key) && !isEmpty(value)))
  return [
    delta.message,
    !isEmpty(delta.details) && toYaml(delta.details),
    !isEmpty(rest) && toYaml(rest),
    cargo && `Cargo: ${cargo}`,
    ...diffModules(before.modules, after.modules),
    ...diffSkills(before.skills, after.skills),
    ...(sameMissions ? [] : formatMissions(after.missions)),
    moved && formatPlace(now),
    formatState(after, tick),
  ].filter(Boolean).join('\n')
}

// --- Long results ---

/** How much of one result the model sees at a time: about 3% of its context window. */
export const pageSize = (contextWindow: number): number => Math.min(16_000, Math.max(2_000, Math.floor(contextWindow / 10)))

/** One page of a long text, cut at a line end. The footer says how to get the rest and where each later section starts. */
export const page = ({ id, text, offset = 0, size }: { id: string; text: string; offset?: number; size: number }): string => {
  if (offset === 0 && text.length <= size) return text
  // A last part a little over the size is cheaper than one more call.
  const isLast = offset + size * 1.2 >= text.length
  if (offset >= text.length) return `Error: offset ${offset} is past the end. The text has ${text.length} characters.`
  const lineEnd = text.lastIndexOf('\n', offset + size)
  const end = isLast ? text.length : lineEnd > offset ? lineEnd + 1 : offset + size
  const sections = [...text.matchAll(/^## .+$/gm)].filter(({ index }) => index >= end).slice(0, 40)
  return [
    text.slice(offset, end).trimEnd(),
    '',
    isLast
      ? `[End of ${id}.]`
      : `[Characters ${offset}-${end} of ${text.length}. Next part: read_more(id="${id}", offset=${end}). Find lines: read_more(id="${id}", search="text").]`,
    ...(sections.length ? [`[Later sections: ${sections.map(({ 0: title, index }) => `${title.slice(3)} (offset ${index})`).join('; ')}]`] : []),
  ].join('\n')
}

/** The lines of a long text that contain the search text, with their offsets. */
export const searchText = ({ id, text, search, size }: { id: string; text: string; search: string; size: number }): string => {
  const hits = [...text.matchAll(/^.+$/gm)]
    .map(({ 0: line, index }) => ({ line, offset: index }))
    .filter(({ line }) => line.toLowerCase().includes(search.toLowerCase()))
  if (hits.length === 0) return `No line of ${id} contains "${search}".`
  const found = hits.map(({ line, offset }) => `${offset}: ${line}`).join('\n')
  return `${hits.length} lines of ${id} contain "${search}" (offset: line):\n${found.length > size ? `${found.slice(0, size)}\n[More lines match. Use a longer search text.]` : found}`
}
