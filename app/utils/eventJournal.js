import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { toContractEvents } from './growthContract.js'

const allowedFields = new Set(['action', 'breakType', 'durationMs', 'source', 'plannedUtcMs'])

class EventJournal {
  constructor (userDataPath) {
    this.filePath = join(userDataPath, 'growth-events.jsonl')
  }

  record (type, details = {}) {
    if (typeof type !== 'string' || type.length === 0) {
      throw new TypeError('Event type must be a non-empty string')
    }

    const event = {
      schemaVersion: 1,
      eventId: randomUUID(),
      occurredAt: new Date().toISOString(),
      type
    }

    for (const [key, value] of Object.entries(details)) {
      if (allowedFields.has(key) && (typeof value === 'string' || typeof value === 'number')) {
        event[key] = value
      }
    }

    appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, 'utf8')
    return event
  }

  export ({ since } = {}) {
    let sinceMs = null
    if (since !== undefined && since !== null) {
      sinceMs = new Date(since).valueOf()
      if (!Number.isFinite(sinceMs)) {
        throw new TypeError('Since must be a valid date')
      }
    }

    let events = []
    if (existsSync(this.filePath)) {
      const content = readFileSync(this.filePath, 'utf8')
      events = content.split('\n').filter(Boolean).flatMap(line => {
        try {
          const event = JSON.parse(line)
          if (event.schemaVersion !== 1 || typeof event.occurredAt !== 'string') {
            return []
          }
          if (sinceMs !== null && new Date(event.occurredAt).valueOf() < sinceMs) {
            return []
          }
          return [event]
        } catch {
          return []
        }
      })
    }

    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      events
    }
  }

  exportContract ({ since } = {}) {
    return toContractEvents(this.export({ since }).events)
  }
}

export default EventJournal
