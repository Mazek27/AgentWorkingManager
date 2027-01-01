// Stand-in for `claude -p --output-format stream-json` in worker.it.test.ts. Behaviour by env FAKE_CLAUDE_MODE:
// - success: commit, push, `gh pr create` (gh from PATH), PATCH the task to in_review over REST as AWM_AGENT_ID;
// - hang: an init line, then no output until killed (timeouts, stop, shutdown);
// - fail: an error result, exit 1;
// - usage: a rejected rate_limit_event and a usage-limit error result, exit 1;
// - ask: a plain result on the first run (the test asked a question), `success` on `--resume`.
// Every step prints the stream-json lines a real session would (tool_use + tool_result), so the runner's phase
// detection sees them.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const mode = process.env.FAKE_CLAUDE_MODE ?? 'success';
const sessionId = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1];
let n = 0;
const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const result = (text, isError = false) =>
  out({
    type: 'result',
    subtype: isError ? 'error_during_execution' : 'success',
    is_error: isError,
    result: text,
    total_cost_usd: 0.01,
    num_turns: 2,
    session_id: sessionId,
  });

function bash(command, file, fileArgs) {
  const id = `toolu_${++n}`;
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
  let text = '';
  let isError = false;
  try {
    text = execFileSync(file, fileArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    isError = true;
    text = String(err.stderr || err.message);
  }
  out({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }] },
  });
  return text;
}

async function api(method, path, body) {
  const headers = { 'content-type': 'application/json', 'x-awm-agent-id': process.env.AWM_AGENT_ID };
  if (process.env.AWM_TOKEN) headers.authorization = `Bearer ${process.env.AWM_TOKEN}`;
  const res = await fetch(`${process.env.AWM_URL}${path}`, { method, headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
}

async function success() {
  const taskId = process.env.AWM_TASK_ID;
  const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim();
  writeFileSync(`work-${taskId}.txt`, 'done\n');
  bash('git add -A && git commit -m "work"', 'sh', [
    '-c',
    'git add -A && git -c user.name=t -c user.email=t@t commit -q -m work',
  ]);
  bash(`git push -u origin ${branch}`, 'git', ['push', '-q', '-u', 'origin', branch]);
  bash(`gh pr create --base main --title "work [awm:${taskId}]"`, 'gh', [
    'pr',
    'create',
    '--base',
    'main',
    '--title',
    `work [awm:${taskId}]`,
  ]);
  await api('PATCH', `/api/tasks/${taskId}`, {
    status: 'in_review',
    summary: { changed: 'work', files: [`work-${taskId}.txt`], remaining: '' },
  });
  result('handed off');
}

out({ type: 'system', subtype: 'init', session_id: sessionId, cwd: process.cwd() });
if (mode === 'success' || (mode === 'ask' && args.includes('--resume'))) {
  await success();
} else if (mode === 'ask') {
  result('asked the human; ending the turn');
} else if (mode === 'fail') {
  result('something broke', true);
  process.exit(1);
} else if (mode === 'usage') {
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'five_hour' } });
  result("You've hit your session limit · resets 3:45pm", true);
  process.exit(1);
} else if (mode === 'hang') {
  setInterval(() => {}, 1000);
}
