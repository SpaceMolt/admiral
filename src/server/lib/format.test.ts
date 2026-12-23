import { describe, expect, it } from 'bun:test'
import { formatMutation, formatState, summarizeEvent, toYaml } from './format'

const state = {
  player: { credits: 100, is_cloaked: false },
  ship: { class_id: 'theoria', hull: 100, max_hull: 100, shield: 55, max_shield: 55, fuel: 99, max_fuel: 100, cargo_used: 0, cargo_capacity: 72 },
  cargo: [{ item_id: 'iron_ore', quantity: 2 }, { item_id: 'fuel_cell', quantity: 1 }],
  modules: [{ module_id: 'm1', type_id: 'pulse_laser_i', current_ammo: 5 }, { module_id: 'm2', type_id: 'mining_laser_i' }],
  location: { system_id: 'sol', system_name: 'Sol', poi_id: 'sol_central', poi_name: 'Sol Central', poi_type: 'station', docked_at: null, connections: ['sirius'], nearby_pirate_count: 0 },
  skills: { mining: { level: 0 } },
}

describe('formatMutation', () => {
  it('reports only what changed, plus the state line', () => {
    const text = formatMutation({
      before: state, tick: 10,
      delta: {
        ship: { ...state.ship, cargo_used: 5 }, cargo: [{ item_id: 'iron_ore', quantity: 5 }],
        modules: [{ module_id: 'm1', type_id: 'pulse_laser_i', current_ammo: 4 }],
        location: state.location, queue: { has_pending: false }, skills: { mining: { level: 1 } },
      },
    })
    expect(text).toBe([
      'Cargo: +3 iron_ore (now 5), -1 fuel_cell (now 0)',
      'Module: module_id=m1 type_id=pulse_laser_i current_ammo=4',
      'Module removed: m2',
      'Skill up: mining is now level 1',
      '[State at tick 10] 100cr | Sol (sol) / Sol Central (sol_central, station), undocked',
      'Ship theoria: hull 100/100, shield 55/55, fuel 99/100, cargo 5/72',
    ].join('\n'))
  })

  it('describes a new place, with the ids of who is there', () => {
    const text = formatMutation({
      before: state, tick: 11,
      delta: { details: { action: 'arrived' }, location: { ...state.location, poi_id: 'belt', nearby_pirate_count: 1, nearby_pirates: [{ pirate_id: 'p1', name: 'Zipp', primary_color: '#fff' }], resources: [{ item_id: 'iron_ore', richness: 80 }] } },
    })
    expect(text).toContain('action: arrived')
    expect(text).toContain('Resource: item_id=iron_ore richness=80')
    expect(text).toContain('- pirate_id=p1 name=Zipp\n')
    expect(text).toContain('nearby: 1 pirate(s)')
  })

  it('shows an empty magazine', () => {
    const delta = { modules: [{ module_id: 'm1', type_id: 'pulse_laser_i', current_ammo: 0 }] }
    expect(formatMutation({ before: state, tick: 1, delta })).toContain('current_ammo=0')
  })

  it('keeps sections it does not know', () => {
    expect(formatMutation({ before: state, tick: 1, delta: { prize_recoveries: [{ prize_id: 'x' }] } })).toContain('prize_id: x')
  })
})

it('formatState says nothing before the first snapshot', () => expect(formatState({})).toBe(''))

it('summarizeEvent drops ok frames and shows chat as chat', () => {
  expect(summarizeEvent({ type: 'ok', payload: { action: 'travel' } })).toBe('')
  expect(summarizeEvent({ type: 'chat_message', payload: { channel: 'private', sender: 'Vex', content: 'hi' } })).toBe('[DM from Vex] hi')
})

it('toYaml quotes ambiguous strings and nests lists', () => {
  expect(toYaml({ a: 'true', b: [], c: [{ d: 1, e: ['x', 'y'] }], f: 'two\nlines', g: null }))
    .toBe('a: "true"\nb: []\nc:\n  - d: 1\n    e:\n      [x, y]\nf: "two\\nlines"\ng: ~')
})
