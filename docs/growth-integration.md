# Personal Growth System Integration

This fork can export a local, versioned event snapshot for the Personal Growth system. Stretchly does not send these events over the network.

## Export command

When Stretchly is running:

```sh
stretchly events --since 2026-12-01T00:00:00Z --output growth-events.json
```

- `--since` is optional and accepts an ISO 8601 date/time.
- `--output` is optional. By default, Stretchly writes `growth-events-export.json` inside its user data directory.
- A relative output path is resolved from the working directory of the command.
- If Stretchly is not running, the command exports the journal and reports a stopped current state.
- The local journal is stored as `growth-events.jsonl` in Stretchly's user data directory.

Existing commands such as `pause`, `resume`, `postpone`, `skip`, and `finish` remain the local control interface. They continue to use Stretchly's existing behavior and restrictions.

## Export format

The export uses schema version 1:

```json
{
  "schemaVersion": 1,
  "exportedAt": "2026-12-24T12:00:00.000Z",
  "events": [
    {
      "schemaVersion": 1,
      "eventId": "unique-event-id",
      "occurredAt": "2026-12-24T11:30:00.000Z",
      "type": "break.started",
      "breakType": "mini",
      "durationMs": 20000,
      "source": "stretchly"
    }
  ],
  "currentState": {
    "running": true,
    "breaksPaused": false,
    "activeBreak": null
  }
}
```

The event types include `break.started`, `break.completed`, `break.postponed`, `break.snoozed`, `break.skipped`, `break.manually-finished`, `breaks.paused`, `breaks.resumed`, and `breaks.reset`. Events record the source and break type when available.

The journal excludes break idea text, window titles, input, screenshots and settings snapshots. Importers should deduplicate by `eventId`, retain the schema version and treat event times as UTC.
