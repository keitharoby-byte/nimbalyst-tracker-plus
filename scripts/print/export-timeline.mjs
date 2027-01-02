import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: 'boolean' },
    mode: { type: 'string' },
    zoom: { type: 'string' },
    scale: { type: 'string', default: '100' },
    'label-width': { type: 'string' },
    'page-per': { type: 'string' },
    release: { type: 'string', multiple: true },
    browser: { type: 'string' },
  },
});
if (values.help) {
  console.log('Usage: node export-timeline.mjs INPUT.ntimeline OUTPUT.pdf [--scale 25..100] [--label-width 220..600] [--page-per release] [--zoom day|week|month] [--mode timeline|graph|report] [--release KEY]... [--browser PATH]');
  process.exit(0);
}

async function exportTimeline() {
  const [input, output] = positionals;
  const scale = Number(values.scale);
  const pagePer = values['page-per'];
  const labelWidth = values['label-width'] === undefined ? undefined : Number(values['label-width']);
  if (positionals.length !== 2 || !input.toLowerCase().endsWith('.ntimeline') || !output.toLowerCase().endsWith('.pdf')) {
    throw new Error('Supply an input .ntimeline file and an output .pdf file. Use --help for options.');
  }
  if (!Number.isInteger(scale) || scale < 25 || scale > 100) throw new Error('--scale must be an integer from 25 through 100 (percent of fit).');
  if (labelWidth !== undefined && (!Number.isInteger(labelWidth) || labelWidth < 220 || labelWidth > 600)) {
    throw new Error('--label-width must be an integer from 220 through 600 (pixels before fit).');
  }
  if (values.mode && !['timeline', 'graph', 'report'].includes(values.mode)) throw new Error('--mode must be timeline, graph, or report.');
  if (pagePer !== undefined && pagePer !== 'release') throw new Error('--page-per must be release.');
  if (pagePer && values.mode && values.mode !== 'timeline') throw new Error('--page-per release requires Timeline mode.');
  if (values.zoom && !['day', 'week', 'month'].includes(values.zoom)) throw new Error('--zoom must be day, week, or month.');
  if ((await stat(input)).size > 32 * 1024 * 1024) throw new Error('The input timeline exceeds 32 MiB.');
  const timeline = JSON.parse((await readFile(input, 'utf8')).replace(/^\uFEFF/, ''));
  if (timeline?.version !== 2 || !Array.isArray(timeline.snapshot?.items)) throw new Error('Expected a version 2 timeline snapshot.');
  if (values.zoom) timeline.view = { ...timeline.view, zoom: values.zoom, fitToWidth: false };
  if (values.release) {
    const releases = timeline.snapshot.items.filter((item) => item?.primaryType === 'release');
    for (const ref of values.release) {
      if (!releases.some((item) => item.id === ref || item.issueKey === ref)) throw new Error(`Release ${ref} is missing from the snapshot.`);
    }
    timeline.filters = { ...timeline.filters, releases: values.release };
  }
  const browser = values.browser || [
    ...[process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean).flatMap((base) => [
      join(base, 'Microsoft/Edge/Application/msedge.exe'),
      join(base, 'Google/Chrome/Application/chrome.exe'),
    ]),
    '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find(existsSync);
  if (!browser) throw new Error('Install Chrome or Edge, or supply its executable with --browser.');

  const [renderer, styles] = await Promise.all([
    readFile(new URL('./renderer.js', import.meta.url), 'utf8'),
    readFile(new URL('../index.css', import.meta.url), 'utf8'),
  ]);
  const folder = await mkdtemp(join(tmpdir(), 'tracker-timeline-print-'));
  try {
    const html = join(folder, 'timeline.html');
    const pdf = join(folder, 'timeline.pdf');
    const data = JSON.stringify({ timeline: JSON.stringify(timeline), mode: pagePer ? 'timeline' : values.mode, scale: scale / 100, labelWidth, pagePer }).replaceAll('<', '\\u003c');
    await writeFile(html, `<!doctype html><meta charset="utf-8"><title>Tracker Plus render incomplete</title><style>${styles}</style>
      <div id="print-root"></div><script id="print-input" type="application/json">${data}</script>
      <script>${renderer.replace(/<\/script/gi, '<\\/script')}</script>`, { encoding: 'utf8', flag: 'wx' });
    await promisify(execFile)(browser, [
      '--headless', '--disable-gpu', '--disable-background-networking', '--no-pdf-header-footer',
      `--user-data-dir=${join(folder, 'profile')}`, `--print-to-pdf=${pdf}`, pathToFileURL(html).href,
    ], { timeout: 90_000, windowsHide: true });
    const artifact = await readFile(pdf);
    if (!artifact.subarray(0, 5).equals(Buffer.from('%PDF-')) || artifact.includes('/Title (Tracker Plus render incomplete)')) {
      throw new Error('The browser did not finish rendering the timeline.');
    }
    await copyFile(pdf, resolve(output));
    console.log(`Exported ${output} at ${scale}% of fit.`);
  } finally {
    // Only remove the private directory returned by mkdtemp for this export.
    await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

try {
  await exportTimeline();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
