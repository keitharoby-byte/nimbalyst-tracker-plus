import type { ExtensionContext } from '@nimbalyst/extension-sdk';

import { TrackerTimeline } from './timeline/TrackerTimeline';
import { timelineCollabAdapter } from './timeline/collab';
import './timeline/styles.css';

export const components = { TrackerTimeline };

export function activate(context: ExtensionContext): void {
  // Optional because hosts without shared documents have no collab service.
  context.services.collab?.registerContentAdapter(timelineCollabAdapter);
  console.log('Tracker+ extension activated');
}

export function deactivate(): void {
  console.log('Tracker+ extension deactivated');
}
