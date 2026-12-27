import 'chai/register-should'
import { expect } from 'chai'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GrowthControl, parsePayload } from '../app/utils/growthControl.js'

describe('growthControl', () => {
  let directory
  let control
  const now = Date.parse('2026-12-27T12:00:00.000Z')

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'stretchly-control-'))
    control = new GrowthControl(directory)
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  it('denies every command when no grant exists', () => {
    const receipt = control.apply('pause', { durationMs: 60000 }, () => ({ ok: true }), now)
    receipt.status.should.equal('denied')
    receipt.reason.should.include('未授权')
    expect(receipt.executedUtcMs).to.equal(null)
    control.listReceipts().should.have.length(1)
  })

  it('executes commands after an active grant and records a receipt', () => {
    control.grant('command.pause', { expiresUtcMs: now + 60000, now })
    const receipt = control.apply('pause', { durationMs: 60000 }, () => ({ ok: true, reason: 'paused' }), now)
    receipt.status.should.equal('executed')
    receipt.reason.should.equal('paused')
    receipt.receiptId.should.be.a('string')
    control.listReceipts().should.have.length(1)
  })

  it('denies expired or revoked grants', () => {
    const grant = control.grant('command.resume', { expiresUtcMs: now + 60000, now })
    control.apply('resume', {}, () => ({ ok: true }), now + 120000).status.should.equal('denied')
    control.revoke(grant.id).revoked.should.equal(1)
    control.apply('resume', {}, () => ({ ok: true }), now).status.should.equal('denied')
  })

  it('requires expiresUtcMs for set_rhythm and restores original settings on expiration', () => {
    control.grant('*', { expiresUtcMs: now + 600000, now })
    const missingExpiry = control.apply('set_rhythm', { miniBreakInterval: 1000 }, () => ({ ok: true }), now)
    missingExpiry.status.should.equal('failed')
    missingExpiry.reason.should.include('expiresUtcMs')

    const original = { miniBreakInterval: 2100000 }
    const applied = { miniBreakInterval: 1000 }
    const receipt = control.apply('set_rhythm', {
      expiresUtcMs: now + 60000,
      miniBreakInterval: 1000,
      idea: 'private'
    }, () => ({ ok: true, originalSettings: original, appliedSettings: applied }), now)
    receipt.status.should.equal('executed')
    receipt.expiresUtcMs.should.equal(now + 60000)
    control.getRhythm().receiptId.should.equal(receipt.receiptId)

    let restored = null
    expect(control.restoreIfExpired((settings) => { restored = settings }, now + 30000)).to.equal(null)
    const record = control.restoreIfExpired((settings) => { restored = settings }, now + 60000)
    record.status.should.equal('restored')
    restored.should.deep.equal(original)
    control.restore(receipt.receiptId, () => { throw new Error('should not restore twice') }, now + 60000)
      .status.should.equal('already_restored')
  })

  it('parses JSON payloads and rejects unsupported commands', () => {
    parsePayload('{"durationMs":1200}').durationMs.should.equal(1200)
    parsePayload('not-json').should.deep.equal({ raw: 'not-json' })
    control.grant('*')
    control.apply('shutdown', {}, () => ({ ok: true }), now).status.should.equal('failed')
  })
})
