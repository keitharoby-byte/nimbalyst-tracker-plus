# Installation and validation

## Prerequisites

- Windows with the supported Nimbalyst SQLite backend.
- Python 3 available as `py -3`, `python3`, or `python`.
- Nimbalyst Extension Dev Tools enabled.

Run `scripts/preflight.ps1` to check versions, backend selection, schema
columns, and a read-only connection without printing tracker content.

## Developer workflow

1. Run `npm install` once.
2. Run `npm test`.
3. Build with Nimbalyst's `extension_build` developer tool.
4. Install with `extension_install` using this repository root.
5. Enable **Tracker+** in Extensions settings.
6. Invoke a read/query tool and approve its first-use native-code prompt. The
   separate projection backend asks for workspace-file access when a timeline
   or milestone report is first generated.
7. During iteration use `extension_reload`, then check `extension_get_status`
   and the main-process extension logs.

Tracker+ deliberately packages two backend modules. The read/query module
registers comment orientation, predicate/saved queries, and bounded traversal
(four tools). The projection module registers timeline sync and milestone
report generation (two tools). This split keeps every registration within the
supported host batch size and gives read-only calls least-privilege consent.

For agent operation after installation, use [agent-guide.md](agent-guide.md).
It distinguishes read-only orientation, native tracker mutations, and generated
projection/report files.

## Workspace configuration

Tracker+ does not require source changes for installation-specific roles or
saved queries:

1. Copy
   [`examples/tracker-plus.registry.roles.json`](../examples/tracker-plus.registry.roles.json)
   to `.nimbalyst/tracker-plus.registry.json`, then edit or remove the neutral
   example roles to match owner aliases and attention tags already used in the
   workspace.
2. Copy
   [`examples/tracker-plus.queries.json`](../examples/tracker-plus.queries.json)
   to `.nimbalyst/tracker-plus.queries.json`, then edit or remove the predicate
   and traversal templates as needed. This file is the workspace's complete
   query inventory; without it, no saved queries are active. Generic composed
   queries can be added using the agent-guide contract.
3. Invoke each configured saved query once and inspect its echoed definition,
   `validation`, `page`, `watermark`, registry hash, and query fingerprint
   before an agent acts on the result.

Query roles are selectors, not permissions or assignments. Relationship
`scopeRole` and `contributionRole` values classify graph edges instead of
people. See [roles.md](roles.md) for delivery, quality, security, and
documentation examples and [agent-guide.md](agent-guide.md#managing-saved-queries-without-code-changes)
for the complete catalog contract and failure behavior.

The installed extension and `.ntimeline` editor are available across Nimbalyst
projects. Each call is still scoped to the workspace associated with that AI
session. Register the schemas below in each workspace that needs schedule and
relationship fields.

## Register the schemas

The templates are in [`schemas/`](../schemas), and are packaged in
`dist/reader/` as `*.schema.yaml`.

| Type | Template | How to register it |
| --- | --- | --- |
| `timeline-item` | `timeline-item.yaml` | `tracker_define_type` with `schema` |
| `timeline-link` | `timeline-link.yaml` | `tracker_define_type` with `schema` |
| `milestone` | `milestone.patch.yaml` | `tracker_define_type` with `patch` |

`milestone` is a built-in Nimbalyst type, so it takes a patch. The patch only
adds statuses and fields; it removes nothing.

**In a workspace shared with an organization, registering a type publishes it to
every member.** Agree on it with your team first. To try a type privately,
change `sharing: team` to `sharing: personal` before registering it. Use
`tracker_define_type` rather than copying files into `.nimbalyst/trackers`:
Nimbalyst rewrites that folder, and saving there updates the whole team.

If you registered these types before 0.19.0, add the missing `category` to each
status with `tracker_define_type`'s `patch` argument. Without it, Nimbalyst
treats `achieved` milestones and `cleared` or `retired` relationships as open.
For `milestone`, apply `milestone.patch.yaml` as is.

Tracker+ also reads a `launch` type if your workspace defines one. No template
is supplied for it.

## First timeline

1. [Register the schemas](#register-the-schemas).
2. Create native milestone and timeline records, plus a launch if you use one, then create one
   `timeline-link` record per source/type/target edge.
3. Call `native_tracker_sync_timeline` with an output such as
   `Tracker Timeline.ntimeline`.
4. Open the file in Nimbalyst. The extension supplies Timeline, Graph, and
   Reports tabs.
5. Call `native_tracker_generate_milestone_report` for a durable `.md` report.

## Rollback

Disable the extension, revoke its backend consent grant, and uninstall it.
Delete generated `.ntimeline` / report files and the optional custom tracker
schema YAML files if they are no longer wanted. There is no database migration
rollback because the extension creates no tables and writes no tracker rows.
