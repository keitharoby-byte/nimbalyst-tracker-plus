import { useEffect, useRef, useState } from 'react';
import type { ValidationFinding } from './types';
import type { RollupAuditRunner } from './rollupAuditCall';

export interface RollupFinding extends ValidationFinding {
  references: { id: string; issueKey?: string | null; title: string }[];
}

export interface RollupAudit {
  asOf: string;
  checkedWorkItems: number;
  state: 'pass' | 'warn' | 'fail';
  errorCount: number;
  warningCount: number;
  exceptionCount?: number;
  findings: RollupFinding[];
  nextCursor: string | null;
  revision: string;
}

function readAudit(value: unknown): RollupAudit {
  const page = value as RollupAudit & { error?: { message?: string } };
  if (page?.error) throw new Error(page.error.message || 'Roll-up validation could not run.');
  if (!page || !Array.isArray(page.findings) || typeof page.revision !== 'string') {
    throw new Error('The tracker returned an invalid validation response.');
  }
  return page;
}

export function useRollupValidation(run: RollupAuditRunner | undefined, active: boolean, workspacePath?: string) {
  const [audit, setAudit] = useState<RollupAudit | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const requestRef = useRef<(cursor?: string) => void>(() => {});
  useEffect(() => {
    setAudit(null);
    setError(null);
  }, [workspacePath, run]);

  useEffect(() => {
    if (!run || !active || !workspacePath) return undefined;
    const target = workspacePath;
    let stopped = false;
    let running = false;
    let refreshQueued = false;
    let timer: number | undefined;
    const check = async (cursor?: string) => {
      if (running) {
        if (!cursor) refreshQueued = true;
        return;
      }
      running = true;
      setBusy(true);
      try {
        const page = readAudit(await run(target, cursor ? { cursor } : {}));
        if (stopped) return;
        setError(null);
        setAudit((previous) => {
          if (previous?.revision !== page.revision) return page;
          return cursor ? { ...page, findings: [...previous.findings, ...page.findings] } : previous;
        });
      } catch (cause) {
        if (!stopped) setError(cause instanceof Error ? cause.message
          : typeof cause === 'string' ? cause : 'The tracker backend did not return a validation result.');
      } finally {
        running = false;
        if (!stopped) {
          setBusy(false);
          if (refreshQueued) {
            refreshQueued = false;
            void check();
          }
        }
      }
    };
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void check(), 250);
    };
    requestRef.current = (cursor) => void check(cursor);
    // Desktop tracker deltas invalidate the audit. A periodic check also
    // catches a release target passing without any row being edited.
    const desktop = (window as Window & {
      electronAPI?: { on?: (channel: string, listener: () => void) => (() => void) | undefined };
    }).electronAPI;
    const unsubscribe = desktop?.on?.('document-service:tracker-items-changed', schedule);
    const interval = window.setInterval(schedule, 30_000);
    void check();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.clearInterval(interval);
      unsubscribe?.();
      requestRef.current = () => {};
      setBusy(false);
    };
  }, [active, workspacePath, run]);

  return { audit, busy, error: run && !workspacePath ? 'Open the timeline from a local tracker workspace to run live validation.' : error,
    refresh: () => requestRef.current(), loadMore: () => {
    if (audit?.nextCursor) requestRef.current(audit.nextCursor);
  } };
}
