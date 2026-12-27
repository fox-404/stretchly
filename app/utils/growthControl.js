// 受权限控制的个人成长系统节律命令执行器（Issue P14 / P15）
// 默认无任何授权；每次命令生成回执；set_rhythm 必须带有效期并支持到期恢复。
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const ALLOWED_COMMANDS = Object.freeze(['pause', 'resume', 'postpone', 'set_rhythm'])

export const RHYTHM_SETTINGS = Object.freeze([
  'miniBreakInterval', 'miniBreakDuration', 'longBreakInterval', 'longBreakDuration',
  'snoozeEnabled', 'snoozeStyle', 'snoozeStart', 'snoozeEnd', 'hideCountdown'
])

function readJson (filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

function readJsonLines (filePath) {
  try {
    if (!existsSync(filePath)) return []
    return readFileSync(filePath, 'utf8').split('\n').filter(Boolean).flatMap(line => {
      try { return [JSON.parse(line)] } catch { return [] }
    })
  } catch {
    return []
  }
}

function writeJson (filePath, value) {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

export function parsePayload (payload) {
  if (payload === undefined || payload === null) return {}
  if (typeof payload === 'object') return { ...payload }
  if (typeof payload !== 'string') return {}
  try {
    const parsed = JSON.parse(payload)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { raw: payload }
  } catch {
    return { raw: payload }
  }
}

export class GrowthControl {
  constructor (userDataPath) {
    this.dir = userDataPath
    this.authFile = join(userDataPath, 'growth-authorization.json')
    this.receiptsFile = join(userDataPath, 'growth-receipts.jsonl')
    this.rhythmFile = join(userDataPath, 'growth-rhythm.json')
  }

  listGrants () {
    const data = readJson(this.authFile, { grants: [] })
    return Array.isArray(data.grants) ? data.grants : []
  }

  isAuthorized (action, now = Date.now()) {
    return this.listGrants().some(grant => {
      if (grant.action !== action && grant.action !== '*') return false
      if (grant.expiresUtcMs !== undefined && grant.expiresUtcMs !== null) {
        return Number(grant.expiresUtcMs) > now
      }
      return true
    })
  }

  grant (action, { expiresUtcMs = null, grantedBy = 'local-cli', now = Date.now() } = {}) {
    if (typeof action !== 'string' || !action) {
      throw new TypeError('Grant action must be a non-empty string')
    }
    if (expiresUtcMs !== null && (!Number.isFinite(Number(expiresUtcMs)) || Number(expiresUtcMs) <= now)) {
      throw new TypeError('Grant expiresUtcMs must be a future UTC millisecond timestamp')
    }
    const grants = this.listGrants()
    const record = {
      id: randomUUID(),
      action,
      grantedBy,
      createdUtcMs: now,
      expiresUtcMs: expiresUtcMs === null ? null : Number(expiresUtcMs)
    }
    grants.push(record)
    writeJson(this.authFile, { grants })
    return record
  }

  revoke (grantId) {
    const grants = this.listGrants()
    const remaining = grants.filter(grant => grant.id !== grantId)
    writeJson(this.authFile, { grants: remaining })
    return { revoked: grants.length - remaining.length, grantId }
  }

  listReceipts () {
    return readJsonLines(this.receiptsFile)
  }

  getRhythm () {
    return readJson(this.rhythmFile, null)
  }

  appendReceipt (receipt) {
    mkdirSync(this.dir, { recursive: true })
    appendFileSync(this.receiptsFile, `${JSON.stringify(receipt)}\n`, 'utf8')
  }

  apply (command, payload, executor, now = Date.now()) {
    const parsed = parsePayload(payload)
    const receipt = {
      receiptId: randomUUID(),
      command,
      status: 'failed',
      reason: '',
      requestedUtcMs: now,
      executedUtcMs: null,
      expiresUtcMs: null,
      restoredUtcMs: null
    }

    if (!ALLOWED_COMMANDS.includes(command)) {
      receipt.reason = `不支持的命令：${String(command)}`
      this.appendReceipt(receipt)
      return receipt
    }

    if (!this.isAuthorized(`command.${command}`, now)) {
      receipt.status = 'denied'
      receipt.reason = `未授权或授权已过期：command.${command}`
      this.appendReceipt(receipt)
      return receipt
    }

    if (command === 'set_rhythm') {
      const expires = Number(parsed.expiresUtcMs)
      if (!Number.isFinite(expires) || expires <= now) {
        receipt.reason = '节律配置必须带有效的 expiresUtcMs（未来 UTC 毫秒时间）'
        this.appendReceipt(receipt)
        return receipt
      }
      const settings = {}
      for (const key of RHYTHM_SETTINGS) {
        if (parsed[key] !== undefined && parsed[key] !== null) settings[key] = parsed[key]
      }
      if (Object.keys(settings).length === 0) {
        receipt.reason = '节律配置缺少有效设置字段'
        this.appendReceipt(receipt)
        return receipt
      }
      receipt.expiresUtcMs = expires
      parsed.settings = settings
    }

    try {
      const result = executor(command, parsed, receipt) || {}
      if (result.ok === false) {
        receipt.status = 'failed'
        receipt.reason = result.reason || '执行失败'
      } else {
        receipt.status = 'executed'
        receipt.reason = result.reason || 'ok'
        receipt.executedUtcMs = Date.now()
        if (command === 'set_rhythm') {
          writeJson(this.rhythmFile, {
            receiptId: receipt.receiptId,
            expiresUtcMs: receipt.expiresUtcMs,
            originalSettings: result.originalSettings || {},
            appliedSettings: result.appliedSettings || parsed.settings,
            createdUtcMs: receipt.executedUtcMs,
            restoredUtcMs: null
          })
        }
      }
    } catch (error) {
      receipt.status = 'failed'
      receipt.reason = error?.message || String(error)
    }

    this.appendReceipt(receipt)
    return receipt
  }

  restore (receiptId, executor, now = Date.now()) {
    const rhythm = this.getRhythm()
    if (rhythm && rhythm.receiptId === receiptId) {
      if (rhythm.restoredUtcMs) {
        return {
          receiptId,
          command: 'set_rhythm',
          status: 'already_restored',
          reason: '该节律配置已恢复',
          restoredUtcMs: rhythm.restoredUtcMs
        }
      }
      try {
        executor(rhythm.originalSettings)
        const restoredUtcMs = now
        writeJson(this.rhythmFile, { ...rhythm, restoredUtcMs })
        const record = {
          receiptId: randomUUID(),
          command: 'restore',
          status: 'restored',
          reason: `已恢复回执 ${receiptId} 的节律配置`,
          originalReceiptId: receiptId,
          requestedUtcMs: now,
          executedUtcMs: restoredUtcMs,
          expiresUtcMs: rhythm.expiresUtcMs,
          restoredUtcMs
        }
        this.appendReceipt(record)
        return record
      } catch (error) {
        const record = {
          receiptId: randomUUID(),
          command: 'restore',
          status: 'failed',
          reason: error?.message || String(error),
          originalReceiptId: receiptId,
          requestedUtcMs: now,
          executedUtcMs: now,
          restoredUtcMs: null
        }
        this.appendReceipt(record)
        return record
      }
    }

    return {
      receiptId,
      command: 'restore',
      status: 'failed',
      reason: '未找到该回执对应的生效节律配置',
      requestedUtcMs: now,
      executedUtcMs: now,
      restoredUtcMs: null
    }
  }

  restoreIfExpired (executor, now = Date.now()) {
    const rhythm = this.getRhythm()
    if (!rhythm || rhythm.restoredUtcMs || !Number.isFinite(Number(rhythm.expiresUtcMs))) return null
    if (Number(rhythm.expiresUtcMs) > now) return null
    return this.restore(rhythm.receiptId, executor, now)
  }
}

export function writeControlOutput (value) {
  console.log(JSON.stringify(value))
  return value
}
