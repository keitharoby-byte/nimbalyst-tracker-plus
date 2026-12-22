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

export function prepareTimelinePrint(editor: HTMLElement, title: string, subtitle: string, scale = 1): () => void {
  const owner = editor.ownerDocument;
  const copy = editor.cloneNode(true) as HTMLElement;
  copy.classList.add('nt-printout');
  copy.querySelectorAll('.nt-product-mark, .nt-tabs, .nt-toolbar-actions, .nt-details, .nt-rollup-toggle')
    .forEach((element) => element.remove());
  const heading = copy.querySelector('.nt-subtitle');
  if (heading) heading.textContent = subtitle;

  const timeline = editor.querySelector('.nt-timeline-table');
  const graph = editor.querySelector('.nt-graph');
  // Letter landscape with half-inch margins, in CSS pixels.
  const printWidth = 960;
  let fit = 1;
  if (timeline) fit = Math.min(1, printWidth / timeline.scrollWidth);
  if (graph) {
    const { width, height } = graph.getBoundingClientRect();
    fit = Math.min(1, printWidth / width, 540 / height);
  }
  copy.style.setProperty('--nt-print-scale', String(fit * scale));

  const originalTitle = owner.title;
  owner.title = title;
  owner.body.append(copy);
  owner.body.classList.add('nt-print-active');
  return () => {
    owner.body.classList.remove('nt-print-active');
    owner.title = originalTitle;
    copy.remove();
  };
}
