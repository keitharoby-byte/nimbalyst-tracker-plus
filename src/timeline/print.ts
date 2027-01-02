
const PRINT_WIDTH = 960; // Letter landscape with half-inch margins, in CSS pixels.
const SVG_NS = 'http://www.w3.org/2000/svg';
let printSequence = 0;

interface PrintOptions {
  labelWidth?: number;
  section?: string;
  releaseTitle?: string;
  breakBefore?: boolean;
}

/** Print a copy of the active view, outside the host's scrollable editor. */
export function printTimelineView(editor: HTMLElement, title: string, subtitle: string): void {
  const view = editor.ownerDocument.defaultView;
  if (!view || editor.ownerDocument.body.classList.contains('nt-print-active')) return;
  const cleanUp = prepareTimelinePrint(editor, title, subtitle);
  view.addEventListener('afterprint', cleanUp, { once: true });
  try {
    view.print();
  } catch (error) {
    view.removeEventListener('afterprint', cleanUp);
    cleanUp();
    throw error;
  }
}

export function prepareTimelinePrint(
  editor: HTMLElement, title: string, subtitle: string, scale = 1, options: PrintOptions = {},
): () => void {
  const owner = editor.ownerDocument;
  const copy = editor.cloneNode(true) as HTMLElement;
  copy.classList.add('nt-printout');
  if (options.breakBefore) copy.classList.add('nt-print-release-start');
  copy.querySelectorAll('.nt-product-mark, .nt-tabs, .nt-toolbar-actions, .nt-details, .nt-rollup-toggle, .nt-label-resize')
    .forEach((element) => element.remove());
  const heading = copy.querySelector('.nt-subtitle');
  if (heading) heading.textContent = subtitle;

  if (options.section) {
    copy.querySelectorAll('.nt-metrics, .nt-watermark').forEach((element) => element.remove());
    if (options.releaseTitle) {
      const releaseTitle = copy.querySelector('.nt-title');
      if (releaseTitle) releaseTitle.textContent = options.releaseTitle;
    } else {
      copy.querySelector('.nt-toolbar')?.remove();
    }
    const sectionHeading = owner.createElement('h2');
    sectionHeading.textContent = options.section;
    sectionHeading.className = 'nt-print-section-heading';
    copy.querySelector('.nt-workspace')?.prepend(sectionHeading);
  }

  const timeline = copy.querySelector<HTMLElement>('.nt-timeline-table');
  const graph = editor.querySelector('.nt-graph');
  let fit = 1;
  if (timeline) {
    const labelWidth = options.labelWidth ?? 400;
    const width = paginateTimeline(timeline, labelWidth);
    if (width) fit = Math.min(1, PRINT_WIDTH / width);
  }
  if (graph) {
    const { width, height } = graph.getBoundingClientRect();
    fit = Math.min(1, PRINT_WIDTH / width, 540 / height);
  }
  copy.style.setProperty('--nt-print-scale', String(fit * scale));

  const originalTitle = owner.title;
  owner.title = title;
  owner.body.append(copy);
  owner.body.classList.add('nt-print-active');
  return () => {
    copy.remove();
    if (owner.body.querySelector(':scope > .nt-printout')) return;
    owner.body.classList.remove('nt-print-active');
    owner.title = originalTitle;
  };
}

/** A print row contains its title, grid, and slice of the overlays. */
function paginateTimeline(timeline: HTMLElement, labelWidth: number): number {
  const owner = timeline.ownerDocument;
  const labelHead = timeline.querySelector<HTMLElement>('.nt-timeline-header.nt-sticky-label');
  const dateHead = timeline.querySelector<HTMLElement>('.nt-time-header');
  if (!labelHead || !dateHead) return 0;
  const gridWidth = parseFloat(dateHead.style.width);
  const labels = Array.from(timeline.querySelectorAll<HTMLElement>('.nt-row-label'));
  const grids = Array.from(timeline.querySelectorAll<HTMLElement>('.nt-grid-row'));
  const rowHeight = timeline.closest('.compact') ? 34 : 58;
  const boxes = Array.from(timeline.querySelectorAll<HTMLElement>('.nt-container')).map((element) => ({
    element, first: Number(element.dataset.firstRow), last: Number(element.dataset.lastRow),
  }));
  const connectors = timeline.querySelector<SVGSVGElement>('svg.nt-dependencies');
  const connectorId = 'nt-print-connector-' + (++printSequence);
  const routed = Array.from(connectors?.children ?? []).map((element, index) => ({
    element, id: connectorId + '-' + index,
    first: Number(element.getAttribute('data-first-row')), last: Number(element.getAttribute('data-last-row')),
  })).sort((a, b) => a.first - b.first);
  const table = owner.createElement('table');
  table.className = 'nt-print-table';
  table.style.width = (labelWidth + gridWidth) + 'px';
  table.style.setProperty('--nt-print-row-height', rowHeight + 'px');
  const columns = owner.createElement('colgroup');
  for (const width of [labelWidth, gridWidth]) {
    const column = owner.createElement('col');
    column.style.width = width + 'px';
    columns.append(column);
  }
  table.append(columns);
  const header = table.createTHead().insertRow();
  for (const content of [labelHead, dateHead]) {
    const cell = owner.createElement('th');
    cell.scope = 'col';
    cell.append(content);
    header.append(cell);
  }
  const body = table.createTBody();

  if (routed.length) {
    const definitions = owner.createElementNS(SVG_NS, 'svg');
    definitions.setAttribute('width', '0');
    definitions.setAttribute('height', '0');
    definitions.setAttribute('aria-hidden', 'true');
    definitions.setAttribute('class', 'nt-dependencies nt-print-definitions');
    const defs = owner.createElementNS(SVG_NS, 'defs');
    for (const { element, id } of routed) {
      element.id = id;
      defs.append(element);
    }
    definitions.append(defs);
    timeline.before(definitions);
  }

  const active = new Set<typeof boxes[number]>();
  const activeConnectors = new Set<typeof routed[number]>();
  let start = 0;
  let startConnector = 0;
  labels.forEach((label, index) => {
    const grid = grids[index];
    if (!grid) return;
    const row = body.insertRow();
    row.insertCell().append(label);
    const chart = row.insertCell();
    chart.className = 'nt-print-grid-cell';

    while (start < boxes.length && boxes[start]!.first === index) active.add(boxes[start++]!);
    for (const box of active) {
      const segment = box.element.cloneNode(false) as HTMLElement;
      segment.style.removeProperty('height');
      segment.style.removeProperty('top');
      segment.classList.add('nt-print-box');
      if (box.first === index) segment.classList.add('nt-print-box-start');
      if (box.last === index) {
        segment.classList.add('nt-print-box-end');
        active.delete(box);
      }
      chart.append(segment);
    }

    chart.append(grid);
    while (startConnector < routed.length && routed[startConnector]!.first === index) {
      activeConnectors.add(routed[startConnector++]!);
    }
    if (activeConnectors.size) {
      const svg = owner.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('class', 'nt-dependencies nt-print-connector-slice');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('viewBox', '0 ' + (index * rowHeight) + ' ' + gridWidth + ' ' + rowHeight);
      svg.setAttribute('preserveAspectRatio', 'none');
      for (const route of activeConnectors) {
        const use = owner.createElementNS(SVG_NS, 'use');
        use.setAttribute('href', '#' + route.id);
        svg.append(use);
        if (route.last === index) activeConnectors.delete(route);
      }
      chart.append(svg);
    }
  });
  timeline.replaceWith(table);
  return labelWidth + gridWidth;
}
