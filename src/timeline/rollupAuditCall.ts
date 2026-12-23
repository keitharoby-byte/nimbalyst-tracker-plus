export type RollupAuditRunner = (workspacePath: string, args: { cursor?: string }) => Promise<unknown>;

export function createRollupAuditRunner(
  call: (toolName: string, args: Record<string, unknown>, workspacePath: string) => Promise<unknown>,
  toolName: string,
): RollupAuditRunner {
  return (workspacePath, args) => call(toolName, args, workspacePath);
}

export function editorAuditWorkspace(workspaceId?: string): string | undefined {
  // Local editor hosts expose the project root as workspaceId. Shared documents
  // can supply an opaque scope ID, which cannot target a local backend.
  return workspaceId && /^(?:[A-Za-z]:[/\\]|[/\\]{2}|\/)/.test(workspaceId) ? workspaceId : undefined;
}
