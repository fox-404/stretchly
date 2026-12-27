# Personal Growth System Integration

This fork integrates with the Personal Growth system (`fox-404/personal-growth-life-system`) locally. No events or commands are sent over the network.

## 1. Event export (contract v1.0)

When Stretchly is running:

```sh
stretchly events --since 2026-12-01T00:00:00Z --output growth-events.json
```

- `--since` is optional and accepts an ISO 8601 date/time.
- `--output` is optional; by default Stretchly writes `growth-events-export.json` inside its user data directory.
- The command writes a **JSON array** matching `contracts/stretchly-events.schema.json` in the Personal Growth system.
- Each event has exactly five fields: `id`, `type`, `plannedUtcMs`, `actualUtcMs`, `version` (`"1.0"`).
- Allowed `type` values: `work_start`, `short_break`, `long_break`, `postpone`, `skip`, `pause`, `resume`, `break_end`.
- Events are deduplicated by `id` in the export and again by `StretchlyEventAdapter` on import, so repeated exports never double-count.
- `--format legacy` writes the older detailed object format (with `schemaVersion`, `exportedAt`, `currentState` and internal event types) to `growth-events-legacy.json` for backwards compatibility.
- The local journal is stored as `growth-events.jsonl` in Stretchly's user data directory.

### Internal to contract mapping

| Internal event | Contract `type` |
|---|---|
| `work.started` | `work_start` |
| `break.started` (`mini` / `long`) | `short_break` / `long_break` |
| `break.postponed`, `break.snoozed` | `postpone` |
| `break.skipped` | `skip` |
| `breaks.paused` | `pause` |
| `breaks.resumed` | `resume` |
| `break.ended`, `break.manually-finished` | `break_end` |

Internal events outside the contract (for example `breaks.reset`) are kept in the legacy journal but omitted from the contract array. Exports never include break idea text, window titles, input, screenshots or settings snapshots.

## 2. Authorized rhythm control (Issue P14 / P15)

Stretchly exposes a local control interface with an explicit permission gate. **By default no command is authorized**; unauthorized calls return a `denied` receipt and never mutate state.

```sh
# Manage grants (action: command.pause / command.resume / command.postpone / command.set_rhythm / *)
stretchly control --grant command.pause --expires 1790000000000
stretchly control --list
stretchly control --revoke <grantId>

# Execute a command and print its JSON receipt on stdout
stretchly control --apply pause --payload '{"durationMs":60000}'
stretchly control --apply resume
stretchly control --apply postpone
stretchly control --apply set_rhythm --payload '{"expiresUtcMs":1790000000000,"miniBreakInterval":2100000}'

# Restore a rhythm configuration by its receipt ID, or inspect receipts
stretchly control --restore <receiptId>
stretchly control --receipts
```

- Every `apply` produces a receipt in `growth-receipts.jsonl` with `receiptId`, `command`, `status` (`executed` / `denied` / `failed`), `reason`, `requestedUtcMs`, `executedUtcMs`, `expiresUtcMs`, `restoredUtcMs`.
- `set_rhythm` **requires** `expiresUtcMs` (future UTC milliseconds) and at least one allowed rhythm setting (`miniBreakInterval`, `miniBreakDuration`, `longBreakInterval`, `longBreakDuration`, `snoozeEnabled`, `snoozeStyle`, `snoozeStart`, `snoozeEnd`, `hideCountdown`). Original values are snapshotted in `growth-rhythm.json`.
- When `expiresUtcMs` is reached (including after an app restart), Stretchly automatically restores the original settings and appends a `restored` record. `restore` is idempotent for a given receipt ID.
- The CLI communicates with the running instance through an atomic local request/response file pair in the user data directory, so `IStretchlyControl.Apply(command, payload)` / `Restore(receiptId)` can consume the printed JSON receipt directly.
- Stretchly enforces its own authorization gate in addition to `StretchlyCommandGateway`'s permission gate; revocation takes effect immediately.
