import type { ExtensionContext } from '@nimbalyst/extension-sdk';
import type { EditorHostProps } from '@nimbalyst/extension-sdk';

import React from 'react';
import { TOOL_VALIDATE_ROLLUPS } from './backendFamilies';
import { createRollupAuditRunner, type RollupAuditRunner } from './timeline/rollupAuditCall';
import { TrackerTimeline } from './timeline/TrackerTimeline';
import { timelineCollabAdapter } from './timeline/collab';
import './timeline/styles.css';

let runRollupAudit: RollupAuditRunner | undefined;
export const components = {
  TrackerTimeline: (props: EditorHostProps) => React.createElement(TrackerTimeline, { ...props, runRollupAudit }),
};

export function activate(context: ExtensionContext): void {
  // Optional because hosts without shared documents have no collab service.
  context.services.collab?.registerContentAdapter(timelineCollabAdapter);
  const ai = context.services.ai;
  if (ai) {
    const namespace = context.manifest.id.split('.').at(-1);
    runRollupAudit = createRollupAuditRunner(ai.callBackendTool.bind(ai), `${namespace}.${TOOL_VALIDATE_ROLLUPS}`);
  }
  console.log('Tracker+ extension activated');
}

export function deactivate(): void {
  runRollupAudit = undefined;
  console.log('Tracker+ extension deactivated');
}
