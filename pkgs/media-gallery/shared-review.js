import { copyText, describe } from './annotate.js';
import {
  announcement, append, forgetControl, mediaUrl, node, noticeLabels, postJson, rememberKey, reviewerKey,
} from './shared-review-dom.js';
import { compare } from './shared-compare.js';

const main = document.querySelector('#main');
const segments = location.pathname.split('/').filter(Boolean).slice(1);
rememberKey();
const forget = forgetControl(() => void refresh(true));
if (forget) document.querySelector('.topbar nav')?.append(forget);

const link = (text, href, className = '') => node('a', text, { href, className });
const section = (className = '') => node('section', '', { className });
const copy = text => node('p', text, { className: 'copy' });
const button = (text, properties = {}) => node('button', text, { type: 'button', ...properties });
const reviewUrl = (value, fragment = '') => `/reviews/${value.repo}/${value.change}/${fragment}`;
const repoUrl = repo => `/reviews/${repo}/`;
const apiUrl = (value, suffix = '') => `/api/reviews/${value.repo}/${value.change}${suffix}`;
const timestamp = value => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const labels = { pending: 'Needs review', approved: 'Approved', changes: 'Changes requested' };
const status = round => round.decision?.kind ?? 'pending';

async function request(url, payload) {
  if (payload !== undefined) return postJson(url, payload);
  const response = await fetch(url);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? 'Could not load the review.');
  return data;
}

const seconds = value => value < 60 ? `${Number(value.toFixed(value < 10 ? 2 : 1))} s` : `${Math.floor(value / 60)} min ${Math.round(value % 60)} s`;

function copyButton(text, label) {
  const control = button('Copy', { className: 'copy-button', ariaLabel: `Copy ${label}` });
  control.addEventListener('click', async () => {
    control.textContent = await copyText(text) ? 'Copied' : 'Copy failed';
    setTimeout(() => { control.textContent = 'Copy'; }, 1600);
  });
  return control;
}

function generationDetails(generation, error) {
  const details = node('details', '', { className: 'generation' });
  details.append(append(node('summary', 'Generation '), node('b', generation.model ?? (error ? 'unreadable' : ''))));
  const list = node('dl');
  const row = (label, value, copy) => list.append(node('dt', label), append(node('dd'), value, ...(copy ? [copy] : [])));
  if (error) row('Not shown', node('span', error));
  if (generation.model) row('Model', node('span', generation.model));
  if (generation.prompt) row('Prompt', node('span', generation.prompt), copyButton(generation.prompt, 'prompt'));
  if (generation.negative_prompt) row('Negative', node('span', generation.negative_prompt), copyButton(generation.negative_prompt, 'negative prompt'));
  if (generation.seed !== undefined) row('Seed', node('code', generation.seed), copyButton(generation.seed, 'seed'));
  if (generation.width && generation.height) row('Requested', node('span', `${generation.width}×${generation.height}`));
  if (generation.duration !== undefined) row('Took', node('span', seconds(generation.duration)));
  const parameters = Object.entries(generation.parameters ?? {});
  if (parameters.length) {
    row('Settings', append(node('div', '', { className: 'params' }), ...parameters.flatMap(([name, value]) => [node('span', name), node('span', String(value))])));
  }
  details.append(list);
  return details;
}

function badge(kind) {
  return node('span', labels[kind], { className: `badge ${kind}` });
}

function changeList(changes, showRepo) {
  const rows = node('ul', '', { className: 'change-list' });
  for (const change of changes) {
    const title = append(node('span'), node('strong', change.title), node('small', showRepo ? change.repo : timestamp(change.submitted)));
    rows.append(append(node('li', '', { className: 'change-row' }),
      append(link('', reviewUrl(change)), title, badge(change.status))));
  }
  return rows;
}

function repoList(changes) {
  const groups = new Map();
  for (const change of changes) {
    const group = groups.get(change.repo) ?? [];
    group.push(change);
    groups.set(change.repo, group);
  }
  const list = node('ul', '', { className: 'repo-list' });
  for (const [repo, entries] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const pending = entries.filter(change => change.status === 'pending').length;
    const row = append(link('', repoUrl(repo)), node('strong', repo), node('small', pending ? `${pending} to review` : 'Reviewed'));
    list.append(append(node('li', '', { className: 'repo-row' }), row));
  }
  return append(section(), node('h2', 'Repositories', { className: 'section-title' }), list);
}

function intro(title, description, subtitle) {
  const header = section('hero');
  if (subtitle) header.append(subtitle);
  header.append(node('h1', title));
  if (description) header.append(node('p', description, { className: 'muted' }));
  return header;
}

function renderIndex(changes, repo) {
  document.title = repo ? `${repo} · Gallery reviews` : 'Needs review · Gallery';
  const pending = changes.filter(change => change.status === 'pending');
  const selected = repo ? changes.filter(change => change.repo === repo).reverse() : pending;
  const inbox = section();
  if (selected.length) inbox.append(changeList(selected, !repo));
  else inbox.append(node('p', repo ? 'This repository has no reviews.' : 'You’re caught up.', { className: 'muted' }));
  const summary = repo ? `${pending.filter(change => change.repo === repo).length} to review` : `${pending.length} awaiting a decision`;
  main.replaceChildren(intro(repo ?? 'Needs review', summary),
    append(node('div', '', { className: 'inbox-layout' }), inbox, repoList(changes)));
}

function nextReview(index, current) {
  return index.find(change => change.status === 'pending' && reviewUrl(change) !== reviewUrl(current));
}

function preview(review, round, asset) {
  const href = mediaUrl(review, round, asset);
  const viewer = asset.kind === 'image' ? node('img', '', { src: href, alt: asset.name, loading: 'lazy' })
    : node('video', '', { src: href, controls: true, preload: 'none', playsInline: true });
  const size = node('small', '', { className: 'dimensions' });
  viewer.addEventListener(asset.kind === 'image' ? 'load' : 'loadedmetadata', () => {
    const width = viewer.naturalWidth || viewer.videoWidth;
    const height = viewer.naturalHeight || viewer.videoHeight;
    if (width && height) size.textContent = `${width}×${height}`;
  }, { once: true });
  const box = append(node('div', '', { className: 'asset' }), viewer, append(node('div', '', { className: 'asset-line' }), link(asset.name, href), size));
  if (asset.generation || asset.generation_error) box.append(generationDetails(asset.generation ?? {}, asset.generation_error));
  return box;
}

function optionCard(review, round, option) {
  const card = append(node('article', '', { className: 'option' }), node('h3', option.label));
  if (option.text) card.append(copy(option.text));
  card.append(append(node('div', '', { className: 'assets' }), ...option.assets.map(asset => preview(review, round, asset))));
  return card;
}

function decisionForm(review, round) {
  const box = section('controls');
  if (!reviewerKey()) {
    return append(box, node('p', 'Open your reviewer access link to leave a decision.', { className: 'muted' }));
  }
  const form = node('form');
  const select = node('select', '', { name: 'option' });
  select.append(node('option', 'Choose an option', { value: '' }));
  for (const option of round.options) select.append(node('option', option.label, { value: option.id }));
  const feedback = node('textarea', '', { name: 'feedback', maxLength: 8000 });
  const approve = button('Approve', { className: 'primary', type: 'submit', value: 'approved' });
  const changes = button('Request changes', { type: 'submit', value: 'changes' });
  const error = announcement();
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const selected = select.value || null;
    const payload = event.submitter.value === 'approved'
      ? { kind: 'approved', option: selected, feedback: feedback.value }
      : { kind: 'changes', preferred: selected, feedback: feedback.value };
    error.textContent = '';
    approve.disabled = changes.disabled = true;
    try {
      await request(apiUrl(review, `/${round.id}/decision`), payload);
      await refresh(true);
      const decision = document.querySelector(`#round-${round.id} .decision`);
      (decision?.querySelector('.actions a') ?? decision)?.focus();
    } catch (failure) {
      error.textContent = failure.message;
      approve.disabled = changes.disabled = false;
    }
  });
  const fields = append(node('div', '', { className: 'fields' }),
    append(node('label', 'Option'), select),
    append(node('label', 'Feedback'), feedback),
    node('small', 'Approval requires an option. A change request requires feedback and may include a preferred starting option.'));
  return append(box, append(form, fields, append(node('div', '', { className: 'actions' }), approve, changes), error));
}

function noteWhere(round, note) {
  const option = round.options.find(entry => entry.id === note.option);
  const asset = option?.assets.find(entry => entry.file === note.asset);
  const marks = note.shapes?.length ? `${note.shapes.length} mark${note.shapes.length === 1 ? '' : 's'}` : '';
  return [option?.label ?? 'Media', asset?.name, note.time === undefined ? '' : `${note.time.toFixed(3)} s`, marks].filter(Boolean).join(' · ');
}

function decisionText(review, round) {
  const choice = round.decision;
  const selected = round.options.find(entry => entry.id === (choice.option ?? choice.preferred));
  const lines = [`${choice.kind === 'approved' ? 'Approved' : 'Changes requested'}: ${review.repo}/${review.change} “${round.title}” ${location.origin}${reviewUrl(review, `#round-${round.id}`)}`];
  if (selected) lines.push(`${choice.kind === 'approved' ? 'Approved option' : 'Preferred starting option'}: ${selected.label}`);
  if (choice.feedback) lines.push(`Feedback: ${choice.feedback}`);
  for (const note of round.notes.filter(entry => (choice.notes ?? []).includes(entry.id))) {
    lines.push(`- ${noteWhere(round, note)}${note.text ? `: ${note.text}` : ''}`);
    (note.shapes ?? []).forEach((shape, index) => lines.push(`    ${index + 1}. ${describe(shape)}`));
  }
  return lines.join('\n');
}

function decisionCard(review, round, navigation) {
  const choice = round.decision;
  const selected = round.options.find(entry => entry.id === (choice.option ?? choice.preferred));
  const headline = choice.kind === 'approved' ? `Approved · ${selected.label}` : 'Changes requested';
  const box = append(node('div', '', { className: 'decision', tabIndex: -1 }),
    append(node('div', '', { className: 'split' }), node('strong', headline), node('small', timestamp(choice.at))));
  if (choice.kind === 'changes' && selected) box.append(node('p', `Preferred starting option · ${selected.label}`));
  if (navigation) box.append(append(node('div', '', { className: 'actions' }), navigation));
  if (choice.feedback) box.append(copy(choice.feedback));
  const sent = (choice.notes ?? []).length;
  if (sent) box.append(node('small', `Sent with ${sent} note${sent === 1 ? '' : 's'}`));
  const notice = round.notice ?? { state: 'unregistered' };
  const state = node('span', `${noticeLabels[notice.state] ?? notice.state}${notice.error ? ` (${notice.error})` : ''}`, { className: `badge notice ${notice.state}` });
  box.append(append(node('div', '', { className: 'notice-row' }), state, copyButton(decisionText(review, round), 'decision')));
  return box;
}

function roundCard(review, round, number, navigation) {
  const box = section('round');
  box.id = `round-${round.id}`;
  const details = append(node('div'), node('p', `Round ${number} · ${timestamp(round.submitted)}`, { className: 'eyebrow' }),
    node('h2', round.title));
  box.append(append(node('header', '', { className: 'split' }), details, badge(status(round))));
  if (round.text) box.append(copy(round.text));
  box.append(append(node('div', '', { className: 'options' }), ...round.options.map(option => optionCard(review, round, option))));
  box.append(round.decision ? decisionCard(review, round, navigation) : decisionForm(review, round));
  if (round.notes.length) {
    const list = node('ul');
    for (const note of round.notes) {
      const item = append(node('li', '', { className: 'note', id: `note-${note.id}` }), link(noteWhere(round, note), `#note-${note.id}`));
      if (note.text) item.append(copy(note.text));
      if (note.shapes?.length) item.append(append(node('ol', '', { className: 'marks-list' }), ...note.shapes.map(shape => node('li', describe(shape)))));
      list.append(item);
    }
    box.append(append(section('controls'), node('h3', 'Notes'), list));
  }
  return box;
}

let workspace;
let rendered;

function renderReview(review, index) {
  workspace?.close();
  const latest = review.rounds.at(-1);
  document.title = `${latest.title} · Gallery reviews`;
  const next = nextReview(index, review);
  const nextAction = () => next ? link('Next review', reviewUrl(next), 'button primary')
    : link('Back to Needs review', '/reviews/', 'button');
  const header = intro(latest.title, '', link(review.repo, repoUrl(review.repo), 'eyebrow'));
  header.append(append(node('div', '', { className: 'actions' }),
    latest.decision ? link('Needs review', '/reviews/', 'button') : nextAction()));
  workspace = compare(review, {
    editable: Boolean(reviewerKey()),
    save: async (round, payload) => {
      const note = await request(apiUrl(review, `/${round}/notes`), payload);
      history.replaceState(null, '', `#note-${note.id}`);
      await refresh(true);
    },
  });
  const rounds = review.rounds.map((round, index) =>
    roundCard(review, round, index + 1, round === latest && round.decision ? nextAction() : undefined)).reverse();
  main.replaceChildren(header, workspace.element, ...rounds);
  followHash();
}

function followHash() {
  const anchor = location.hash.slice(1);
  if (anchor.startsWith('note-') && workspace?.openNote(anchor.slice(5))) {
    workspace.element.scrollIntoView();
    return;
  }
  document.getElementById(anchor)?.scrollIntoView();
}

async function refresh(force = false) {
  const [repo, change] = segments;
  const index = await request('/api/reviews');
  if (!change) {
    renderIndex(index, repo);
    return;
  }
  const review = await request(apiUrl({ repo, change }));
  const signature = JSON.stringify({ review, next: nextReview(index, review) });
  if (force || rendered !== signature) {
    rendered = signature;
    renderReview(review, index);
  }
}

window.addEventListener('hashchange', followHash);
window.addEventListener('focus', () => { if (!segments[1]) void refresh().catch(() => {}); });
refresh().catch(error => main.replaceChildren(node('p', error.message, { role: 'alert', className: 'status-error' })));
