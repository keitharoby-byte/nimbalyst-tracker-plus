# Show the owning workspace when a tracker write is rejected

Draft proposal for Nimbalyst maintainers. Tracker+ already lets a repo session
read explicitly linked planning workspaces. Teams can give a Tracker Scribe
responsibility for creating and changing those rows in the owning workspace.
Today, a built-in comment or update can reply “Tracker item not found” even
after the same session successfully read the row through Tracker+.

## Proposed host change

Keep native tracker writes scoped to the session workspace. When a built-in
mutation cannot find its target locally, check the directly linked workspaces
authorized by the desktop user. For a uniquely matched row, return a structured
`TRACKER_OTHER_WORKSPACE` result and the workspace's display name. A suitable
default message is “This row lives in another workspace (Factory-Common).
Please ask the owner to make the change there.” A workspace may customize the
handoff to name its Tracker Scribe.

For create or track requests, reject an explicitly foreign destination if
the API supports one. An ordinary create in the current workspace carries no
foreign intent. Keep local references scoped to their owner and preserve the
existing response for missing, unlinked, or ambiguous targets. Return only the
authorized workspace label and skip all write and sync calls on rejection.

## Acceptance

- A linked row remains readable through Tracker+ on the standard app.
- A built-in comment or update on a linked row returns the owner message
  before modifying data.
- A request targeting an unrelated workspace reveals no row or workspace data.
- A local row with the same local key still resolves locally.
- An authorized write in the owning workspace follows the existing path.

Related request
[Tracker+ issue #51](https://github.com/keitharoby-byte/nimbalyst-tracker-plus/issues/51).
