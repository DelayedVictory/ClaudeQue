/*
 * Tests for reading pending background work out of a session transcript.
 * Every record shape here was taken from real transcripts on the machine the
 * bug was found on, not invented.
 */
const fs = require('fs');
const path = require('path');
const { TranscriptActivity, MAX_AGE_MS } = require('./claude-activity');

const DIR = path.join(__dirname, '..', '.activitytest');
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });

let failures = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) {
    console.log(`      expected: ${JSON.stringify(expected)}`);
    console.log(`      actual:   ${JSON.stringify(actual)}`);
  }
}

// ---------------------------------------------------------------- builders

const T0 = Date.parse('2026-09-24T00:00:00Z');
const iso = (mins) => new Date(T0 + mins * 60000).toISOString();

const toolUse = (mins, id, name, input) => ({
  type: 'assistant',
  timestamp: iso(mins),
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
});
const toolResult = (mins, id, content, extra = {}) => ({
  type: 'user',
  timestamp: iso(mins),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...extra }] },
});
const notice = (taskIds, { toolUseId, status = 'completed' } = {}) =>
  '<task-notification>\n' +
  [].concat(taskIds).map((t) => `<task-id>${t}</task-id>\n`).join('') +
  (toolUseId ? `<tool-use-id>${toolUseId}</tool-use-id>\n` : '') +
  (status ? `<status>${status}</status>\n` : '') +
  '<summary>done</summary>\n</task-notification>';

// The four shapes a completion is recorded in.
const viaEnqueue = (mins, text) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: iso(mins), content: text });
const viaAttachment = (mins, text) => ({ type: 'attachment', timestamp: iso(mins), attachment: { type: 'queued_command', prompt: text } });
const viaUserString = (mins, text) => ({ type: 'user', timestamp: iso(mins), message: { role: 'user', content: text } });
const viaUserBlock = (mins, text) => ({ type: 'user', timestamp: iso(mins), message: { role: 'user', content: [{ type: 'text', text }] } });

const bgShell = (mins, useId, taskId, command = 'npm run build', description) => [
  toolUse(mins, useId, 'Bash', { command, description: description || command, run_in_background: true }),
  toolResult(mins, useId, `Command running in background with ID: ${taskId}. Output is being written to: C:\\tmp\\${taskId}.output`),
];

let n = 0;
function fileWith(records) {
  const f = path.join(DIR, `t${++n}.jsonl`);
  fs.writeFileSync(f, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return f;
}
function pendingIds(records, opts = {}, readOpts = {}) {
  const a = new TranscriptActivity(fileWith(records), readOpts);
  a.read(opts.until);
  return a.status({ now: opts.now ?? T0 + 60 * 60000, since: opts.since ?? 0 }).tasks.map((t) => t.taskId);
}

// ---------------------------------------------------------------- launches

check('a background shell with no completion is pending', pendingIds(bgShell(1, 'tu1', 'b1')), ['b1']);

check(
  'a foreground shell is not background work',
  pendingIds([toolUse(1, 'tu1', 'Bash', { command: 'ls' }), toolResult(1, 'tu1', 'file.txt')]),
  []
);

check(
  'a launch whose result errored never started',
  pendingIds([
    toolUse(1, 'tu1', 'Bash', { command: 'x', run_in_background: true }),
    toolResult(1, 'tu1', 'Command running in background with ID: b1.', { is_error: true }),
  ]),
  []
);

check(
  'PowerShell launches count too',
  pendingIds([
    toolUse(1, 'tu1', 'PowerShell', { command: 'build.ps1', run_in_background: true }),
    toolResult(1, 'tu1', 'Command running in background with ID: bps1. Output is being written to: x'),
  ]),
  ['bps1']
);

// ---------------------------------------------------------------- completions

for (const [shape, make] of [
  ['queue-operation enqueue', viaEnqueue],
  ['attachment (delivered mid-turn)', viaAttachment],
  ['user message string', viaUserString],
  ['user message text block', viaUserBlock],
]) {
  check(
    `a completion recorded as ${shape} ends it`,
    pendingIds([...bgShell(1, 'tu1', 'b1'), make(5, notice('b1', { toolUseId: 'tu1' }))]),
    []
  );
}

check(
  'a completion matched by task id alone ends it',
  pendingIds([...bgShell(1, 'tu1', 'b1'), viaEnqueue(5, notice('b1'))]),
  []
);

for (const status of ['failed', 'stopped', 'killed']) {
  check(
    `a "${status}" notification ends it`,
    pendingIds([...bgShell(1, 'tu1', 'b1'), viaEnqueue(5, notice('b1', { toolUseId: 'tu1', status }))]),
    []
  );
}

check(
  'a notification for a different task leaves this one pending',
  pendingIds([...bgShell(1, 'tu1', 'b1'), viaEnqueue(5, notice('b999', { toolUseId: 'tu999' }))]),
  ['b1']
);

check(
  'an orphan summary listing several tasks ends all of them',
  pendingIds([
    ...bgShell(1, 'tu1', 'b1'),
    ...bgShell(2, 'tu2', 'b2'),
    ...bgShell(3, 'tu3', 'b3'),
    viaUserString(9, notice(['b1', 'b2', '__orphan_summary__:shell'], { status: 'stopped' })),
  ]),
  ['b3']
);

check(
  'TaskStop ends it',
  pendingIds([
    ...bgShell(1, 'tu1', 'b1'),
    toolUse(2, 'tu2', 'TaskStop', { task_id: 'b1' }),
    toolResult(2, 'tu2', '{"message":"Successfully stopped task: b1 (npm run build)"}'),
  ]),
  []
);

check(
  'a TaskStop that failed does not',
  pendingIds([
    ...bgShell(1, 'tu1', 'b1'),
    toolUse(2, 'tu2', 'TaskStop', { task_id: 'b1' }),
    toolResult(2, 'tu2', 'No task found with ID: b1', { is_error: true }),
  ]),
  ['b1']
);

// ---------------------------------------------------------------- agents & monitors

check(
  'a background agent is pending until notified',
  pendingIds([
    toolUse(1, 'tu1', 'Agent', { description: 'Inventory the GUI', prompt: 'x' }),
    toolResult(1, 'tu1', 'Async agent launched successfully.\nagentId: a7a3b1daa68fbbdd6 (internal ID)'),
  ]),
  ['a7a3b1daa68fbbdd6']
);

check(
  'a foreground agent, which returns its answer, is not',
  pendingIds([
    toolUse(1, 'tu1', 'Agent', { description: 'Trace the HUD', prompt: 'x' }),
    toolResult(1, 'tu1', 'Perfect! Here is the summary of the HUD calculation...'),
  ]),
  []
);

const monitor = (input) => [
  toolUse(1, 'tu1', 'Monitor', { command: 'tail -f log', description: 'Watch the soak', ...input }),
  toolResult(1, 'tu1', 'Monitor started (task bmon1, timeout 600000ms). You will be notified on each event.'),
];

check('a monitor is pending', pendingIds(monitor({ timeout_ms: 600000 }), { now: T0 + 5 * 60000 }), ['bmon1']);

check(
  'a monitor EVENT (no status) is progress, not an ending',
  pendingIds(
    [...monitor({ timeout_ms: 600000 }), viaUserString(3, '<task-notification>\n<task-id>bmon1</task-id>\n<summary>Monitor event: "soak"</summary>\n<event>tick</event>\n</task-notification>')],
    { now: T0 + 5 * 60000 }
  ),
  ['bmon1']
);

check('a monitor past its timeout has expired', pendingIds(monitor({ timeout_ms: 600000 }), { now: T0 + 30 * 60000 }), []);

check('a persistent monitor is a watcher, not awaited work', pendingIds(monitor({ persistent: true })), []);

// ---------------------------------------------------------------- structure, not text

// A session that greps a transcript prints these strings in ordinary output.
// Reading text instead of structure would make that session look busy forever.
check(
  'launch text inside ordinary tool output is not a launch',
  pendingIds([
    toolUse(1, 'tu1', 'Bash', { command: 'grep background transcript.jsonl' }),
    toolResult(1, 'tu1', 'Command running in background with ID: bfake. Output is being written to: x'),
  ]),
  []
);

// The dangerous direction: quoted text must not END real work either.
check(
  'a notification quoted inside tool output does not end real work',
  pendingIds([
    ...bgShell(1, 'tu1', 'b1'),
    toolUse(2, 'tu2', 'Bash', { command: 'cat old.log' }),
    toolResult(2, 'tu2', notice('b1', { toolUseId: 'tu1' })),
  ]),
  ['b1']
);

check(
  'a notification typed by a person is not a real one',
  pendingIds([...bgShell(1, 'tu1', 'b1'), viaUserString(2, 'see this: ' + notice('b1', { toolUseId: 'tu1' }))]),
  ['b1']
);

// ---------------------------------------------------------------- own observers

check(
  'the ClaudeQue queue watcher is not awaited work',
  pendingIds(bgShell(1, 'tu1', 'bw', 'node "C:/GitHub/ClaudeQue/src/hook.js" watch "C:/proj"')),
  []
);

check(
  'a sleep script launched by Claude does not keep itself awake',
  pendingIds(bgShell(1, 'tu1', 'bs', 'node src/sleep-when-idle.js --minutes 15')),
  []
);

// ---------------------------------------------------------------- guards

check(
  'work launched before the process started died with the old one',
  pendingIds(bgShell(1, 'tu1', 'b1'), { since: T0 + 10 * 60000 }),
  []
);

check(
  'work older than the age cap is presumed dead, not busy',
  pendingIds(bgShell(1, 'tu1', 'b1'), { now: T0 + 60000 + MAX_AGE_MS + 1 }),
  []
);

check(
  'just inside the age cap it still counts',
  pendingIds(bgShell(1, 'tu1', 'b1'), { now: T0 + 60000 + MAX_AGE_MS - 60000 }),
  ['b1']
);

// ---------------------------------------------------------------- wakeups

function wakeupAt(records, now) {
  const a = new TranscriptActivity(fileWith(records));
  a.read();
  return a.status({ now }).wakeupAt;
}

check(
  'a scheduled wakeup still in the future is pending',
  wakeupAt([toolUse(10, 'tw', 'ScheduleWakeup', { delaySeconds: 1200, prompt: 'x', reason: 'y' })], T0 + 15 * 60000),
  T0 + 30 * 60000
);
check(
  'a wakeup that has already fired is not',
  wakeupAt([toolUse(10, 'tw', 'ScheduleWakeup', { delaySeconds: 1200 })], T0 + 31 * 60000),
  null
);
check(
  'stopping the loop cancels the wakeup',
  wakeupAt(
    [toolUse(10, 'tw1', 'ScheduleWakeup', { delaySeconds: 1200 }), toolUse(11, 'tw2', 'ScheduleWakeup', { stop: true })],
    T0 + 15 * 60000
  ),
  null
);
check(
  'delays are clamped to the runtime maximum of an hour',
  wakeupAt([toolUse(0, 'tw', 'ScheduleWakeup', { delaySeconds: 99999 })], T0 + 10 * 60000),
  T0 + 60 * 60000
);

// ---------------------------------------------------------------- reading

// Incremental: a second read picks up only what was appended.
{
  const f = fileWith(bgShell(1, 'tu1', 'b1'));
  const a = new TranscriptActivity(f);
  a.read();
  check('incremental: pending after the first read', a.status({ now: T0 + 5 * 60000 }).tasks.length, 1);
  fs.appendFileSync(f, JSON.stringify(viaEnqueue(5, notice('b1', { toolUseId: 'tu1' }))) + '\n');
  a.read();
  check('incremental: the appended completion is seen', a.status({ now: T0 + 6 * 60000 }).tasks.length, 0);
}

// A line still being written must wait for its newline, not be parsed half-done.
{
  const f = fileWith(bgShell(1, 'tu1', 'b1'));
  const whole = JSON.stringify(viaEnqueue(5, notice('b1', { toolUseId: 'tu1' })));
  fs.appendFileSync(f, whole.slice(0, 40));
  const a = new TranscriptActivity(f);
  a.read();
  check('partial line: not acted on yet', a.status({ now: T0 + 6 * 60000 }).tasks.length, 1);
  fs.appendFileSync(f, whole.slice(40) + '\n');
  a.read();
  check('partial line: completed and acted on', a.status({ now: T0 + 6 * 60000 }).tasks.length, 0);
}

// Tiny chunks force boundaries through the middle of multi-byte characters.
check(
  'chunk boundaries through multi-byte characters are handled',
  pendingIds(
    [
      ...bgShell(1, 'tu1', 'b1', 'build ✓ — 日本語 🚀'),
      ...bgShell(2, 'tu2', 'b2', 'second — ünïcödé'),
      viaEnqueue(5, notice('b1', { toolUseId: 'tu1' })),
    ],
    {},
    { chunkBytes: 7 }
  ),
  ['b2']
);

// A transcript that was replaced or truncated must be re-read from the start.
{
  const f = fileWith([...bgShell(1, 'tu1', 'b1'), ...bgShell(2, 'tu2', 'b2')]);
  const a = new TranscriptActivity(f);
  a.read();
  fs.writeFileSync(f, bgShell(3, 'tu3', 'b3').map((r) => JSON.stringify(r)).join('\n') + '\n');
  a.read();
  check('a truncated file is re-read from scratch', a.status({ now: T0 + 5 * 60000 }).tasks.map((t) => t.taskId), ['b3']);
}

// Replay: stop at a moment in the past.
check(
  'replay sees work that was pending at that moment',
  pendingIds([...bgShell(1, 'tu1', 'b1'), viaEnqueue(30, notice('b1', { toolUseId: 'tu1' }))], {
    until: T0 + 20 * 60000,
    now: T0 + 20 * 60000,
  }),
  ['b1']
);

check('a missing transcript is simply empty', new TranscriptActivity(path.join(DIR, 'nope.jsonl')).status().tasks, []);

console.log(`\n${failures === 0 ? 'All activity tests passed.' : failures + ' FAILURE(S).'}`);
fs.rmSync(DIR, { recursive: true, force: true });
process.exit(failures === 0 ? 0 : 1);
