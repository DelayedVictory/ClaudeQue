/*
 * Work a Claude Code session is still waiting on, read from its transcript.
 *
 * A session whose turn has ended can still be very much busy: it may be
 * waiting on a background build, a background subagent, a monitor, or a
 * scheduled wakeup. None of those write to the transcript while they run — a
 * build piped through `Select-Object -Last 4` writes nothing at all until it
 * finishes — so transcript silence says nothing about whether it is done. A PC
 * was slept 17 minutes into exactly that.
 *
 * The transcript does record both ends of every piece of background work,
 * though: the launch (a tool call and its result) and the completion (a
 * <task-notification> with a terminal status). Pending work is the launches
 * with no completion yet.
 *
 * Everything is matched STRUCTURALLY — a real tool call, its real result, a
 * real notification message — never by searching the text. Tool output that
 * merely mentions "running in background with ID" (a grep over a transcript,
 * say) must not register as a launch, or that session would never be idle.
 * Unescaped quotes help: in a JSON line they only occur in structure, never
 * inside string values, so the prefilters below cannot be tripped by content.
 */

const fs = require('fs');
const { StringDecoder } = require('string_decoder');

const CHUNK_BYTES = 8 << 20;
/* Past this a launch is assumed dead, not busy — a task that died without a
   notification must not hold the machine awake forever. */
const MAX_AGE_MS = 12 * 60 * 60 * 1000;
const STOP = Symbol('stop');

const LAUNCH_HINT =
  /"run_in_background":true|"name":"(?:Agent|Monitor|Workflow|TaskStop|KillShell|KillBash|ScheduleWakeup)"/;
/* Any id: matching is already exact via the awaited-results map, and pinning
   the current "toolu_" prefix would make detection fail silently if it ever
   changed. */
const RESULT_IDS = /"tool_use_id":"([^"]+)"/g;
const STOPPERS = new Set(['TaskStop', 'KillShell', 'KillBash']);

/* Monitor events arrive as notifications with no status; they are progress,
   not an ending. Anything else that names a status is treated as final, so an
   unfamiliar terminal status cannot strand a task as pending. */
const NON_TERMINAL = /^(running|in_progress|started|progress|pending)$/i;

/* Our own observers are not work: the queue watcher reports on a queue that is
   checked directly anyway, and a sleep script launched by Claude would
   otherwise keep itself awake forever. */
const OWN_OBSERVER = /hook\.js"?\s+watch\b|sleep-when-idle|SleepWhenIdle/i;

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (p && p.text) || '').join(' ');
  return '';
}

class TranscriptActivity {
  /* chunkBytes is only ever overridden by tests, to force chunk boundaries. */
  constructor(file, { chunkBytes = CHUNK_BYTES } = {}) {
    this.file = file;
    this.chunkBytes = chunkBytes;
    this.reset();
  }

  reset() {
    this.offset = 0;
    this.carry = '';
    this.decoder = new StringDecoder('utf8');
    this.lastAt = 0;
    this.awaitingResult = new Map(); // tool_use id -> { name, at, input }
    this.pending = new Map(); // tool_use id -> launch
    this.wakeup = null;
  }

  /*
   * Consume whatever was appended since the last call, so a gigabyte
   * transcript is read once and then only its tail. `until` stops at a
   * moment in the past — for replaying an incident.
   */
  read(until = Infinity) {
    let fd;
    try {
      fd = fs.openSync(this.file, 'r');
    } catch {
      return;
    }
    try {
      const size = fs.fstatSync(fd).size;
      if (size < this.offset) this.reset(); // truncated or replaced

      const buf = Buffer.allocUnsafe(this.chunkBytes);
      while (this.offset < size) {
        const n = fs.readSync(fd, buf, 0, Math.min(this.chunkBytes, size - this.offset), this.offset);
        if (n <= 0) break;
        this.offset += n;
        // The decoder carries a multi-byte character split across chunks.
        const lines = (this.carry + this.decoder.write(buf.subarray(0, n))).split('\n');
        this.carry = lines.pop();
        for (const line of lines) {
          if (this.handleLine(line, until) === STOP) return;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  handleLine(line, until) {
    if (!line) return undefined;

    const launch = line.includes('"type":"tool_use"') && LAUNCH_HINT.test(line);
    const notice = line.includes('<task-notification>');
    let result = false;
    if (this.awaitingResult.size && line.includes('"tool_use_id":"')) {
      RESULT_IDS.lastIndex = 0;
      let m;
      while ((m = RESULT_IDS.exec(line)) !== null) {
        if (this.awaitingResult.has(m[1])) {
          result = true;
          break;
        }
      }
    }
    if (!launch && !notice && !result) return undefined;

    let o;
    try {
      o = JSON.parse(line);
    } catch {
      return undefined;
    }
    const at = Date.parse(o.timestamp) || this.lastAt;
    this.lastAt = at;
    if (at > until) return STOP;

    /*
     * A completion is recorded in up to four shapes: a queue-operation when
     * the harness enqueues it (written for every task, the moment it ends),
     * an attachment when it is delivered mid-turn, a second queue-operation
     * when it is removed, and a user message only if it arrives while idle.
     * Reading only the user message misses every task that finished mid-turn.
     */
    if (o.type === 'queue-operation' && typeof o.content === 'string') {
      this.onNotice(o.content);
      return undefined;
    }
    if (o.type === 'attachment' && o.attachment && typeof o.attachment.prompt === 'string') {
      this.onNotice(o.attachment.prompt);
      return undefined;
    }

    const content = o.message && o.message.content;
    if (o.type === 'assistant' && Array.isArray(content)) {
      for (const b of content) if (b && b.type === 'tool_use') this.onToolUse(b, at);
    } else if (o.type === 'user') {
      if (Array.isArray(content)) {
        for (const b of content) {
          if (!b) continue;
          if (b.type === 'tool_result') this.onToolResult(b);
          else if (b.type === 'text') this.onNotice(b.text || '');
        }
      } else if (typeof content === 'string') {
        this.onNotice(content);
      }
    }
    return undefined;
  }

  onToolUse(b, at) {
    const input = b.input || {};

    if (b.name === 'ScheduleWakeup') {
      if (input.stop) {
        this.wakeup = null;
      } else {
        // The runtime clamps delays to [60, 3600] seconds.
        const delay = Math.min(3600, Math.max(60, Number(input.delaySeconds) || 0));
        this.wakeup = { at, fireAt: at + delay * 1000 };
      }
      return;
    }

    const shell = (b.name === 'Bash' || b.name === 'PowerShell') && input.run_in_background === true;
    const other = ['Agent', 'Monitor', 'Workflow'].includes(b.name) || STOPPERS.has(b.name);
    if (shell || other) this.awaitingResult.set(b.id, { name: b.name, at, input });
  }

  onToolResult(b) {
    const w = this.awaitingResult.get(b.tool_use_id);
    if (!w) return;
    this.awaitingResult.delete(b.tool_use_id);
    if (b.is_error) return; // it never started

    const text = textOf(b.content).trim();
    const id = (re) => (text.match(re) || [])[1] || null;

    if (w.name === 'Bash' || w.name === 'PowerShell') {
      const taskId = id(/^Command running in background with ID: ?([\w-]+)/);
      if (taskId && !OWN_OBSERVER.test(String(w.input.command || ''))) {
        this.add(b.tool_use_id, 'shell', taskId, w, w.input.description || w.input.command);
      }
    } else if (w.name === 'Agent') {
      // A foreground agent returns its answer here; only a background one
      // reports that it launched.
      if (/launched successfully/i.test(text)) {
        this.add(b.tool_use_id, 'agent', id(/agentId: ?([\w-]+)/), w, w.input.description);
      }
    } else if (w.name === 'Monitor') {
      // A persistent monitor is a standing watcher, not work being awaited.
      if (w.input.persistent) return;
      const l = this.add(b.tool_use_id, 'monitor', id(/\(task ([\w-]+)/), w, w.input.description);
      const timeout = Number(w.input.timeout_ms);
      if (timeout > 0) l.expiresAt = w.at + timeout;
    } else if (w.name === 'Workflow') {
      this.add(b.tool_use_id, 'workflow', id(/\b(wf_[\w-]+)/), w, 'workflow');
    } else if (STOPPERS.has(w.name)) {
      const stopped = id(/Successfully stopped task: ?([\w-]+)/);
      if (stopped) this.removeTask(stopped);
    }
  }

  onNotice(raw) {
    const t = raw.trimStart();
    if (!t.startsWith('<task-notification>')) return;
    const status = ((t.match(/<status>([^<]*)<\/status>/) || [])[1] || '').trim();
    if (!status || NON_TERMINAL.test(status)) return;

    const toolUseId = (t.match(/<tool-use-id>([^<]*)<\/tool-use-id>/) || [])[1];
    if (toolUseId) this.pending.delete(toolUseId);
    // An orphan summary lists several tasks in one notification.
    for (const m of t.matchAll(/<task-id>([^<]*)<\/task-id>/g)) this.removeTask(m[1]);
  }

  add(toolUseId, kind, taskId, w, label) {
    const launch = {
      toolUseId,
      kind,
      taskId,
      at: w.at,
      label: String(label || kind).replace(/\s+/g, ' ').slice(0, 60),
    };
    this.pending.set(toolUseId, launch);
    return launch;
  }

  removeTask(taskId) {
    for (const [key, l] of this.pending) if (l.taskId === taskId) this.pending.delete(key);
  }

  /*
   * `since` is when the session's process started: work launched before a
   * restart died with the old process, whether or not a notification says so.
   */
  status({ now = Date.now(), since = 0 } = {}) {
    const tasks = [...this.pending.values()].filter(
      (l) => l.at >= since && now - l.at < MAX_AGE_MS && !(l.expiresAt && l.expiresAt <= now)
    );
    const w = this.wakeup;
    const wakeupAt = w && w.at >= since && w.fireAt > now ? w.fireAt : null;
    return { tasks, wakeupAt };
  }
}

module.exports = { TranscriptActivity, MAX_AGE_MS };
