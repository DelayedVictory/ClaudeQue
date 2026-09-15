#!/usr/bin/env node
/*
 * Sleep the PC once every live Claude Code session has finished its queue and
 * gone quiet.
 *
 *   node src/sleep-when-idle.js [--minutes N] [--dry-run]
 *
 * "Queue empty" is not the same as "finished": an item is popped BEFORE it is
 * handed to Claude, so a queue reads 0 while the last task is still running.
 * A session therefore counts as done only when its queue is empty AND its
 * transcript has been silent for a while — the transcript is appended on every
 * message and tool result, so silence is a reasonable proxy for idle.
 *
 * Observed on a real run: sessions went quiet for 8-15 minutes and then
 * resumed (a wrap-up firing, or a long tool call writing nothing). Hence a
 * generous default window and a requirement for two consecutive clean polls
 * before doing something as irreversible as powering the machine down.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const q = require('./queue');

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const SKIP_CODEX = args.includes('--no-codex');
const IDLE_MINUTES = Number(
  (args[args.indexOf('--minutes') + 1] || '').match(/^\d+$/)
    ? args[args.indexOf('--minutes') + 1]
    : 15
);

const POLL_MS = 30_000;
const CLEAN_POLLS_REQUIRED = 2;
const COUNTDOWN_SECONDS = 60;

const SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');
const CODEX_SESSIONS = path.join(os.homedir(), '.codex', 'sessions');
const stamp = () => new Date().toTimeString().slice(0, 8);

const STARTED_AT = Date.now();

/* How long this ran for, in the largest units that are not zero. */
function elapsed() {
  const total = Math.round((Date.now() - STARTED_AT) / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

/*
 * Codex writes a rollout JSONL per thread, and marks turn boundaries in it:
 * `task_started`, then `task_complete` or `turn_aborted`.
 *
 * File mtime alone is NOT enough. A turn waiting on a model response writes
 * nothing for minutes — that is how a machine got slept 17 minutes into an
 * in-flight turn. An open `task_started` is the signal that survives silence.
 *
 * Deliberately not driven by ~/.codex/thread-writer-locks: a lock is written
 * when a thread opens and never heartbeated, so a crashed session would leave
 * one behind and hold the machine awake forever.
 */
const TAIL_BYTES = 1 << 20; // 1MB: rollouts reach gigabytes, never read whole
const TASK_EVENT = /"type":"(task_started|task_complete|turn_aborted)"/g;

/* Last N bytes of a file, as whole lines (the first may be truncated). */
function tailOf(file, bytes = TAIL_BYTES) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(bytes, size);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }
}

/* True when the thread's most recent turn marker is an unfinished start. */
function threadHasOpenTurn(file) {
  const tail = tailOf(file);
  let last = null;
  let m;
  TASK_EVENT.lastIndex = 0;
  while ((m = TASK_EVENT.exec(tail)) !== null) last = m[1];
  return last === 'task_started';
}

/*
 * A turn left open by a crashed or killed Codex would otherwise hold the
 * machine awake indefinitely, so an open turn only counts while Codex is
 * actually running. Windows-only check; elsewhere the marker stands alone.
 */
function codexIsRunning() {
  if (process.platform !== 'win32') return true;
  try {
    const out = require('child_process').execFileSync(
      'tasklist',
      ['/FI', 'IMAGENAME eq codex.exe', '/NH'],
      { encoding: 'utf8', timeout: 5000 }
    );
    return /codex\.exe/i.test(out);
  } catch {
    return true; // cannot tell - assume running rather than sleep too eagerly
  }
}

function newestMtime(dir) {
  let newest = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      newest = Math.max(newest, newestMtime(full));
    } else if (e.name.endsWith('.jsonl')) {
      try {
        newest = Math.max(newest, fs.statSync(full).mtimeMs);
      } catch {
        /* vanished mid-scan */
      }
    }
  }
  return newest;
}

/* Rollout files touched recently enough to belong to a current session. */
function recentRollouts(dir, sinceMs, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) recentRollouts(full, sinceMs, out);
    else if (e.name.endsWith('.jsonl')) {
      try {
        if (fs.statSync(full).mtimeMs >= sinceMs) out.push(full);
      } catch {
        /* vanished mid-scan */
      }
    }
  }
  return out;
}

function codexStatus() {
  const newest = newestMtime(CODEX_SESSIONS);
  if (!newest) return null; // not installed, or never used - nothing to wait on

  // An open turn beats any amount of silence: a turn waiting on a model
  // response writes nothing, which is exactly the case mtime gets wrong.
  const fresh = recentRollouts(CODEX_SESSIONS, Date.now() - 7 * 24 * 60 * 60 * 1000);
  const openTurns = fresh.filter(threadHasOpenTurn).length;
  if (openTurns && codexIsRunning()) {
    return {
      name: 'Codex',
      done: false,
      label: `mid-turn (${openTurns} thread${openTurns === 1 ? '' : 's'} awaiting a response)`,
    };
  }

  const idle = (Date.now() - newest) / 60000;
  return idle < IDLE_MINUTES
    ? { name: 'Codex', done: false, label: `working (${idle.toFixed(0)}m quiet)` }
    : { name: 'Codex', done: true, label: 'idle' };
}

/* Live sessions, discovered fresh each poll — they come and go. */
function liveSessions() {
  try {
    return [
      ...new Set(
        fs
          .readdirSync(SESSIONS_DIR)
          .filter((f) => f.endsWith('.json'))
          .map((f) => {
            try {
              return JSON.parse(
                fs.readFileSync(path.join(SESSIONS_DIR, f), 'utf8')
              ).cwd;
            } catch {
              return null;
            }
          })
          .filter(Boolean)
      ),
    ];
  } catch {
    return [];
  }
}

/*
 * Claude Code encodes a project path into a transcript directory name by
 * replacing : \ / and . with a dash. The dot matters — without it, worktree
 * paths under .claude never resolve and the session looks permanently idle.
 */
function idleMinutes(cwd) {
  const dir = path.join(
    os.homedir(),
    '.claude',
    'projects',
    cwd.replace(/[:\\/.]/g, '-')
  );
  let newest = 0;
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue;
      const t = fs.statSync(path.join(dir, f)).mtimeMs;
      if (t > newest) newest = t;
    }
  } catch {
    return Infinity;
  }
  return newest ? (Date.now() - newest) / 60000 : Infinity;
}

function statusOf(cwd) {
  const state = q.load(cwd);
  const waiting = state.items.length;
  const idle = idleMinutes(cwd);
  const name = path.basename(cwd);

  // A paused queue with work in it will never drain on its own. Sleeping would
  // strand it, so treat it as a blocker and say why rather than waiting mutely.
  if (state.paused && waiting) {
    return { name, done: false, blocked: true, label: `PAUSED, ${waiting} held` };
  }
  if (waiting) return { name, done: false, label: `${waiting} queued` };
  if (idle < IDLE_MINUTES) {
    return { name, done: false, label: `working (${idle.toFixed(0)}m quiet)` };
  }
  return { name, done: true, label: 'idle' };
}

/*
 * A queue with no live session cannot drain, so sleeping would strand it.
 * Only checks the parent repo of a live worktree session — the common case
 * where work is queued against the repo while the session runs in a worktree.
 * Scanning the whole disk would cost more than it is worth.
 */
function orphanQueues(liveCwds) {
  const live = new Set(liveCwds);
  const roots = new Set(
    liveCwds
      .map((cwd) => cwd.split(/[\\/]\.claude[\\/]worktrees[\\/]/)[0])
      .filter((root) => !live.has(root))
  );

  return [...roots]
    .map((cwd) => ({ cwd, n: q.load(cwd).items.length }))
    .filter((o) => o.n > 0);
}

function sleepPc() {
  // If hibernation is enabled Windows hibernates instead of sleeping; either
  // way the machine powers down.
  execFile('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0'], (err) => {
    if (err) console.log(`Sleep command failed: ${err.message}`);
  });
}

// ---------------------------------------------------------------- main

console.log('ClaudeQue - sleep when idle');
console.log(
  `Sleeping once every live Claude Code session has an empty queue${
    SKIP_CODEX ? '' : ', and Codex,'
  } has been quiet ` +
    `for ${IDLE_MINUTES} minutes${DRY_RUN ? ' (DRY RUN - will not sleep)' : ''}.`
);
console.log('Close this window or press Ctrl+C to cancel.\n');

let cleanPolls = 0;
let lastLine = '';

function tick() {
  const live = liveSessions();
  const codex = SKIP_CODEX ? null : codexStatus();

  if (!live.length && !codex) {
    console.log(`[${stamp()}] Nothing running.`);
  }

  const results = live.map(statusOf);
  if (codex) results.push(codex);
  const orphans = orphanQueues(live);
  const line =
    results.map((r) => `${r.name}: ${r.label}`).join(' | ') +
    orphans.map((o) => ` | ${path.basename(o.cwd)}: ${o.n} queued, NO SESSION`).join('');

  if (line !== lastLine) {
    lastLine = line;
    if (line.trim()) console.log(`[${stamp()}] ${line}`);
  }

  const blocked = results.some((r) => r.blocked) || orphans.length;
  const allDone = results.every((r) => r.done);

  if (blocked || !allDone) {
    cleanPolls = 0;
    return;
  }

  cleanPolls += 1;
  if (cleanPolls < CLEAN_POLLS_REQUIRED) {
    console.log(`[${stamp()}] All idle (${cleanPolls}/${CLEAN_POLLS_REQUIRED} confirmations)`);
    return;
  }

  clearInterval(timer);

  /*
   * State the total before anything irreversible happens: once the machine is
   * asleep nobody is reading the screen, and after it wakes this line is the
   * only record of how long the wait actually took.
   */
  const started = new Date(STARTED_AT).toTimeString().slice(0, 8);
  console.log(`\n[${stamp()}] Everything is finished.`);
  console.log(`Waited ${elapsed()} (started ${started}, finished ${stamp()}).`);

  if (DRY_RUN) {
    console.log('Dry run - not sleeping.');
    return;
  }

  console.log(`Sleeping in ${COUNTDOWN_SECONDS}s. Press Ctrl+C to cancel.`);
  let left = COUNTDOWN_SECONDS;
  const countdown = setInterval(() => {
    left -= 10;
    if (left > 0) {
      console.log(`  ${left}s...`);
      return;
    }
    clearInterval(countdown);
    console.log(`Sleeping now after ${elapsed()}.`);
    sleepPc();
  }, 10_000);
}

const timer = setInterval(tick, POLL_MS);
tick();
