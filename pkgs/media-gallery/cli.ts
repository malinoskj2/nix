import { join } from 'node:path';
import { parseArguments, UsageError } from './arguments.ts';
import { add, batch, edit, generationOption, init, list, mark, remove, section } from './commands.ts';
import { config, GalleryError } from './config.ts';
import { Gallery, repoRoot } from './manifest.ts';
import { hintUrl, printUrl, runHub, runLocal, serve, stop } from './publishing.ts';
import {
  feedbackNotifyCommand, linkCommand, notifyCommand, printFeedbackResult, printPublisherTicket, printReviewAccess, printReviewResult, submitCommand,
} from './review-cli.ts';

async function main(): Promise<void> {
  const parsed = parseArguments(process.argv.slice(2));
  if (parsed.kind === 'help') {
    process.stdout.write(parsed.text);
    return;
  }
  const { command, directory, values, flags, positionals, port, status, discover } = parsed.args;
  if (command === 'hub') {
    await runHub({ bind: values.bind ?? '0.0.0.0', port: port ?? 8070, url: values.url, roots: discover });
    return;
  }
  if (command === 'review-submit') {
    await submitCommand(positionals[0]);
    return;
  }
  if (command === 'review-access') {
    printReviewAccess();
    return;
  }
  if (command === 'review-result') {
    await printReviewResult(positionals[0] ?? '');
    return;
  }
  if (command === 'review-notify') {
    await notifyCommand(positionals[0] ?? '');
    return;
  }
  if (command === 'feedback-result') {
    await printFeedbackResult(positionals[0] ?? '');
    return;
  }
  if (command === 'review-ticket') {
    const [scope = '', dispatch = ''] = positionals;
    await printPublisherTicket(scope, dispatch, values.gallery);
    return;
  }
  const gallery = new Gallery(directory ?? config.directory ?? join(repoRoot(), '.tmp', 'gallery'));
  const [first = ''] = positionals;
  const { generation: _generation, model: _model, prompt: _prompt, seed: _seed, ...itemValues } = values;
  const generation = command === 'add' || command === 'edit' ? generationOption(values) : undefined;
  switch (command) {
    case 'init':
      init(gallery, values.title);
      break;
    case 'add':
      add(gallery, positionals, { ...itemValues, status, sectionNote: values['section-note'], generation });
      await hintUrl(gallery);
      break;
    case 'batch':
      batch(gallery, positionals[0]);
      await hintUrl(gallery);
      break;
    case 'mark':
      mark(gallery, flags.has('all') ? 'all' : positionals, status);
      break;
    case 'edit':
      edit(gallery, first, { ...itemValues, generation });
      break;
    case 'remove':
      remove(gallery, positionals);
      break;
    case 'section':
      section(gallery, first, values.note);
      break;
    case 'list':
      list(gallery);
      await hintUrl(gallery);
      break;
    case 'serve':
      await serve(gallery, { local: flags.has('local'), port });
      break;
    case 'stop':
      await stop(gallery);
      break;
    case 'url':
      await printUrl(gallery);
      break;
    case 'link':
      await linkCommand(gallery);
      break;
    case 'feedback-notify':
      await feedbackNotifyCommand(gallery);
      break;
    case '_run':
      if (port === undefined) throw new Error('missing port');
      await runLocal(gallery, port);
      break;
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof UsageError) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  } else if (error instanceof GalleryError) {
    process.stderr.write(`media-gallery: ${error.message}\n`);
    process.exitCode = 1;
  } else {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  }
}
