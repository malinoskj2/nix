import { Annotator, describe } from './annotate.js';
import { announcement, append, mediaUrl, node } from './shared-review-dom.js';

const wrap = (className, ...children) => append(node('div', '', { className }), ...children);
const button = (text, props = {}) => node('button', text, { type: 'button', ...props });

function picker(title, assets, empty) {
  const select = node('select');
  if (empty) select.append(node('option', empty, { value: '' }));
  for (const asset of assets) select.append(node('option', asset.label, { value: asset.key }));
  return { element: append(node('label', title), select), select };
}

function entries(review) {
  return review.rounds.flatMap((round, index) => round.options.flatMap(option => option.assets.map(asset => ({
    asset, round, option, key: `${round.id}/${asset.file}`, url: mediaUrl(review, round, asset),
    label: `Round ${index + 1} · ${option.label} · ${asset.name}`,
  })))).reverse();
}

function markup(controls, current) {
  const tools = ['circle', 'arrow', 'note'].map(tool => button({ circle: '◯ Circle', arrow: '↗ Arrow', note: '✎ Note' }[tool], { value: tool, ariaPressed: 'false' }));
  const undo = button('Undo');
  const clear = button('Clear');
  const pin = node('input', '', { maxLength: 500, placeholder: 'Note at the pin', autocomplete: 'off' });
  pin.setAttribute('aria-label', 'Pin note');
  const add = button('Add pin note');
  const pinForm = append(node('div', '', { className: 'pin-form', hidden: true }), pin, add);
  const text = node('textarea', '', { maxLength: 8000, rows: 2, placeholder: 'What should change? (optional when the marks say it)' });
  const submit = button('Save marked note', { type: 'submit', className: 'primary' });
  const message = announcement();
  const listing = node('ol', '', { className: 'marks-list' });
  const form = append(node('form', '', { className: 'fields markup-form' }),
    append(node('div', '', { className: 'toolbar', role: 'toolbar', ariaLabel: 'Mark-up tools' }), ...tools, undo, clear),
    pinForm, listing, append(node('label', 'Note for the agent'), text), wrap('actions', submit), message);
  let pending;

  function refresh() {
    const annotator = current();
    const shapes = annotator?.shapes ?? [];
    listing.replaceChildren(...shapes.map(shape => node('li', describe(shape))));
    undo.disabled = !annotator?.canUndo;
    clear.disabled = submit.disabled = !shapes.length;
  }
  function select(tool) {
    current()?.setTool(tool);
    for (const control of tools) control.setAttribute('aria-pressed', String(control.value === tool));
  }
  for (const control of tools) control.addEventListener('click', () => select(control.value));
  undo.addEventListener('click', () => current()?.undo());
  clear.addEventListener('click', () => current()?.clear());
  function placePin() {
    if (pending && pin.value.trim()) current()?.add({ type: 'note', ...pending, text: pin.value.trim() });
    pending = undefined;
    pinForm.hidden = true;
  }
  add.addEventListener('click', placePin);
  pin.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      placePin();
    } else if (event.key === 'Escape') {
      pending = undefined;
      pinForm.hidden = true;
    }
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (event.submitter !== submit) return;
    const annotator = current();
    if (!annotator?.shapes.length) return;
    submit.disabled = true;
    message.textContent = '';
    try {
      await controls.save(annotator.shapes, text.value);
      text.value = '';
    } catch (error) {
      message.textContent = error.message;
      submit.disabled = false;
    }
  });
  return {
    element: form,
    attach: annotator => {
      select(tools.find(control => control.getAttribute('aria-pressed') === 'true')?.value ?? 'circle');
      refresh();
      return annotator;
    },
    changed: refresh,
    askNote: at => {
      pending = at;
      pin.value = '';
      pinForm.hidden = false;
      pin.focus();
    },
  };
}

function stills(pair, controls, shown) {
  const stage = wrap('still-stage');
  const zoom = node('select');
  for (const value of [.5, 1, 1.5, 2, 3, 4]) {
    zoom.append(node('option', value === 1 ? 'Fit' : `${value * 100}% of fit`, { value: String(value) }));
  }
  zoom.value = '1';
  const output = node('output', '', { className: 'muted' });
  const images = pair.map(entry => node('img', '', { src: entry.url, alt: entry.label }));
  const buttons = ['A', 'B'].slice(0, pair.length).map(name => button(`Show ${name}`));
  let selected = 0;
  let scale = 1;

  function layout() {
    const width = Math.max(...images.map(image => image.naturalWidth));
    const height = Math.max(...images.map(image => image.naturalHeight));
    if (!width || !height) return;
    scale = Math.min(stage.clientWidth / width, stage.clientHeight / height, 1) * Number(zoom.value);
    for (const image of images) image.style.width = `${image.naturalWidth * scale}px`;
    output.textContent = `${Math.round(scale * 100)}% of original size`;
  }

  let annotator;
  const editing = controls.editable && !shown ? markup({
    save: (shapes, text) => controls.save(pair[selected].round.id, { option: pair[selected].option.id, asset: pair[selected].asset.file, shapes, text }),
  }, () => annotator) : undefined;

  function show(index) {
    const image = images[index];
    if (!image) return;
    const current = images[selected];
    const left = stage.scrollLeft + stage.clientWidth / 2 - current.offsetWidth / 2;
    const top = stage.scrollTop + stage.clientHeight / 2 - current.offsetHeight / 2;
    selected = index;
    annotator?.destroy();
    stage.replaceChildren(image);
    annotator = new Annotator(image, {
      shapes: shown ?? [],
      onChange: () => editing?.changed(),
      onNote: at => editing?.askNote(at),
    });
    editing?.attach(annotator);
    stage.scrollLeft = left - stage.clientWidth / 2 + image.offsetWidth / 2;
    stage.scrollTop = top - stage.clientHeight / 2 + image.offsetHeight / 2;
    buttons.forEach((control, choice) => control.setAttribute('aria-pressed', String(choice === index)));
  }

  const observer = new ResizeObserver(layout);
  observer.observe(stage);
  images.forEach(image => image.addEventListener('load', layout));
  buttons.forEach((control, index) => control.addEventListener('click', () => show(index)));
  zoom.addEventListener('change', layout);
  show(0);
  const element = wrap('', wrap('toolbar', ...buttons, append(node('label', 'Zoom '), zoom), output), stage);
  if (editing) element.append(editing.element);
  else if (shown) element.append(node('p', 'Showing the marks saved with this note.', { className: 'muted' }));
  return {
    element,
    close: () => {
      observer.disconnect();
      annotator?.destroy();
    },
  };
}

function mediaClock(pair, initialTime) {
  const videos = pair.map(entry => node('video', '', {
    src: entry.url, preload: 'auto', playsInline: true, muted: true,
  }));
  const [lead, peer] = videos;
  const stage = wrap('clip-stage', ...videos.map((video, index) =>
    append(node('div'), node('p', index === 0 ? 'Clip A' : 'Clip B', { className: 'muted' }), video)));
  const play = button('Play', { disabled: true });
  const scrub = node('input', '', { type: 'range', min: '0', step: '.001', value: '0', max: '0', disabled: true });
  scrub.setAttribute('aria-label', 'Playback time');
  const time = node('output', '0.000 s');
  const failure = announcement();
  const displayed = new Map();
  let frame;
  let playing = false;
  let command = 0;

  function limit() {
    return Math.min(...videos.map(video => video.duration).filter(Number.isFinite));
  }

  function position() {
    scrub.value = String(lead.currentTime);
    time.textContent = `${lead.currentTime.toFixed(3)} s`;
  }

  function pause() {
    command += 1;
    playing = false;
    for (const video of videos) video.pause();
    if (frame !== undefined) cancelAnimationFrame(frame);
    play.textContent = 'Play';
    position();
  }

  function tick() {
    position();
    if (lead.currentTime >= limit() || videos.some(video => video.ended)) {
      pause();
      return;
    }
    if (peer && !peer.seeking) {
      const drift = lead.currentTime - peer.currentTime;
      if (Math.abs(drift) > .12) peer.currentTime = lead.currentTime;
      peer.playbackRate = Math.max(.95, Math.min(1.05, 1 + drift));
    }
    if (playing) frame = requestAnimationFrame(tick);
  }

  function seek(seconds) {
    for (const video of videos) {
      if (video.readyState) video.currentTime = Math.min(seconds, video.duration);
    }
    position();
  }

  function ready() {
    if (videos.some(video => video.readyState < 1) || !Number.isFinite(limit())) return;
    scrub.max = String(limit());
    play.disabled = scrub.disabled = false;
    seek(initialTime ?? 0);
  }

  for (const video of videos) {
    video.addEventListener('loadedmetadata', ready, { once: true });
    video.addEventListener('seeked', position);
    video.addEventListener('ended', pause);
    video.addEventListener('error', () => { pause(); failure.textContent = 'This browser could not play the selected clip.'; });
    if (video.requestVideoFrameCallback) {
      const onFrame = (_clock, metadata) => {
        displayed.set(video, metadata.mediaTime);
        video.frameCallback = video.requestVideoFrameCallback(onFrame);
      };
      video.frameCallback = video.requestVideoFrameCallback(onFrame);
    }
  }

  play.addEventListener('click', async () => {
    if (playing) {
      pause();
      return;
    }
    if (lead.currentTime >= limit()) seek(0);
    if (peer) {
      peer.currentTime = lead.currentTime;
      peer.playbackRate = 1;
    }
    playing = true;
    const attempt = ++command;
    play.textContent = 'Pause';
    try {
      await Promise.all(videos.map(video => video.play()));
      if (attempt === command) tick();
    } catch {
      if (attempt !== command) return;
      pause();
      failure.textContent = 'Playback could not start.';
    }
  });
  scrub.addEventListener('input', () => seek(Number(scrub.value)));
  return {
    element: wrap('', stage, wrap('timeline', play, scrub, time), failure),
    frameAt: index => {
      pause();
      const video = videos[index];
      if (!video?.readyState || video.seeking) return undefined;
      return displayed.get(video) ?? video.currentTime;
    },
    close: () => {
      pause();
      for (const video of videos) {
        if (video.frameCallback !== undefined) video.cancelVideoFrameCallback(video.frameCallback);
        video.removeAttribute('src');
        video.load();
      }
    },
  };
}

function frameNote(pair, clock, save) {
  const form = node('form', '', { className: 'fields note-form' });
  const slot = picker('Clip for note', pair, '');
  const text = node('textarea', '', { maxLength: 8000, required: true });
  const submit = button('Save note at frame', { type: 'submit' });
  const message = announcement();
  append(form, slot.element, append(node('label', 'Frame note'), text), wrap('actions', submit), message);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const index = slot.select.selectedIndex;
    const entry = pair[index];
    const time = clock.frameAt(index);
    if (time === undefined) {
      message.textContent = 'Wait for the selected frame to finish loading.';
      return;
    }
    submit.disabled = true;
    try {
      await save(entry.round.id, { option: entry.option.id, asset: entry.asset.file, time, text: text.value });
      text.value = '';
    } catch (error) {
      message.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  return form;
}

export function compare(review, controls) {
  const assets = entries(review);
  const notes = new Map(review.rounds.flatMap(round =>
    round.notes.map(note => [note.id, { ...note, key: `${round.id}/${note.asset}` }])));
  const a = picker('A', assets, '');
  const b = picker('B', assets, 'No second asset');
  b.select.value = assets.find(entry => entry !== assets[0] && entry.asset.kind === assets[0].asset.kind)?.key ?? '';
  const panel = node('div');
  const element = append(node('details', '', { className: 'compare' }), node('summary', 'Compare, mark up an image or annotate a clip'),
    wrap('compare-select', a.element, b.element), panel);
  let active;

  function render(time, shapes) {
    active?.close();
    active = undefined;
    panel.replaceChildren();
    if (!element.open) return;
    const first = assets.find(entry => entry.key === a.select.value);
    const second = assets.find(entry => entry.key === b.select.value);
    if (second && first.asset.kind !== second.asset.kind) {
      panel.append(node('p', 'Choose two stills or two clips to compare.'));
      return;
    }
    const pair = second ? [first, second] : [first];
    if (first.asset.kind === 'video') {
      const clock = mediaClock(pair, time);
      active = clock;
      panel.append(clock.element);
      if (controls.editable) panel.append(frameNote(pair, clock, controls.save));
    } else {
      active = stills(pair, controls, shapes);
      panel.append(active.element);
    }
  }
  element.addEventListener('toggle', () => {
    if (!element.open || !active) render();
  });
  for (const field of [a, b]) field.select.addEventListener('change', () => render());
  return {
    element,
    openNote: id => {
      const note = notes.get(id);
      if (!note) return false;
      a.select.value = note.key;
      b.select.value = '';
      element.open = true;
      render(note.time, note.shapes);
      return true;
    },
    close: () => active?.close(),
  };
}
