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
const { TranscriptActivity } = require('./claude-activity');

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

/*
 * Live sessions, discovered fresh each poll — they come and go. Claude Code
 * writes one file per running process naming its session, folder and start
 * time; the start time bounds which background work can still be running,
 * since anything launched before a restart died with the old process.
 */
function liveSessions() {
  const bySession = new Map();
  let files = [];
  try {
    files = fs.readdirSync(SESSIONS_DIR).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  for (const f of files) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, f), 'utf8'));
      if (!s.cwd || !s.sessionId) continue;
      const seen = bySession.get(s.sessionId);
      // A resumed session can briefly have two process files; keep the newer.
      if (!seen || (s.startedAt || 0) > seen.startedAt) {
        bySession.set(s.sessionId, { cwd: s.cwd, sessionId: s.sessionId, startedAt: s.startedAt || 0 });
      }
    } catch {
      /* half-written or unreadable - skip this poll */
    }
  }
  return [...bySession.values()];
}

/*
 * Claude Code encodes a project path into a transcript directory name by
 * replacing : \ / and . with a dash. The dot matters — without it, worktree
 * paths under .claude never resolve and the session looks permanently idle.
 */
const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const projectDir = (cwd) => path.join(PROJECTS_DIR, cwd.replace(/[:\\/.]/g, '-'));

function transcriptOf(session) {
  const direct = path.join(projectDir(session.cwd), `${session.sessionId}.jsonl`);
  if (fs.existsSync(direct)) return direct;
  // The folder it started in is usually right, but fall back to a search.
  try {
    for (const d of fs.readdirSync(PROJECTS_DIR)) {
      const p = path.join(PROJECTS_DIR, d, `${session.sessionId}.jsonl`);
      if (fs.existsSync(p)) return p;
    }
  } catch {
    /* no projects dir */
  }
  return null;
}

/* One tracker per session, kept across polls so each only reads what's new. */
const trackers = new Map();

function activityOf(session) {
  let t = trackers.get(session.sessionId);
  if (!t) {
    const file = transcriptOf(session);
    if (!file) return null;
    t = new TranscriptActivity(file);
    trackers.set(session.sessionId, t);
  }
  t.read();
  return t.status({ since: session.startedAt });
}

function minutesSince(ms) {
  return Math.max(0, Math.round((Date.now() - ms) / 60000));
}

function quietMinutes(file) {
  try {
    return (Date.now() - fs.statSync(file).mtimeMs) / 60000;
  } catch {
    return Infinity;
  }
}

function statusOf(session, name) {
  const { cwd } = session;
  const state = q.load(cwd);
  const waiting = state.items.length;

  // A paused queue with work in it will never drain on its own. Sleeping would
  // strand it, so treat it as a blocker and say why rather than waiting mutely.
  if (state.paused && waiting) {
    return { name, done: false, blocked: true, label: `PAUSED, ${waiting} held` };
  }
  if (waiting) return { name, done: false, label: `${waiting} queued` };

  /*
   * Background work beats any amount of silence. A session that ended its
   * turn to wait on a build writes nothing until the build reports back, so
   * without this it reads as idle — which is how a PC got slept 19 minutes
   * into a one-hour soak test.
   */
  const act = activityOf(session);
  if (act && act.tasks.length) {
    const oldest = act.tasks.reduce((a, b) => (a.at <= b.at ? a : b));
    const more = act.tasks.length > 1 ? ` +${act.tasks.length - 1} more` : '';
    return {
      name,
      done: false,
      label: `waiting on "${oldest.label}" (${minutesSince(oldest.at)}m)${more}`,
    };
  }
  if (act && act.wakeupAt) {
    const mins = Math.max(1, Math.round((act.wakeupAt - Date.now()) / 60000));
    return { name, done: false, label: `wakeup scheduled in ${mins}m` };
  }

  // Last resort for a turn still in progress: the transcript going quiet.
  const file = trackers.get(session.sessionId) && trackers.get(session.sessionId).file;
  const idle = file ? quietMinutes(file) : Infinity;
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

/* Folder name, disambiguated when two sessions share a folder. */
function namesFor(sessions) {
  const counts = {};
  for (const s of sessions) {
    const n = path.basename(s.cwd);
    counts[n] = (counts[n] || 0) + 1;
  }
  return sessions.map((s) => {
    const n = path.basename(s.cwd);
    return counts[n] > 1 ? `${n} (${s.sessionId.slice(0, 4)})` : n;
  });
}

function tick() {
  const live = liveSessions();
  const codex = SKIP_CODEX ? null : codexStatus();

  if (!live.length && !codex) {
    console.log(`[${stamp()}] Nothing running.`);
  }

  const names = namesFor(live);
  const results = live.map((s, i) => statusOf(s, names[i]));
  if (codex) results.push(codex);
  const orphans = orphanQueues([...new Set(live.map((s) => s.cwd))]);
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
