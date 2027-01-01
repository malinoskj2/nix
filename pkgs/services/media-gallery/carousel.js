const unsorted = 'Media';
const visibleSteps = 5;

export function defaultView(items) {
  if (!items.length) return undefined;
  return items.every(item => item.kind === 'image') ? 'carousel' : 'gallery';
}

export function headline({ id, caption, name }) {
  const title = (caption || name).trim();
  const numbered = `${id}. `;
  return title.startsWith(numbered) ? title.slice(numbered.length).trim() || title : title;
}

export function captionLines({ status, ask, note }) {
  const lines = (note || '').replace(/([.!?])\s+(?=[A-Z][a-z]+: )/gu, '$1\n').split(/\n+/u).map(line => line.trim()).filter(Boolean)
    .map(line => {
      const [, label, text] = /^([A-Z][a-z]+): (.+)$/u.exec(line) || [];
      return label ? { label, text } : { label: '', text: line };
    });
  const label = status === 'review' ? 'Needs review' : status === 'new' ? 'New' : '';
  if (ask) lines.unshift({ label, text: ask });
  else if (status === 'review') lines.unshift({ label, text: '' });
  return lines;
}

export function altText(item) {
  const [line] = captionLines({ note: item.note });
  return line ? `${headline(item)} · ${line.text}` : headline(item);
}

export function generationText(generation) {
  const { model, seed, width, height, duration, prompt, negative_prompt: negative, parameters } = generation;
  const facts = [model, `Seed ${seed ?? 'unreported'}`, width && height ? `Requested ${width}×${height}` : '',
    duration === undefined ? '' : `Took ${duration} s`].filter(Boolean).join(' · ');
  const settings = Object.entries(parameters || {}).map(([name, value]) => `${name}: ${value}`).join('\n');
  return [prompt ? `${facts}\n${prompt}` : facts, negative ? `Negative · ${negative}` : '', settings].filter(Boolean).join('\n\n');
}

export function slideRuns(groups, sectionOrder = []) {
  return groups.flatMap(group => {
    const parts = new Map(sectionOrder.map(name => [name, []]));
    for (const item of group.items) {
      const section = item.section || unsorted;
      if (!parts.has(section)) parts.set(section, []);
      parts.get(section).push(item);
    }
    return [...parts].filter(([, items]) => items.length).map(([section, items]) => {
      const named = section !== unsorted && section !== group.label;
      const label = !named ? group.label : groups.length > 1 ? `${group.label} · ${section}` : section;
      return { group: group.key, label, items };
    });
  });
}

export function nearbySteps(items, item) {
  const start = Math.min(items.indexOf(item) - Math.floor(visibleSteps / 2), items.length - visibleSteps);
  const first = Math.max(0, start);
  return items.slice(first, first + visibleSteps).map(({ id }) => id);
}
