import 'chai/register-should'
import { ALLOWED_TYPES, CONTRACT_VERSION, toContractEvent, toContractEvents } from '../app/utils/growthContract.js'

describe('growthContract', () => {
  it('maps internal events to the exact growth system contract schema', () => {
    const raw = {
      schemaVersion: 1,
      eventId: 'evt-1',
      occurredAt: '2026-12-27T10:00:00.000Z',
      type: 'break.started',
      breakType: 'mini',
      plannedUtcMs: 1798356000000,
      source: 'stretchly'
    }
    const result = toContractEvent(raw)
    result.should.deep.equal({
      id: 'evt-1',
      type: 'short_break',
      plannedUtcMs: 1798356000000,
      actualUtcMs: Date.parse(raw.occurredAt),
      version: CONTRACT_VERSION
    })
  })

  it('maps all supported event types and ignores out-of-contract types', () => {
    const samples = [
      ['work.started', 'work_start'],
      ['break.started', 'short_break'],
      ['break.ended', 'break_end'],
      ['break.manually-finished', 'break_end'],
      ['break.postponed', 'postpone'],
      ['break.snoozed', 'postpone'],
      ['break.skipped', 'skip'],
      ['breaks.paused', 'pause'],
      ['breaks.resumed', 'resume']
    ]
    for (const [internal, expected] of samples) {
      const event = toContractEvent({
        eventId: `id-${internal}`,
        occurredAt: '2026-12-27T10:00:00.000Z',
        type: internal,
        breakType: internal === 'break.started' ? 'mini' : 'long'
      })
      event.type.should.equal(expected)
      ALLOWED_TYPES.should.include(event.type)
    }
    (toContractEvent({ eventId: 'x', occurredAt: '2026-12-27T10:00:00.000Z', type: 'breaks.reset' }) === null).should.equal(true)
  })

  it('falls back plannedUtcMs to actualUtcMs and deduplicates by id', () => {
    const base = { eventId: 'same-id', occurredAt: '2026-12-27T10:00:00.000Z', type: 'breaks.paused' }
    const events = toContractEvents([base, base, { ...base, eventId: 'other', type: 'breaks.resumed' }])
    events.should.have.length(2)
    events[0].plannedUtcMs.should.equal(Date.parse(base.occurredAt))
    events[0].id.should.equal('same-id')
    events[1].id.should.equal('other')
  })
})
