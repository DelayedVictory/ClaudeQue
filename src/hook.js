#!/usr/bin/env node
/*
 * ClaudeQue Stop hook.
 *
 * Claude Code's built-in queue flushes at the next LLM pause — between tool
 * calls, after a subagent returns — so a batch of prompts lands mid-task. The
 * Stop hook fires only at true end-of-turn, so releasing one prompt per fire
 * gives strict one-at-a-time delivery.
 *
 * Hook mode (invoked by Claude Code, hook JSON on stdin):
 *   node src/hook.js stop
 *
 * CLI (acts on the queue for the current directory):
 *   node src/hook.js add "text" | list | edit <n> "text" | move <n> <up|down>
 *   node src/hook.js remove <n> | pause | resume | clear | parked | unpark
 *   node src/hook.js requeue-last   put an interrupted task back at the front
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const q = require('./queue');

/*
 * Queued tasks run unattended, so the user is not there to answer anything.
 * A clarifying question ends the turn — the queue then moves on and the task is
 * left half-done. So the instruction is: decide and proceed, or park it.
 */
const PREFIX =
  'New queued task from the user (unrelated to the work above). ' +
  'Treat this as a fresh request and start it now.\n\n' +
  'IMPORTANT — this task came from a queue and is running unattended. ' +
  'The user is not watching and cannot answer questions.\n' +
  '- Do NOT ask clarifying questions. Choose the most reasonable ' +
  'interpretation, proceed, and state the assumption you made.\n' +
  '- Do NOT stop to request approval for an approach. Pick one.\n' +
  '- Only if the task is genuinely impossible without an answer ' +
  '(missing credentials, a destructive choice with no safe default), park it:\n' +
  `    node "${__filename.replace(/\\/g, '/')}" park "<the task>" "<what you need to know>"\n` +
  '  then say one line about parking it and stop. The remaining queue continues, ' +
  'and the user reviews parked tasks at the end.\n\n' +
  'The task:\n\n';

/*
 * Two settings files defining the same hook fire milliseconds apart.
 * Overridable so tests can exercise the window boundary.
 *
 * Known edge: if Claude produces a byte-identical reply for two queue items
 * within this window, the second pop is suppressed and the queue waits a turn.
 * A one-turn delay beats the alternative — silently eating a prompt.
 */
const DUPLICATE_WINDOW_MS = Number(process.env.CLAUDEQUE_DEDUPE_MS) || 2000;

function sha1(s) {
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
}

/*
 * Only JSON may go to stdout — anything else corrupts the hook response.
 *
 * Never process.exit() here: it tears the process down before an async stdout
 * pipe has flushed, silently truncating the response. Set exitCode and let Node
 * drain. THROWN_EXIT unwinds so callers can treat emit() as terminal.
 */
const THROWN_EXIT = Symbol('emit');

function emit(obj) {
  if (obj) process.stdout.write(JSON.stringify(obj));
  process.exitCode = 0;
  throw THROWN_EXIT;
}

/*
 * A resumed task was already started once and cut short by a rate limit, an
 * interrupt or a crash, so some of the work may exist already. Redoing it
 * blindly can duplicate edits; ignoring that risk is worse than the cost of
 * one look at the current state.
 */
const RESUMED_NOTE =
  'NOTE: this task was INTERRUPTED partway through and is being resumed, so ' +
  'part of it may already be done.\n' +
  'Before changing anything, check the current state — `git status`, ' +
  '`git diff`, and the files this task touches — and continue from where it ' +
  'got to rather than starting over. Say briefly what you found already done.\n\n';

/*
 * Fired once when a run's last task completes. Suggested-task chips are not
 * readable from disk — only the todo list is — but Claude has its own
 * suggestions in context, so asking is the way to reach them.
 *
 * The explicit permission to answer "nothing" matters: without it Claude
 * invents work to look useful, and a queue that refills itself with
 * manufactured tasks is worse than one that ends.
 */
function wrapUpTask(delivered) {
  return (
    `The queue is now empty — ${delivered} task${delivered === 1 ? '' : 's'} delivered.\n\n` +
    'Before this run finishes, review it: anything you flagged as a suggested ' +
    'task, noticed in passing and set aside, or left unfinished.\n\n' +
    'If there is outstanding work worth doing now, queue each item:\n' +
    `  node "${__filename.replace(/\\/g, '/')}" add "<the task>" --wrapup\n` +
    'Then reply with one line saying how many you queued.\n\n' +
    'If there is nothing outstanding, say so in one line and stop. Do NOT ' +
    'invent work — "nothing outstanding" is a good answer, and padding the ' +
    'queue with make-work is worse than ending it.'
  );
}

/*
 * `block` is the hook API's word for "do not stop yet" — it blocks the stop,
 * not the prompt, and `reason` becomes Claude's next instruction.
 */
function injection(item) {
  const body = (item.resumed ? RESUMED_NOTE : '') + item.text;
  return { decision: 'block', reason: PREFIX + body };
}

function preview(text, n = 60) {
  const oneLine = String(text).replace(/\s+/g, ' ').trim();
  return oneLine.length > n ? oneLine.slice(0, n) + '...' : oneLine;
}

// ---------------------------------------------------------------- hook

/*
 * que: / queue: / q: — must start the message (or a later line).
 *
 * `next:` was a trigger too, inherited from the plugin this borrowed the Stop
 * hook idea from, and dropped: it is ordinary English at the start of a line,
 * so a prompt like "…the compost bin\nnext: match the contract UI" silently
 * split into two tasks and the second lost what "it" referred to.
 */
const QUEUE_TRIGGER = /^(?:que|queue|q):[ \t]*/i;
const QUEUE_TRIGGER_LINE = /^[ \t]*(?:que|queue|q):[ \t]*/i;

/*
 * Split a queue command into items. A message is normally ONE item, so that
 * multi-line prompts survive whole:
 *
 *   que: fix the header
 *        - keep it centred          -> one item, both lines
 *
 * But repeating the prefix on later lines is an obvious way to queue several,
 * so each line that starts with a trigger begins a new item:
 *
 *   que: something 1
 *   que: something 2                -> two items
 */
function splitItems(prompt) {
  const items = [];
  let current = null;

  for (const line of prompt.split('\n')) {
    const match = line.match(QUEUE_TRIGGER_LINE);
    if (match) {
      if (current !== null) items.push(current);
      current = line.slice(match[0].length);
    } else if (current !== null) {
      current += '\n' + line;
    }
  }
  if (current !== null) items.push(current);

  return items.map((t) => t.trim()).filter(Boolean);
}

function handleEnqueue(payload, cwd) {
  const prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
  const match = prompt.match(QUEUE_TRIGGER);

  /*
   * Log every invocation, not just matches. A silent no-match and the hook
   * never firing look identical otherwise — and whether this fires for
   * messages sent while Claude is BUSY is the whole question.
   */
  q.log(cwd, {
    event: 'enqueue-seen',
    session: payload.session_id,
    promptLen: prompt.length,
    head: prompt.slice(0, 40),
    matched: !!match,
  });

  if (!match) emit(null); // not a queue command — let it through untouched

  const texts = splitItems(prompt);
  if (!texts.length) emit(null);

  const wasEmpty = q.load(cwd).items.length === 0;
  for (const text of texts) q.add(cwd, text, { session: payload.session_id });
  const n = q.load(cwd).items.length;

  /*
   * A queued run is invisible: it happens inside one long turn that the UI
   * collapses, and the desktop app renders neither statusLine nor
   * systemMessage (both verified). A background task is the one surface whose
   * output stays visible, but hooks cannot register one — only Claude can, via
   * the Bash tool. So ask, on the first item of a run, and let the lock stop
   * duplicates if this fires more than once.
   */
  const startWatcher = wasEmpty && !watcherAlreadyRunning(cwd);

  q.log(cwd, {
    event: 'enqueue',
    session: payload.session_id,
    added: texts.length,
    queueLen: n,
  });

  /*
   * Deliberately do NOT block the prompt.
   *
   * Blocking meant no turn ever started, and the queue only advances when a
   * turn ENDS — so queueing while Claude was idle parked the queue until the
   * user sent another message. Letting the prompt through costs one trivial
   * acknowledgement turn, and the end of that turn is what kicks the queue off.
   *
   * additionalContext tells Claude the task is already queued and must not be
   * performed now; the Stop hook delivers it a moment later.
   */
  emit({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext:
        `[ClaudeQue] This message is a queue command. ` +
        `${texts.length === 1 ? 'The task has' : `${texts.length} tasks have`} ALREADY been ` +
        `added to the queue (${n} waiting) — do NOT do ${texts.length === 1 ? 'it' : 'them'} now, ` +
        `and do not restate ${texts.length === 1 ? 'it' : 'them'}. ` +
        (startWatcher
          ? `\n\nFIRST, in this same turn, start the progress watcher as a BACKGROUND task ` +
            `(Bash with run_in_background: true), so the user can follow the run in the ` +
            `background-tasks panel:\n` +
            `  node "${__filename.replace(/\\/g, '/')}" watch "${cwd.replace(/\\/g, '/')}"\n` +
            `Do not wait for it and do not report its output. Then reply with one short line, ` +
            `e.g. "Queued — ${n} waiting. Watching in the background."\n\n`
          : `Reply with exactly one short line, e.g. "Queued — ${n} waiting.", then stop. `) +
        `The Stop hook will deliver queued items one at a time, starting as soon as this ` +
        `turn ends.`,
    },
  });
}

/* How long after the last delivery a run still counts as in progress. */
const RUN_ACTIVE_MS = 10 * 60 * 1000;

/*
 * "Running" means an item was delivered recently — NOT merely that items are
 * waiting. A queue can sit pending for hours (queued then left, or a restart
 * mid-run), and during that time the session is just an ordinary chat that
 * must keep its ability to ask questions.
 *
 * A pop is what starts the clock, so this is true from the first delivery
 * until RUN_ACTIVE_MS after the last one, covering the final item as it runs.
 */
function queueIsRunning(state) {
  if (state.paused) return false;
  return (
    state.consecutiveBlocks > 0 &&
    Date.now() - (state.lastPopAt || 0) < RUN_ACTIVE_MS
  );
}

/*
 * Tools that stall a queue by design: they render a dialog and wait for a
 * human. The turn stays open, so no Stop hook fires and everything behind it
 * freezes — and bypassPermissions does not help, since it approves the tool
 * *running*, and running it means waiting.
 */
const BLOCKING_TOOLS = new Set(['AskUserQuestion']);

/*
 * Only interferes with the tools that stall a queue. Everything else defers to
 * the normal permission flow — whatever gate the session already has stays
 * exactly as it is.
 */
function handlePreTool(payload, cwd) {
  if (!BLOCKING_TOOLS.has(payload.tool_name)) emit(null);

  const state = q.load(cwd);
  if (!queueIsRunning(state)) emit(null); // not a queued run — leave it alone

  q.log(cwd, {
    event: 'deny-question',
    session: payload.session_id,
    tool: payload.tool_name,
    input: preview(JSON.stringify(payload.tool_input || {}), 300),
    queueLen: state.items.length,
  });

  emit({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason:
        'ClaudeQue: this task is running unattended from a queue — nobody is ' +
        'there to answer, and waiting would freeze every task behind it. ' +
        'Do not ask. Choose the most reasonable option, proceed, and state the ' +
        'assumption you made. If the task is genuinely impossible without an ' +
        'answer, park it instead:\n' +
        `  node "${__filename.replace(/\\/g, '/')}" park "<the task>" "<what you need to know>"\n` +
        'then say one line about parking it and stop, so the rest of the queue continues.',
    },
  });
}

function handleStop(payload, cwd) {
  const state = q.load(cwd);
  const before = state.items.length;

  /*
   * Idempotency guard. Hooks defined in more than one settings file all fire,
   * so one turn-end can invoke this twice, consuming two prompts.
   *
   * Do NOT key on prompt_id alone: injected prompts continue the SAME turn, so
   * prompt_id is stable across an entire queued run and every legitimate
   * follow-up would look like a duplicate. Key on the assistant message that
   * triggered this stop — that differs per iteration — and only suppress fires
   * landing within the window, since true double-fires are milliseconds apart.
   */
  const turnKey = sha1(
    `${payload.prompt_id || ''}::${payload.last_assistant_message || ''}`
  );
  const sinceLast = Date.now() - (state.lastPopAt || 0);
  if (turnKey === state.lastTurnKey && sinceLast < DUPLICATE_WINDOW_MS) {
    q.log(cwd, {
      event: 'stop',
      session: payload.session_id,
      action: 'duplicate-invocation',
      sinceLastMs: sinceLast,
      queueLen: before,
    });
    emit({});
  }

  /*
   * Each item goes back to the session that queued it (see q.add): several
   * sessions can share one folder, and a task queued in one must not reach
   * another. A run belongs to the session that took its last item, so another
   * session's stop neither takes the wrap-up nor ends the run's count.
   */
  const me = payload.session_id || null;
  const mineAt = state.items.findIndex((it) => q.isFor(it, me));
  const runIsMine = !state.lastSession || !me || state.lastSession === me;
  if (!state.paused && mineAt === -1 && (before > 0 || !runIsMine)) {
    q.log(cwd, {
      event: 'stop',
      session: me,
      action: before > 0 ? 'none-for-this-session' : 'another-sessions-run',
      queueLen: before,
    });
    emit({});
  }

  if (state.paused || before === 0) {
    /*
     * A run just finished. Ask once whether anything should follow it.
     * wrapUpDone is cleared only by delivering an item that did NOT come from
     * a wrap-up, so a wrap-up cannot chain into another one and grow the queue
     * indefinitely while nobody is watching.
     */
    const runFinished = !state.paused && state.consecutiveBlocks > 0;
    if (runFinished && !state.wrapUpDone && !process.env.CLAUDEQUE_NO_WRAPUP) {
      state.wrapUpDone = true;
      q.save(cwd, state);
      q.log(cwd, {
        event: 'stop',
        session: payload.session_id,
        action: 'wrap-up',
        delivered: state.consecutiveBlocks,
      });
      emit({ decision: 'block', reason: wrapUpTask(state.consecutiveBlocks) });
    }

    q.log(cwd, {
      event: 'stop',
      session: payload.session_id,
      stop_hook_active: payload.stop_hook_active,
      queueLen: before,
      action: state.paused ? 'paused' : 'empty',
      consecutiveBlocks: state.consecutiveBlocks,
    });
    state.consecutiveBlocks = 0;
    q.save(cwd, state);
    emit({}); // let Claude stop normally
  }

  const [item] = state.items.splice(mineAt, 1);
  state.consecutiveBlocks += 1;
  state.lastTurnKey = turnKey;
  state.lastPopAt = Date.now();
  state.lastItem = item.text;
  state.lastSession = me;
  // Only real work re-arms the wrap-up; tasks a wrap-up produced do not, or
  // each round of follow-ups would trigger another round.
  if (!item.fromWrapUp) state.wrapUpDone = false;
  q.save(cwd, state);

  q.log(cwd, {
    event: 'stop',
    session: payload.session_id,
    stop_hook_active: payload.stop_hook_active,
    queueLenBefore: before,
    queueLenAfter: state.items.length,
    consecutiveBlocks: state.consecutiveBlocks,
    injected: preview(item.text),
  });

  emit(injection(item));
}

// ---------------------------------------------------------------- statusline

/*
 * Renders queue progress in Claude Code's status line, so a long run is
 * visible without opening a terminal.
 *
 * `consecutiveBlocks` doubles as the count delivered in the current run: it
 * increments on every pop and resets when the queue empties, so done + waiting
 * gives the run total without storing it separately.
 */
const DIM = '\x1b[2m';
const ORANGE = '\x1b[38;5;209m';
const RED = '\x1b[38;5;167m';
const RESET = '\x1b[0m';

function ago(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60}m`;
}

function handleStatusline(payload) {
  const cwd = (payload.workspace && payload.workspace.current_dir) || payload.cwd;
  if (!cwd) return;


  const state = q.load(cwd);
  const waiting = state.items.length;
  const parked = q.loadParked(cwd).length;
  const running = queueIsRunning(state);

  // Nothing to report — stay out of the way entirely.
  if (!waiting && !parked && !running) return;

  const parts = [];

  if (state.paused) {
    parts.push(`${RED}⏸ ${waiting} queued (paused)${RESET}`);
  } else if (!waiting && running) {
    /*
     * The queue has emptied but the last item is still being worked on. This is
     * the longest unattended stretch of a run, so it is the worst possible
     * moment to show nothing at all.
     */
    const done = state.consecutiveBlocks || 0;
    parts.push(`${ORANGE}⏳ ${done}/${done}${RESET}`);
    parts.push(`${DIM}${ago(Date.now() - state.lastPopAt)}${RESET}`);
    parts.push(
      `${DIM}${state.lastItem ? `now: ${preview(state.lastItem, 40)}` : 'last item running'}${RESET}`
    );
  } else if (waiting && !running) {
    // Items are waiting but nothing has been delivered recently — queued then
    // left, or a restart mid-run. The queue only advances at the end of a turn,
    // so it needs a nudge; saying "4/12" here would imply it was still moving.
    parts.push(`${ORANGE}⏳ ${waiting} waiting${RESET}`);
    parts.push(`${DIM}send any message to start${RESET}`);
  } else if (waiting) {
    const done = state.consecutiveBlocks || 0;
    const total = done + waiting;
    parts.push(`${ORANGE}⏳ ${done}/${total}${RESET}`);

    if (state.lastPopAt) parts.push(`${DIM}${ago(Date.now() - state.lastPopAt)}${RESET}`);

    // What is running right now is the item popped last, which is no longer in
    // the queue — so show what is up next instead, which is in it.
    parts.push(`${DIM}next: ${preview(state.items[0].text, 45)}${RESET}`);
  }

  if (parked) parts.push(`${RED}⚑ ${parked} parked${RESET}`);

  process.stdout.write(parts.join(` ${DIM}·${RESET} `));
}

// ---------------------------------------------------------------- watch

/*
 * A long-running progress view, meant to be started as a background task so
 * its output streams into Claude Code's background-tasks panel.
 *
 * The desktop app has no surface for showing queue progress — it never invokes
 * statusLine, and systemMessage does not render (both verified) — and a queued
 * run happens inside one long turn that the UI collapses into a single
 * activity indicator. A background task is the one place output stays visible.
 *
 * Exits once the queue is empty and the run has gone quiet, so the task
 * completes naturally rather than lingering.
 */
const WATCH_POLL_MS = 3000;
const WATCH_QUIET_MS = 2 * 60 * 1000;
const WATCH_LOCK_STALE_MS = 15000;

function stamp() {
  return new Date().toTimeString().slice(0, 8);
}

function watchLock(cwd) {
  return path.join(q.stateDir(cwd), 'watch.lock');
}

/*
 * One watcher per project. The lock is heartbeated on every poll rather than
 * holding a pid, so a watcher killed without cleanup goes stale on its own and
 * the next run is not locked out forever.
 */
function watcherAlreadyRunning(cwd) {
  try {
    const age = Date.now() - fs.statSync(watchLock(cwd)).mtimeMs;
    return age < WATCH_LOCK_STALE_MS;
  } catch {
    return false;
  }
}

/*
 * Restarting Claude Code leaves any background task it started running as an
 * orphan: the process survives, but its panel entry is gone. The orphan keeps
 * heartbeating the lock, so no new — visible — watcher can start, and the run
 * looks unmonitored. Taking over means killing it first, otherwise two
 * watchers poll the same queue and only one is on screen.
 */
function takeOverFrom(cwd) {
  let pid;
  try {
    pid = Number(fs.readFileSync(watchLock(cwd), 'utf8').trim());
  } catch {
    return;
  }
  if (!pid || pid === process.pid) return;
  try {
    process.kill(pid);
    console.log(`Replaced an earlier watcher (pid ${pid}) that was no longer visible.`);
  } catch {
    /* already gone */
  }
}

function handleWatch(cwd, force) {
  if (watcherAlreadyRunning(cwd)) {
    if (!force) {
      console.log('A ClaudeQue watcher is already running for this project.');
      console.log('If it is not visible (e.g. Claude Code was restarted since),');
      console.log('re-run with --force to take over.');
      return;
    }
    takeOverFrom(cwd);
  }

  const touchLock = () => {
    try {
      fs.mkdirSync(q.stateDir(cwd), { recursive: true });
      fs.writeFileSync(watchLock(cwd), String(process.pid));
    } catch {
      /* the lock is an optimisation, never a requirement */
    }
  };
  const dropLock = () => {
    try {
      fs.unlinkSync(watchLock(cwd));
    } catch {
      /* already gone */
    }
  };
  process.on('exit', dropLock);
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));

  console.log(`ClaudeQue watching ${cwd}`);
  console.log('Streaming queue progress. Exits when the queue is done.\n');

  /*
   * Surface anything already parked at startup. A parked task is a question
   * waiting on the user, and it is otherwise silent — the run carries on
   * without it, so nothing ever prompts them to look.
   */
  const parkedAtStart = q.loadParked(cwd);
  if (parkedAtStart.length) {
    console.log(`${parkedAtStart.length} task(s) parked and awaiting your decision:`);
    parkedAtStart.forEach((it, i) => {
      console.log(`  ${i + 1}. ${preview(it.text, 90)}`);
      console.log(`     needs: ${preview(it.reason, 120)}`);
    });
    console.log('');
  }

  let lastSignature = null;
  let lastParked = parkedAtStart.length;
  let delivered = 0;
  let quietSince = null;

  const tick = () => {
    touchLock();
    const state = q.load(cwd);
    const waiting = state.items.length;
    const done = state.consecutiveBlocks || 0;
    const parked = q.loadParked(cwd).length;

    // Signature changes only on a real transition, so the log stays quiet
    // during the minutes a single item takes.
    /*
     * Report a park only when the count CHANGES. Including it in the delivery
     * line meant "2 parked" reprinted on every single item — 33 times in one
     * run — burying the fact that something new had been parked.
     */
    if (parked !== lastParked) {
      lastParked = parked;
      console.log(`[${stamp()}] ${parked} parked - awaiting your decision`);
    }

    const signature = `${waiting}|${done}|${state.paused}`;
    if (signature !== lastSignature) {
      lastSignature = signature;

      // Plain ASCII: this output lands in panels and consoles whose encoding
      // is not guaranteed, and mojibake in a progress view is worse than dull.
      if (state.paused) {
        console.log(`[${stamp()}] PAUSED - ${waiting} held`);
      } else if (waiting || done) {
        const total = done + waiting;
        // Name what is being worked on. Before the first delivery there is
        // nothing running yet, so the head of the queue is what to report.
        const label = done
          ? `now: ${preview(state.lastItem, 60)}`
          : `next: ${preview(state.items[0].text, 60)}`;
        console.log(`[${stamp()}] ${done}/${total} - ${label}`);
        delivered = done;
      }
    }

    const idle = !waiting && !queueIsRunning(state);
    if (idle) {
      quietSince = quietSince || Date.now();
      if (Date.now() - quietSince > WATCH_QUIET_MS) {
        console.log(`\n[${stamp()}] Queue finished - ${delivered} delivered.`);
        if (parked) console.log(`${parked} task(s) parked; run "parked" to review.`);
        clearInterval(timer);
        dropLock();
      }
    } else {
      quietSince = null;
    }
  };

  const timer = setInterval(tick, WATCH_POLL_MS);
  tick();
}

// ---------------------------------------------------------------- cli

function handleCli(mode, cwd, argv) {
  const state = q.load(cwd);

  if (mode === 'list') {
    if (!state.items.length) {
      console.log('Queue is empty.');
    } else {
      state.items.forEach((it, i) =>
        console.log(
          `${String(i + 1).padStart(2)}. ${it.resumed ? '[resumed] ' : ''}${preview(it.text, 100)}`
        )
      );
      console.log(`\n${state.items.length} queued.`);
    }
    if (state.paused) console.log('(queue is PAUSED)');
    return;
  }

  if (mode === 'clear') {
    q.clear(cwd);
    console.log('Queue cleared.');
    return;
  }

  /*
   * An item is popped BEFORE it is handed to Claude, so a turn that ends
   * abnormally — a rate limit, an interrupt, a crash — takes its task with it:
   * the queue resumes at the next item and that one silently never completes.
   * Recorded in lastItem precisely so it can be put back.
   */
  if (mode === 'requeue-last') {
    if (!state.lastItem) {
      console.log('Nothing to requeue - no item has been delivered yet.');
      return;
    }
    if (state.items[0] && state.items[0].text === state.lastItem) {
      console.log('Already at the front of the queue - nothing to do.');
      return;
    }
    q.add(cwd, state.lastItem, { front: true, resumed: true, session: state.lastSession });
    console.log(`Requeued at the front: ${preview(state.lastItem)}`);
    console.log('Marked as resumed - Claude will check what was already done first.');
    console.log(`${q.load(cwd).items.length} now waiting.`);
    return;
  }

  /*
   * The queue is text, so an image attached to a que: message would be lost.
   * Copying it next to the queue keeps the reference valid however long the
   * task waits, even if the original was in a temp directory.
   */
  if (mode === 'attach') {
    const dest = q.attach(cwd, argv[3]);
    if (!dest) {
      console.error('Usage: node src/hook.js attach <path-to-existing-file>');
      process.exitCode = 1;
      return;
    }
    console.log(dest.replace(/\\/g, '/'));
    return;
  }

  if (mode === 'park') {
    const item = q.park(cwd, argv[3], argv[4]);
    if (!item) {
      console.error('Usage: node src/hook.js park "<task>" "<what you need to know>"');
      process.exitCode = 1;
      return;
    }
    console.log(`Parked: ${preview(item.text)}`);
    console.log(`Needs:  ${item.reason}`);
    return;
  }

  if (mode === 'parked') {
    const items = q.loadParked(cwd);
    if (!items.length) {
      console.log('Nothing parked.');
      return;
    }
    items.forEach((it, i) => {
      console.log(`${String(i + 1).padStart(2)}. ${preview(it.text, 90)}`);
      console.log(`    needs: ${it.reason}`);
    });
    console.log(`\n${items.length} parked. Clear with: node src/hook.js unpark`);
    return;
  }

  if (mode === 'unpark') {
    const n = q.loadParked(cwd).length;
    q.clearParked(cwd);
    console.log(`Cleared ${n} parked task${n === 1 ? '' : 's'}.`);
    return;
  }

  if (mode === 'pause' || mode === 'resume') {
    const paused = q.setPaused(cwd, mode === 'pause');
    console.log(
      paused
        ? `Queue PAUSED (${state.items.length} held).`
        : `Queue resumed (${state.items.length} queued).`
    );
    return;
  }

  if (mode === 'remove') {
    const n = Number(argv[3]);
    if (!Number.isInteger(n) || n < 1 || n > state.items.length) {
      console.error(`Usage: node src/hook.js remove <1-${state.items.length}>`);
      process.exitCode = 1;
      return;
    }
    const target = state.items[n - 1];
    q.remove(cwd, target.id);
    console.log(`Removed #${n}: ${preview(target.text)}`);
    return;
  }

  if (mode === 'edit') {
    const n = Number(argv[3]);
    const text = argv.slice(4).join(' ');
    if (!Number.isInteger(n) || n < 1 || n > state.items.length || !text.trim()) {
      console.error(`Usage: node src/hook.js edit <1-${state.items.length}> "new text"`);
      process.exitCode = 1;
      return;
    }
    q.update(cwd, state.items[n - 1].id, text);
    console.log(`Updated #${n}: ${preview(text)}`);
    return;
  }

  if (mode === 'move') {
    const n = Number(argv[3]);
    const dir = String(argv[4] || '').toLowerCase();
    const delta = dir === 'up' ? -1 : dir === 'down' ? 1 : 0;
    if (!Number.isInteger(n) || !delta || !q.move(cwd, (state.items[n - 1] || {}).id, delta)) {
      console.error(`Usage: node src/hook.js move <1-${state.items.length}> <up|down>`);
      process.exitCode = 1;
      return;
    }
    console.log(`Moved #${n} ${dir}.`);
    return;
  }

  if (mode === 'add') {
    const fromWrapUp = argv.includes('--wrapup');
    const text = argv.slice(3).filter((a) => a !== '--wrapup').join(' ').trim();
    if (!text) {
      console.error('Usage: node src/hook.js add "prompt text" [--wrapup]');
      process.exitCode = 1;
      return;
    }
    const wasEmpty = state.items.length === 0;
    // Run by Claude in a session, the queue knows which one (see q.add); from a
    // terminal it doesn't, and the item goes to whichever session stops first.
    q.add(cwd, text, { fromWrapUp, session: process.env.CLAUDE_CODE_SESSION_ID });
    console.log(`Queued #${state.items.length + 1}: ${preview(text)}`);

    /*
     * Starting a run via the CLI means it came through the busy path — Claude
     * ran this itself because the message bypassed hooks. That path never sees
     * the enqueue hook, so the watcher would otherwise never start, and
     * queueing while Claude is busy is the normal case.
     */
    if (wasEmpty && !watcherAlreadyRunning(cwd)) {
      console.log(
        `\nACTION REQUIRED: start the progress watcher as a BACKGROUND task ` +
          `(Bash, run_in_background: true), then carry on:\n` +
          `  node "${__filename.replace(/\\/g, '/')}" watch "${cwd.replace(/\\/g, '/')}"`
      );
    }
    return;
  }

  console.error(`Unknown command: ${mode}`);
  process.exitCode = 1;
}

// ---------------------------------------------------------------- entry

function main() {
  const mode = process.argv[2];

  if (mode === 'watch') {
    const args = process.argv.slice(3);
    const force = args.includes('--force');
    handleWatch(args.find((a) => !a.startsWith('--')) || process.cwd(), force);
    return;
  }

  const cliModes = ['add', 'list', 'clear', 'pause', 'resume', 'remove',
    'edit', 'move', 'requeue-last', 'attach', 'park', 'parked', 'unpark'];
  const hookModes = ['stop', 'enqueue', 'pretool', 'statusline'];

  if (cliModes.includes(mode)) {
    handleCli(mode, process.cwd(), process.argv);
    return;
  }

  /*
   * Reject anything unrecognised here rather than falling through to the hook
   * path, where it would wait on stdin, find nothing, and exit 0 — making a
   * mistyped command look like it worked.
   */
  if (!hookModes.includes(mode)) {
    console.error(
      `Unknown command: ${mode || '(none)'}\n\n` +
        `Queue:  ${cliModes.join(' | ')}\n` +
        `Watch:  watch [projectDir] [--force]  (run as a background task)\n` +
        `Hooks:  ${hookModes.join(' | ')}  (invoked by Claude Code, not by hand)`
    );
    process.exitCode = 1;
    return;
  }

  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    let cwd = process.cwd();
    try {
      // Strip a UTF-8 BOM: some shells prepend one when piping.
      const payload = JSON.parse(raw.replace(/^﻿/, '').trim());
      cwd = payload.cwd || cwd;
      if (mode === 'stop') handleStop(payload, cwd);
      else if (mode === 'enqueue') handleEnqueue(payload, cwd);
      else if (mode === 'statusline') handleStatusline(payload);
      else handlePreTool(payload, cwd);
    } catch (err) {
      if (err === THROWN_EXIT) return; // normal termination
      // Anything else, malformed input included, must not break the session.
      q.log(cwd, {
        event: 'error',
        mode,
        message: String((err && err.message) || err),
        rawPreview: raw.slice(0, 200),
      });
      process.exitCode = 0;
    }
  });
}

main();
