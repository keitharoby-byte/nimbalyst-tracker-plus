import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  TOOL_GET_WITH_COMMENTS,
  TOOL_LIST_COMMENTS,
  TOOL_MILESTONE_REPORT,
  TOOL_VALIDATE_ROLLUPS,
  TOOL_QUERY,
  TOOL_SYNC_TIMELINE,
  TOOL_TRAVERSE,
  type BackendContext,
  type McpToolDescriptor,
  type ReaderMethod,
} from './contracts';
import { TOOL_NAMES_BY_FAMILY, type BackendFamily } from './backendFamilies';
import { NativeTrackerError, safeErrorResult } from './errors';
import { PythonBridge } from './pythonBridge';
import { normalizeTimelineSelector, selectorSnapshotFailure } from './timeline/selector';
import { prepareTimelineSync } from './timeline/sync';
import {
  CUSTOM_FIELDS_DEPTH_PROPERTY,
  DEFAULT_CUSTOM_FIELDS_DEPTH,
  helpedErrorPayload,
  MAX_CUSTOM_FIELDS_DEPTH,
} from './toolUsage';

const COMMENT_ALLOWED_KEYS = new Set(['trackerId', 'limit', 'cursor', 'since', 'order']);
const TIMELINE_ALLOWED_KEYS = new Set(['outputPath', 'includeUnscheduled', 'maxItems', 'from', 'to', 'launch', 'selector', 'maxCustomFieldsDepth']);
const REPORT_ALLOWED_KEYS = new Set(['outputPath', 'milestoneId', 'asOf', 'lookaheadDays', 'maxItems', 'maxCustomFieldsDepth']);
const QUERY_ALLOWED_KEYS = new Set(['where', 'savedQuery', 'sort', 'limit', 'cursor', 'includeArchived', 'includeRelationshipRecords', 'includeTotalCount', 'maxCustomFieldsDepth']);
const TRAVERSE_ALLOWED_KEYS = new Set(['roots', 'membership', 'expand', 'nodeWhere', 'limits', 'failOn', 'savedQuery', 'paginate', 'cursor', 'maxCustomFieldsDepth']);
const MAX_EXISTING_TIMELINE_BYTES = 32 * 1024 * 1024;
const MAX_TIMELINE_ITEMS = 2_500;

const READER_TOOL_BY_METHOD: Record<ReaderMethod, string> = {
  list_comments: TOOL_LIST_COMMENTS,
  get_with_comments: TOOL_GET_WITH_COMMENTS,
  timeline_snapshot: TOOL_SYNC_TIMELINE,
  milestone_report: TOOL_MILESTONE_REPORT,
  validate_rollups: TOOL_VALIDATE_ROLLUPS,
  query_items: TOOL_QUERY,
  traverse_graph: TOOL_TRAVERSE,
};

const PAGINATION_PROPERTIES = {
  trackerId: {
    type: 'string',
    description: 'Native issue key (for example NIM-123) or internal tracker id.',
  },
  limit: {
    type: 'number',
    description: 'Maximum comments to return. Defaults to 20 and is capped at 100.',
    default: 20,
  },
  cursor: {
    type: 'string',
    description: 'Opaque nextCursor returned by an earlier call.',
  },
  since: {
    type: 'string',
    description: 'Optional ISO-8601 lower bound on comment creation time.',
  },
  order: {
    type: 'string',
    enum: ['newest', 'oldest'],
    description: 'Comment order. Defaults to newest.',
    default: 'newest',
  },
};

const TIMELINE_PROPERTIES = {
  outputPath: {
    type: 'string',
    description: 'Workspace-relative .ntimeline file. Defaults to Tracker Timeline.ntimeline.',
    default: 'Tracker Timeline.ntimeline',
  },
  includeUnscheduled: {
    type: 'boolean',
    description: 'Include tracker items without dates in the unscheduled lane.',
    default: true,
  },
  maxItems: {
    type: 'number',
    description: 'Maximum tracker items to project. Defaults to 2500 and is capped at 2500.',
    default: MAX_TIMELINE_ITEMS,
    maximum: MAX_TIMELINE_ITEMS,
  },
  from: {
    type: 'string',
    description: 'Optional ISO-8601 range start.',
  },
  to: {
    type: 'string',
    description: 'Optional ISO-8601 range end.',
  },
  launch: {
    type: 'string',
    description: 'Optional launchKey or launch issue key for a rooted launch snapshot.',
  },
  selector: {
    type: 'object',
    description: 'Optional fail-closed generator selector. launchTags selects tagged seeds plus one-hop relationship boundary endpoints.',
    properties: {
      launchTags: {
        type: 'array',
        minItems: 1,
        maxItems: 8,
        uniqueItems: true,
        items: { type: 'string', minLength: 1, maxLength: 100 },
      },
    },
    required: ['launchTags'],
    additionalProperties: false,
  },
  maxCustomFieldsDepth: CUSTOM_FIELDS_DEPTH_PROPERTY,
};

const TOOL_DESCRIPTORS: McpToolDescriptor[] = [
  {
    name: TOOL_LIST_COMMENTS,
    description: 'Read one bounded page of non-deleted comments from a native tracker item in the current or a directly linked workspace. Linked rows are read-only. Ask Tracker Scribe to add comments or make changes in the owning workspace.',
    scope: 'global',
    inputSchema: {
      type: 'object',
      properties: PAGINATION_PROPERTIES,
      required: ['trackerId'],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_GET_WITH_COMMENTS,
    description: 'Read a native Nimbalyst tracker item and one bounded page of comments. Linked rows identify their owning workspace and are read-only. Ask Tracker Scribe to add comments, create rows, or make updates in a linked workspace.',
    scope: 'global',
    inputSchema: {
      type: 'object',
      properties: PAGINATION_PROPERTIES,
      required: ['trackerId'],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_SYNC_TIMELINE,
    description: 'Project current native tracker items and normalized timeline-link records into a workspace .ntimeline document with schedule health, execution constraints, risk, critical path, validation findings, and provenance. The tracker database is opened read-only.',
    scope: 'global',
    inputSchema: {
      type: 'object',
      properties: TIMELINE_PROPERTIES,
      additionalProperties: false,
    },
  },
  {
    name: TOOL_VALIDATE_ROLLUPS,
    description: 'Validate live workspace roll-ups for open tasks, bugs, and gaps. Checks unique dated release placement, product match, active contributes-to feature links, past targets, and closed releases with open work. Returns counts and paged findings. Uses current tracker records, ignores editor filters, and makes no changes.',
    scope: 'global',
    inputSchema: {
      type: 'object',
      properties: {
        asOf: { type: 'string', description: 'Optional YYYY-MM-DD. Defaults to the current UTC date.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 100 },
        cursor: { type: 'string', description: 'The preceding page’s nextCursor. Restart if the findings change.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_MILESTONE_REPORT,
    description: 'Generate a Markdown milestone report that separates workflow, schedule health, execution constraints, risk, normalized dependencies, and governance validation. The tracker database is read-only.',
    scope: 'global',
    inputSchema: {
      type: 'object',
      properties: {
        outputPath: {
          type: 'string',
          description: 'Workspace-relative .md file. Defaults to Milestone Report.md.',
          default: 'Milestone Report.md',
        },
        milestoneId: {
          type: 'string',
          description: 'Optional milestone issue key or internal id. Omit for all milestones.',
        },
        asOf: {
          type: 'string',
          description: 'Optional ISO-8601 report date. Defaults to today.',
        },
        lookaheadDays: {
          type: 'number',
          description: 'Upcoming-work window. Defaults to 30 and is capped at 365.',
          default: 30,
        },
        maxItems: {
          type: 'number',
          description: 'Maximum tracker items to scan. Defaults to 2,500 and is capped at 2,500.',
          default: 2500,
        },
        maxCustomFieldsDepth: TIMELINE_PROPERTIES.maxCustomFieldsDepth,
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_QUERY,
    description: 'Run a bounded, cursor-paged predicate or saved query over current and directly linked native tracker items in one sort and cursor stream. Completeness contract: page.hasMore and page.continuationRequired are identical booleans derived from page.nextCursor. When true, automatically repeat the identical query with cursor=page.nextCursor and aggregate every page until both are false, unless the user explicitly requested only one page. A truncated page is not a complete result. Relationship records are excluded unless explicitly requested. Linked rows are read-only. Ask Tracker Scribe to make changes in the owning workspace.',
    scope: 'global',
    inputSchema: {
      type: 'object',
      properties: {
        where: { type: 'object', description: 'Validated all/any/not/field predicate clause tree. packetId supports eq, in, and exists.' },
        savedQuery: { type: 'object', description: 'Versioned registry query id and parameter object.' },
        sort: { type: 'array', items: { type: 'object' } },
        limit: { type: 'number', default: 50, minimum: 1, maximum: 200 },
        cursor: { type: 'string', description: 'Opaque page.nextCursor from the immediately preceding page. Keep every other query argument identical and continue until page.continuationRequired is false.' },
        includeArchived: { type: 'boolean', default: false },
        includeRelationshipRecords: { type: 'boolean', default: false },
        includeTotalCount: { type: 'boolean', default: true },
        maxCustomFieldsDepth: TIMELINE_PROPERTIES.maxCustomFieldsDepth,
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_TRAVERSE,
    description: 'Traverse the normalized tracker graph across the current workspace and its configured links from bounded roots or a saved query. For standard or dispatch traversal, set paginate=true, then automatically repeat the identical request with cursor=page.nextCursor and aggregate nodes, receipts, excluded rows, boundaryNodes, and edges until page.hasMore and page.continuationRequired are both false. Both booleans are derived from page.nextCursor. Validation and dispatch admission are computed against the complete result before any page is returned. Never interpret one paged fragment as the complete graph. Composed mode remains fail closed and does not support pagination. This tool never writes tracker data.',
    scope: 'global',
    inputSchema: {
      type: 'object',
      properties: {
        roots: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8 },
        membership: { type: 'object' },
        expand: { type: 'object' },
        nodeWhere: { type: 'object', description: 'Optional member predicate. packetId supports eq, in, and exists.' },
        limits: { type: 'object' },
        failOn: { type: 'object' },
        savedQuery: { type: 'object' },
        paginate: { type: 'boolean', default: false, description: 'For standard or dispatch traversals, expose a byte-safe page and opaque continuation cursor. For dispatch, maxNodes bounds detailed receipts per page and admission is still evaluated globally.' },
        cursor: { type: 'string', description: 'Opaque page.nextCursor from the preceding paged traversal. Keep every other argument identical.' },
        maxCustomFieldsDepth: TIMELINE_PROPERTIES.maxCustomFieldsDepth,
      },
      additionalProperties: false,
    },
  },
];

const TOOL_DESCRIPTORS_BY_FAMILY: Record<BackendFamily, McpToolDescriptor[]> = {
  read: TOOL_DESCRIPTORS.filter((tool) => TOOL_NAMES_BY_FAMILY.read.includes(tool.name as typeof TOOL_NAMES_BY_FAMILY.read[number])),
  projection: TOOL_DESCRIPTORS.filter((tool) => TOOL_NAMES_BY_FAMILY.projection.includes(tool.name as typeof TOOL_NAMES_BY_FAMILY.projection[number])),
};

function ensureWorkspace(workspacePath: string): void {
  if (!path.isAbsolute(workspacePath)) {
    throw new NativeTrackerError({
      code: 'WORKSPACE_UNAVAILABLE',
      message: 'Tracker+ requires an open local workspace.',
    });
  }
}

function rejectUnknown(raw: Record<string, unknown>, allowed: Set<string>): void {
  const unknown = Object.keys(raw).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new NativeTrackerError({
      code: 'INVALID_PARAMS',
      message: `Unknown parameter(s): ${unknown.join(', ')}. Database and workspace paths cannot be supplied by callers.`,
    });
  }
}

function validatedMaxCustomFieldsDepth(params: Record<string, unknown>): number {
  const value = params.maxCustomFieldsDepth ?? DEFAULT_CUSTOM_FIELDS_DEPTH;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_CUSTOM_FIELDS_DEPTH) {
    throw new NativeTrackerError({
      code: 'INVALID_PARAMS',
      message: `maxCustomFieldsDepth must be an integer from 1 through ${MAX_CUSTOM_FIELDS_DEPTH}.`,
    });
  }
  return value;
}

function safeToolError(error: unknown, toolName: string): ReturnType<typeof safeErrorResult> {
  const result = safeErrorResult(error);
  result.error = helpedErrorPayload(result.error, toolName);
  return result;
}

function validatedCommentParams(
  raw: Record<string, unknown> | undefined,
  workspacePath: string,
): Record<string, unknown> {
  const params = raw ?? {};
  rejectUnknown(params, COMMENT_ALLOWED_KEYS);
  ensureWorkspace(workspacePath);
  if (typeof params.trackerId !== 'string' || params.trackerId.trim().length === 0) {
    throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'trackerId is required.' });
  }
  const limit = params.limit === undefined ? 20 : params.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'limit must be an integer from 1 through 100.' });
  }
  if (params.cursor !== undefined && typeof params.cursor !== 'string') {
    throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'cursor must be a string.' });
  }
  if (params.since !== undefined && typeof params.since !== 'string') {
    throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'since must be an ISO-8601 string.' });
  }
  if (params.order !== undefined && params.order !== 'newest' && params.order !== 'oldest') {
    throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'order must be newest or oldest.' });
  }
  return {
    trackerId: params.trackerId.trim(),
    limit,
    ...(params.cursor ? { cursor: params.cursor } : {}),
    ...(params.since ? { since: params.since } : {}),
    order: params.order ?? 'newest',
    workspacePath,
  };
}

function validatedTimelineParams(
  raw: Record<string, unknown> | undefined,
  workspacePath: string,
): Record<string, unknown> {
  const params = raw ?? {};
  rejectUnknown(params, TIMELINE_ALLOWED_KEYS);
  ensureWorkspace(workspacePath);
  const includeUnscheduled = params.includeUnscheduled ?? true;
  const maxItems = params.maxItems ?? MAX_TIMELINE_ITEMS;
  const maxCustomFieldsDepth = validatedMaxCustomFieldsDepth(params);
  if (typeof includeUnscheduled !== 'boolean') {
    throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'includeUnscheduled must be a boolean.' });
  }
  if (typeof maxItems !== 'number' || !Number.isInteger(maxItems) || maxItems < 1 || maxItems > MAX_TIMELINE_ITEMS) {
    throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: `maxItems must be an integer from 1 through ${MAX_TIMELINE_ITEMS}.` });
  }
  for (const field of ['from', 'to'] as const) {
    if (params[field] !== undefined && typeof params[field] !== 'string') {
      throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: `${field} must be an ISO-8601 string.` });
    }
  }
  if (params.launch !== undefined && (typeof params.launch !== 'string' || !params.launch.trim() || params.launch.trim().length > 100)) {
    throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'launch must be a non-empty string of at most 100 characters.' });
  }
  if (params.launch !== undefined && params.selector !== undefined) {
    throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'launch and selector cannot be combined.' });
  }
  let selector;
  try {
    selector = normalizeTimelineSelector(params.selector);
  } catch (error) {
    throw new NativeTrackerError({
      code: 'INVALID_PARAMS',
      message: error instanceof Error ? error.message : 'selector is invalid.',
    });
  }
  return {
    workspacePath,
    includeUnscheduled,
    maxItems,
    maxCustomFieldsDepth,
    outputPath: validatedOutputName(params.outputPath, 'Tracker Timeline.ntimeline', '.ntimeline'),
    ...(params.from ? { from: params.from } : {}),
    ...(params.to ? { to: params.to } : {}),
    ...(typeof params.launch === 'string' ? { launch: params.launch.trim() } : {}),
    ...(selector ? { selector } : {}),
  };
}

function validatedReportParams(
  raw: Record<string, unknown> | undefined,
  workspacePath: string,
): Record<string, unknown> {
  const params = raw ?? {};
  rejectUnknown(params, REPORT_ALLOWED_KEYS);
  ensureWorkspace(workspacePath);
  const lookaheadDays = params.lookaheadDays ?? 30;
  const maxItems = params.maxItems ?? 2500;
  const maxCustomFieldsDepth = validatedMaxCustomFieldsDepth(params);
  if (typeof lookaheadDays !== 'number' || !Number.isInteger(lookaheadDays) || lookaheadDays < 1 || lookaheadDays > 365) {
    throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'lookaheadDays must be an integer from 1 through 365.' });
  }
  if (typeof maxItems !== 'number' || !Number.isInteger(maxItems) || maxItems < 1 || maxItems > 2500) {
    throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'maxItems must be an integer from 1 through 2,500.' });
  }
  for (const field of ['milestoneId', 'asOf'] as const) {
    if (params[field] !== undefined && (typeof params[field] !== 'string' || !params[field].trim())) {
      throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: `${field} must be a non-empty string.` });
    }
  }
  return {
    workspacePath,
    outputPath: validatedOutputName(params.outputPath, 'Milestone Report.md', '.md'),
    lookaheadDays,
    maxItems,
    maxCustomFieldsDepth,
    ...(typeof params.milestoneId === 'string' ? { milestoneId: params.milestoneId.trim() } : {}),
    ...(typeof params.asOf === 'string' ? { asOf: params.asOf.trim() } : {}),
  };
}

function validatedGraphParams(
  raw: Record<string, unknown> | undefined,
  workspacePath: string,
  kind: 'query' | 'traverse',
): Record<string, unknown> {
  const params = raw ?? {};
  rejectUnknown(params, kind === 'query' ? QUERY_ALLOWED_KEYS : TRAVERSE_ALLOWED_KEYS);
  ensureWorkspace(workspacePath);
  const hasSaved = params.savedQuery !== undefined;
  const hasDirect = kind === 'query' ? params.where !== undefined : params.roots !== undefined;
  const maxCustomFieldsDepth = validatedMaxCustomFieldsDepth(params);
  if (hasSaved === hasDirect) {
    throw new NativeTrackerError({
      code: 'INVALID_PARAMS',
      message: kind === 'query'
        ? 'Exactly one of where or savedQuery is required.'
        : 'Exactly one of roots or savedQuery is required.',
    });
  }
  if (hasSaved && (!params.savedQuery || typeof params.savedQuery !== 'object' || Array.isArray(params.savedQuery))) {
    throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'savedQuery must be an object.' });
  }
  if (kind === 'query') {
    if (hasDirect && (!params.where || typeof params.where !== 'object' || Array.isArray(params.where))) {
      throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'where must be a clause object.' });
    }
    if (params.limit !== undefined && (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > 200)) {
      throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'limit must be an integer from 1 through 200.' });
    }
    for (const flag of ['includeArchived', 'includeRelationshipRecords', 'includeTotalCount'] as const) {
      if (params[flag] !== undefined && typeof params[flag] !== 'boolean') {
        throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: `${flag} must be a boolean.` });
      }
    }
  } else {
    if (hasDirect && (!Array.isArray(params.roots) || params.roots.length < 1 || params.roots.length > 8 || params.roots.some((value) => typeof value !== 'string' || !value.trim()))) {
      throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'roots must contain 1 through 8 non-empty strings.' });
    }
    if (params.paginate !== undefined && typeof params.paginate !== 'boolean') {
      throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'paginate must be a boolean.' });
    }
    if (params.cursor !== undefined && (params.paginate !== true || typeof params.cursor !== 'string' || !params.cursor)) {
      throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'cursor requires paginate=true and an opaque non-empty cursor.' });
    }
  }
  return { ...params, maxCustomFieldsDepth, workspacePath };
}

function validatedOutputName(raw: unknown, fallback: string, extension: string): string {
  const value = raw ?? fallback;
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: `outputPath must be a workspace-relative ${extension} file.` });
  }
  const normalized = value.trim().replaceAll('\\', '/');
  if (path.isAbsolute(normalized) || normalized.split('/').some((segment) => segment === '..')) {
    throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'outputPath must stay inside the current workspace.' });
  }
  if (!normalized.toLowerCase().endsWith(extension)) {
    throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: `outputPath must end in ${extension}.` });
  }
  return normalized;
}

async function confinedOutputPath(workspacePath: string, relativePath: string): Promise<string> {
  const workspaceReal = await realpath(workspacePath);
  const target = path.resolve(workspaceReal, relativePath);
  const relative = path.relative(workspaceReal, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    if (!relative) {
      throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'outputPath must name a file.' });
    }
    throw new NativeTrackerError({ code: 'INVALID_PARAMS', message: 'outputPath must stay inside the current workspace.' });
  }
  try {
    const targetInfo = await lstat(target);
    if (targetInfo.isSymbolicLink() || !targetInfo.isFile()) {
      throw new NativeTrackerError({ code: 'OUTPUT_PATH_UNSAFE', message: 'The requested output path is not a regular workspace file.' });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let parentReal: string;
  try {
    parentReal = await realpath(path.dirname(target));
  } catch {
    throw new NativeTrackerError({ code: 'OUTPUT_DIRECTORY_NOT_FOUND', message: 'The requested output directory does not exist.' });
  }
  const parentRelative = path.relative(workspaceReal, parentReal);
  if (parentRelative.startsWith('..') || path.isAbsolute(parentRelative)) {
    throw new NativeTrackerError({ code: 'OUTPUT_PATH_UNSAFE', message: 'The requested output directory resolves outside the workspace.' });
  }
  return target;
}

async function atomicWrite(target: string, content: string): Promise<void> {
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx' });
    await rename(temporary, target);
  } catch {
    throw new NativeTrackerError({
      code: 'OUTPUT_WRITE_FAILED',
      message: 'The generated workspace file could not be written safely.',
    });
  }
}

async function readTimelineShell(target: string): Promise<Record<string, unknown>> {
  try {
    const info = await stat(target);
    if (info.size > MAX_EXISTING_TIMELINE_BYTES) return {};
    const parsed = JSON.parse(await readFile(target, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function readerParams(params: Record<string, unknown>): Record<string, unknown> {
  const { outputPath: _outputPath, ...reader } = params;
  return reader;
}

export async function activateBackend(context: BackendContext, family: BackendFamily): Promise<{
  methods: Record<string, (params?: Record<string, unknown>) => Promise<unknown>>;
  deactivate: () => Promise<void>;
}> {
  const { workspacePath, log, registerMcpTools } = context.services;
  const extensionPath = context.runtimeContext?.extensionPath ?? context.extensionPath;
  if (!extensionPath) throw new Error('The host did not provide the extension installation path.');

  const bridge = new PythonBridge(extensionPath, log);
  const toolDescriptors = TOOL_DESCRIPTORS_BY_FAMILY[family];
  await registerMcpTools(toolDescriptors);
  log('info', `[tracker-plus] addon.activate family=${family} tools=${toolDescriptors.length}`);

  const callReader = async (method: ReaderMethod, params: Record<string, unknown>): Promise<unknown> => {
    const started = Date.now();
    try {
      const result = await bridge.request(method, params);
      log('info', `[tracker-plus] tool.${method} durationMs=${Date.now() - started}`);
      return result;
    } catch (error) {
      const safe = safeToolError(error, READER_TOOL_BY_METHOD[method]);
      log('error', `[tracker-plus] tool.error method=${method} code=${safe.error.code} durationMs=${Date.now() - started}`);
      return safe;
    }
  };

  const callComments = async (method: 'list_comments' | 'get_with_comments', raw?: Record<string, unknown>) => {
    try {
      return await callReader(method, validatedCommentParams(raw, workspacePath));
    } catch (error) {
      return safeToolError(error, READER_TOOL_BY_METHOD[method]);
    }
  };

  const callGraph = async (method: 'query_items' | 'traverse_graph', raw?: Record<string, unknown>) => {
    try {
      return await callReader(method, validatedGraphParams(raw, workspacePath, method === 'query_items' ? 'query' : 'traverse'));
    } catch (error) {
      return safeToolError(error, READER_TOOL_BY_METHOD[method]);
    }
  };

  const syncTimeline = async (raw?: Record<string, unknown>): Promise<unknown> => {
    try {
      const params = validatedTimelineParams(raw, workspacePath);
      const snapshot = await bridge.request('timeline_snapshot', readerParams(params)) as Record<string, unknown>;
      if (params.selector) {
        const failure = selectorSnapshotFailure(snapshot);
        if (failure) throw new NativeTrackerError(failure);
      }
      const target = await confinedOutputPath(workspacePath, String(params.outputPath));
      const existing = await readTimelineShell(target);
      const source = snapshot.source && typeof snapshot.source === 'object' && !Array.isArray(snapshot.source)
        ? snapshot.source as Record<string, unknown>
        : {};
      const selectorGenerationId = typeof source.generationId === 'string' && source.generationId
        ? source.generationId
        : null;
      const prepared = prepareTimelineSync(
        existing,
        snapshot,
        params,
        params.selector && selectorGenerationId ? selectorGenerationId : randomUUID(),
      );
      await atomicWrite(target, `${JSON.stringify(prepared.document, null, 2)}\n`);
      const page = prepared.snapshot.page as Record<string, unknown> | undefined;
      const milestones = prepared.snapshot.milestones as unknown[] | undefined;
      const relationships = prepared.snapshot.relationships as unknown[] | undefined;
      return {
        action: 'timeline-synced',
        file: params.outputPath,
        generatedAt: prepared.snapshot.generatedAt,
        itemCount: page?.returned ?? 0,
        milestoneCount: milestones?.length ?? 0,
        relationshipCount: relationships?.length ?? 0,
        truncated: Boolean(page?.queryTruncated || page?.responseTruncated),
        validation: prepared.validation,
        delta: prepared.delta,
        source: prepared.snapshot.source,
      };
    } catch (error) {
      return safeToolError(error, TOOL_SYNC_TIMELINE);
    }
  };

  const generateReport = async (raw?: Record<string, unknown>): Promise<unknown> => {
    try {
      const params = validatedReportParams(raw, workspacePath);
      const report = await bridge.request('milestone_report', readerParams(params)) as Record<string, unknown>;
      const markdown = typeof report.markdown === 'string' ? report.markdown : '# Milestone report\n';
      const target = await confinedOutputPath(workspacePath, String(params.outputPath));
      await atomicWrite(target, markdown.endsWith('\n') ? markdown : `${markdown}\n`);
      return {
        action: 'milestone-report-generated',
        file: params.outputPath,
        generatedAt: report.generatedAt,
        asOf: report.asOf,
        lookaheadDays: report.lookaheadDays,
        milestones: report.milestones,
        validation: report.validation,
        page: report.page,
        detailsTruncated: report.detailsTruncated ?? false,
        markdown,
        source: report.source,
      };
    } catch (error) {
      return safeToolError(error, TOOL_MILESTONE_REPORT);
    }
  };

  const methods: Record<string, (params?: Record<string, unknown>) => Promise<unknown>> = family === 'read'
    ? {
        [TOOL_LIST_COMMENTS]: async (params?: Record<string, unknown>) => await callComments('list_comments', params),
        [TOOL_GET_WITH_COMMENTS]: async (params?: Record<string, unknown>) => await callComments('get_with_comments', params),
        [TOOL_QUERY]: async (params?: Record<string, unknown>) => await callGraph('query_items', params),
        [TOOL_TRAVERSE]: async (params?: Record<string, unknown>) => await callGraph('traverse_graph', params),
      }
    : {
        [TOOL_SYNC_TIMELINE]: syncTimeline,
        [TOOL_MILESTONE_REPORT]: generateReport,
        [TOOL_VALIDATE_ROLLUPS]: async (raw = {}) => {
          try {
            rejectUnknown(raw, new Set(['asOf', 'limit', 'cursor']));
            ensureWorkspace(workspacePath);
            return await callReader('validate_rollups', { ...raw, workspacePath });
          } catch (error) {
            return safeToolError(error, TOOL_VALIDATE_ROLLUPS);
          }
        },
      };

  return {
    methods,
    deactivate: async () => {
      await bridge.stop();
      log('info', `[tracker-plus] addon.deactivate family=${family}`);
    },
  };
}
