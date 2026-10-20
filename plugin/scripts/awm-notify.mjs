#!/usr/bin/env node
// Helper of the /awm:awm-ask skill: shows one desktop toast (best effort) and prints {"shown":true|false}.
//   --task <id> --question <id>   the skill's form: the question text is read from the board, never from the command
//                                 line (no free text reaches a shell). Title `AWM: question on #<taskId>`, body
//                                 `<question> [a / b / c]`. {"shown":false} when the question is not found or the
//                                 server is down.
//   --title <text> --message <text>   manual use: the given text as is.
// Always exit 0, except 1 for bad usage. AWM_NOTIFY=0 turns toasts off (prints {"shown":false}). Toasts are best
// effort: `shown: true` means a toast program was started, not that a toast appeared.
// Dependency-free Node >= 20 ESM; the toast code is shared with the Notification hook (hooks/scripts/toast.mjs).
import { showToast } from '../hooks/scripts/toast.mjs';
import { fetchTask, parseArgs, runCli, UsageError } from './lib/cli.mjs';

const USAGE =
  'usage: node awm-notify.mjs (--task <id> --question <id> | --title <text> --message <text>) [--awm-url <url>]';

/** `{ title, body }` of the toast for question `questionId` of task `taskId`, or null when the task has no such question. */
function questionToast(taskId, task, questionId) {
  const questions = Array.isArray(task && task.questions) ? task.questions : [];
  const q = questions.find((x) => x && x.id === questionId);
  if (!q || typeof q.question !== 'string') return null;
  const options = Array.isArray(q.options) && q.options.length ? ` [${q.options.join(' / ')}]` : '';
  return { title: `AWM: question on #${taskId}`, body: `${q.question}${options}` };
}

await runCli('awm-notify', USAGE, async (argv) => {
  const args = parseArgs(argv, { values: ['title', 'message', 'task', 'question', 'awm-url'] });
  if (args._.length > 0) throw new UsageError(`unexpected argument ${args._[0]}`);
  const byQuestion = args.task !== undefined || args.question !== undefined;
  const byText = args.title !== undefined || args.message !== undefined;
  if (byQuestion && byText) throw new UsageError('use either --task/--question or --title/--message, not both');
  if (byQuestion) {
    if (!args.task) throw new UsageError('--task is required with --question');
    if (!args.question) throw new UsageError('--question is required with --task');
  } else {
    if (!args.title) throw new UsageError('--title is required');
    if (!args.message) throw new UsageError('--message is required');
  }
  if (args['awm-url']) process.env.AWM_URL = args['awm-url'];

  if (!byQuestion) return { shown: showToast(args.title, args.message) };
  if (process.env.AWM_NOTIFY === '0') return { shown: false };
  let toast = null;
  try {
    toast = questionToast(args.task, await fetchTask(args.task), args.question);
  } catch {
    toast = null; // server down, task unknown: the question is on the board either way
  }
  return { shown: toast ? showToast(toast.title, toast.body) : false };
});
