import 'chai/register-should'
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import EventJournal from '../app/utils/eventJournal.js'

describe('eventJournal', () => {
  let directory
  let journal

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'stretchly-events-'))
    journal = new EventJournal(directory)
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  it('persists versioned events without exporting unapproved fields', () => {
    const event = journal.record('break.started', {
      breakType: 'mini',
      durationMs: 20000,
      source: 'scheduler',
      idea: 'private break text'
    })

    const result = journal.export()
    result.schemaVersion.should.equal(1)
    result.events.should.have.length(1)
    result.events[0].eventId.should.equal(event.eventId)
    result.events[0].type.should.equal('break.started')
    result.events[0].idea.should.equal(undefined)
  })

  it('filters exported events from the requested date', () => {
    journal.record('break.started', { breakType: 'mini' })
    const since = new Date(Date.now() + 1000).toISOString()
    journal.record('breaks.paused', { source: 'cli' })

    const result = journal.export({ since })
    result.events.should.have.length(1)
    result.events[0].type.should.equal('breaks.paused')
  })

  it('rejects an invalid export date', () => {
    (() => journal.export({ since: 'not-a-date' })).should.throw(TypeError)
  })

  it('skips malformed lines while preserving readable events', () => {
    journal.record('breaks.resumed', { source: 'cli' })
    appendFileSync(journal.filePath, '{invalid json}\n', 'utf8')

    const result = journal.export()
    result.events.should.have.length(1)
    result.events[0].type.should.equal('breaks.resumed')
  })
})
