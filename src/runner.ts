import { randomUUID } from 'node:crypto';
import { OAuthFile } from './oauth.js';
import { Board, BoardError, IdentityMismatch, pickupReceipt } from './board.js';
import { Harness } from './native.js';
import {
  digest, journal, log, positive, resources, target, uuid,
  type AssignmentWin, type Attempt, type Claim, type Config, type Observation, type Pointer, type Report, type WakeEvent, type Won,
} from './local.js';

const day = 24 * 60 * 60 * 1000;
const notificationLimit = 10_000;
const pageLimit = 32;

// A native health failure shares retry timing with network errors, but
// carries no new evidence about the listener's board access.
class HealthFailure extends Error {
  readonly reason = 'transient';
  readonly retryMs = 0;
}

function inWindow(at: number) {
  const age = Date.now() - at;
  return age >= 0 && age < day;
}

export class Runner {
  private readonly state: ReturnType<typeof journal>;
  private readonly harness: Harness;
  private readonly active = new Set<number>();
  private readonly notifying = new Set<string>();
  private readonly atStartup: WeakSet<Attempt>;
  private cursor?: { after: string; anchor: string; span: number; remaining: number };
  private trial: boolean;
  private stopping = false;
  private changed = false;
  private interrupt?: () => void;
  private readonly context: string;

  constructor(private readonly config: Config, private readonly kinds?: string[], invocation?: string) {
    this.state = journal(config);
    // Only a matching live service invocation can attest to active runs.
    // A previous invocation's launch markers stay reserved and uncertain.
    if (invocation) {
      this.state.data.observation = { invocation, active: [], access: 'unknown' };
      this.state.save();
    } else if (this.state.data.observation) {
      delete this.state.data.observation;
      this.state.save();
    }
    this.context = target(config);
    this.atStartup = new WeakSet(this.attempts());
    this.harness = new Harness(config);
    // Only a fault inherited at startup can grant one trial. Keep the
    // durable fault through the trial so a crash cannot open all slots.
    this.trial = config.harness !== 'command' && !!this.state.data.fault && !config.health;
    if (this.trial) log('checking-repair-with-one-pickup');
    for (const p of this.state.data.manualReports ?? []) log('uncertain-report-reconcile-manually', p);
    for (const p of this.attempts()) {
      if (p.phase === 'unresolved') log('uncertain-pickup-reconcile-manually', p);
      if (p.phase === 'launched') log('uncertain-launch-reconcile-manually', p);
    }
  }

  private attempts() { return Object.values(this.state.data.attempts); }

  private observe(access: Observation['access']) {
    const observation = this.state.data.observation;
    if (observation && observation.access !== access) {
      observation.access = access;
      this.state.save();
    }
  }

  private async pull(board: Board, ...args: Parameters<Board['wake']>) {
    const page = await board.wake(...args);
    this.observe('polling');
    return page;
  }

  private update(p: Attempt) {
    this.state.data.attempts[p.task_id] = p;
    this.state.save();
  }

  private release(p: Pointer, event: string) {
    delete this.state.data.attempts[p.task_id];
    this.state.save();
    log(event, p);
  }

  private notify() {
    this.changed = true;
    this.interrupt?.();
  }

  stop(immediate = false): void {
    this.stopping = true;
    if (immediate) this.harness.terminate();
    this.notify();
  }

  private deferLaunch(p: Won) {
    this.active.delete(p.task_id);
    if (this.state.data.observation) this.state.data.observation.active = [...this.active];
    this.update({ ...p, phase: 'won' });
  }

  private async execute(board: Board, p: Won, resume?: string) {
    const { sessions } = this.state.data;
    const confirm = (id: string) => {
      sessions[p.task_id] = { target: p.target, id };
      this.state.save();
      log('session', p, { session: digest(id) });
    };
    let outcome = await this.harness.invoke(p, resume, confirm);
    if (resume && outcome === 'missing' && !this.stopping) {
      delete sessions[p.task_id];
      this.state.save();
      // A missing resume can return after a replacement or renewal.
      // Reconcile the win with fresh authority before a new process starts.
      try { board.checkToken(); }
      catch (e) {
        if (!(e instanceof BoardError)) throw e;
        this.deferLaunch(p);
        this.notify();
        return;
      }
      outcome = await this.harness.invoke(p, undefined, confirm);
    }
    this.active.delete(p.task_id);
    const observation = this.state.data.observation;
    if (observation) observation.active = [...this.active];
    if (this.trial) {
      this.trial = false;
      if (outcome === 'clean') delete this.state.data.fault;
    }
    if (outcome === 'clean') this.release(p, 'clean');
    else if (outcome === 'uncertain') {
      if (observation) this.state.save();
      log('uncertain-launch-reconcile-manually', p);
    } else {
      if (outcome === 'shared') this.state.data.fault = this.context;
      if (p.kind === 'mention') this.release(p, outcome);
      else {
        log(outcome, p);
        this.update({ ...p, phase: 'failed' });
      }
    }
    this.notify();
  }

  private launch(board: Board, p: Won) {
    if (!this.canPickUp()) return;
    const previous = this.state.data.sessions[p.task_id];
    const resume = previous?.target === this.context && uuid(previous.id) ? previous.id : undefined;
    if (!resume) delete this.state.data.sessions[p.task_id];
    this.active.add(p.task_id);
    this.state.data.observation?.active.push(p.task_id);
    this.update({ ...p, phase: 'launched' });
    // A credential can change while fsyncing the launch marker.
    try { board.checkToken(); }
    catch (e) {
      this.deferLaunch(p);
      throw e;
    }
    // Persistence failure after launch is fatal. The entry point stops
    // with the durable launch marker in place.
    void this.execute(board, p, resume);
  }

  private reserved(p: Pointer) {
    const { attempts } = this.state.data;
    return attempts[p.task_id] || (p.kind === 'mention' && attempts['mention:' + p.mention_id]);
  }

  private unresolved(p: Claim): undefined {
    // No launch was attempted. A withdrawn mention and a denied read can
    // look identical. Fence this occurrence without blocking a later one.
    if (p.kind === 'mention') {
      const { attempts } = this.state.data;
      delete attempts[p.task_id];
      attempts['mention:' + p.mention_id] = { ...p, phase: 'unresolved' };
      this.state.save();
    } else this.update({ ...p, phase: 'unresolved' });
    log('uncertain-pickup-reconcile-manually', p);
  }

  private async win(board: Board, p: Claim): Promise<Won | undefined> {
    if (!inWindow(p.at)) return this.unresolved(p);
    try {
      const receipt = await board.ack(p, p.key);
      const won = { ...p, receipt, phase: 'won' as const };
      this.update(won);
      log('acknowledged', p);
      return won;
    } catch (e) {
      if (e instanceof BoardError && e.reason === 'uncertain') return this.unresolved(p);
      if (!(e instanceof BoardError) || e.reason !== 'refused') throw e;
      this.release(p, 'pickup-refused');
    }
  }

  private async eligible(board: Board, p: Claim) {
    // The scoped pull proves current start/list access even on an empty or
    // paused list. An acknowledged pickup is no longer in that list.
    await this.pull(board, undefined, [p.kind], p.task_id);
    if (p.kind === 'mention') {
      // A pull silently filters missing mention grants. Check discovery
      // for acknowledgment access as well as the live recipient-only read.
      if ((await board.missingVerbs(['mention'])).length) board.denied();
      return await board.open(p, false) && await board.mention(p) === 'acknowledged';
    }
    const open = await board.open(p, true);
    const current = await board.assignment(p);
    return open && current?.state === 'acknowledged' && current.brief === p.brief;
  }

  private async recover(board: Board, p: Attempt) {
    if (p.phase === 'launched' || p.phase === 'unresolved') return;
    if (p.phase === 'failed' || p.phase === 'report') return this.report(board, p);
    if (!this.canPickUp()) return;
    if (p.target !== this.context || digest(p.resources) !== digest(resources(this.config, p.task_id))
      || (p.phase === 'claim' && !inWindow(p.at)) || !uuid(p.key) || (this.kinds && !this.kinds.includes(p.kind))
      || (p.kind === 'mention' && (!uuid(p.event_id) || !positive(p.mention_id)))) {
      return this.unresolved(p);
    }
    if (this.busy(p.resources)) return;
    // A replay can itself win. Check the pending offer before replaying.
    let won: Won | undefined;
    if (p.phase === 'claim') {
      const before = await board.offer(p);
      if (!before || (p.kind !== 'mention' && (before.target.kind === 'mention' || before.target.brief !== p.brief))) {
        return this.release(p, 'pickup-no-longer-eligible');
      }
      // A cached win bypasses fresh admission. Check before keyed replay
      // in this process. Restart recovery checks after proving the win.
      if (before.state === 'acknowledged' && !this.atStartup.has(p) && !await this.eligible(board, p)) {
        return this.release(p, 'recovery-no-longer-eligible');
      }
      if (!this.canPickUp()) return;
      won = await this.win(board, p);
      if (won && !this.atStartup.has(p)) return this.launch(board, won);
    } else won = p;
    if (!won) return;
    if (!pickupReceipt(won, won.receipt)) return this.unresolved(won);
    if (!await this.eligible(board, won)) return this.release(won, 'recovery-no-longer-eligible');
    this.launch(board, won);
  }

  private reconcileReport(record: Report, event: string) {
    // Retain the key for manual reconciliation across newer generations.
    // This is never an input to replay and occupies no execution slot.
    const { task_id, generation, kind, reportKey, reportAt } = record;
    (this.state.data.manualReports ??= []).push({ task_id, generation, kind, reportKey, reportAt });
    this.release(record, event);
  }

  private async report(board: Board, p: AssignmentWin) {
    const saved = this.state.data.attempts[p.task_id];
    const record: Report = saved.phase === 'report' ? saved : {
      ...p, phase: 'report', reportKey: randomUUID(), reportAt: Date.now(),
    };
    if (saved.phase !== 'report') this.update(record);
    if (!inWindow(record.reportAt)) return this.reconcileReport(record, 'report-expired-reconcile-manually');
    try {
      await this.pull(board, undefined, [p.kind], p.task_id);
      const a = await board.assignment(p);
      // A lost return can itself have changed the generation. Only replay
      // the identical saved request, never a fresh write against newer work.
      if (a?.state !== 'acknowledged' || a.brief !== p.brief || !await board.open(p, false)) {
        return this.release(p, 'report-stale-or-already-applied');
      }
      if (!inWindow(record.reportAt)) return this.reconcileReport(record, 'report-expired-reconcile-manually');
      await board.report(p, p.brief, record.reportKey);
      this.release(p, 'reported');
    } catch (e) {
      if (!(e instanceof BoardError) || e.retryable) throw e;
      this.reconcileReport(record, 'report-unavailable-reconcile-manually');
      if (e.reason === 'access') throw e;
    }
  }

  private canPickUp() {
    if (this.stopping || (this.state.data.fault && !this.trial)) return false;
    if (this.trial && this.active.size) return false;
    return this.attempts().filter(p => p.phase === 'launched').length < this.config.concurrency;
  }

  private busy(resources: string[]) {
    return this.attempts().some(a => a.phase === 'launched' && a.resources.some(r => resources.includes(r)));
  }

  // Continue a long sweep in memory. Only advance past fully inspected
  // pages. A partial page is safe to re-read, and a restart begins at the
  // head without persisting pointers or borrowing a recovery pull's cursor.
  private async *pages<T>(read: (after?: string) => Promise<{ items: T[]; next?: string }>, available: () => boolean) {
    const seenCursors = new Set<string>();
    for (let n = 0; n < pageLimit && available(); n++) {
      const previous = this.cursor;
      let page;
      try { page = await read(previous?.after); }
      catch (e) {
        if (e instanceof BoardError && !e.retryable) this.cursor = undefined;
        throw e;
      }
      const { next } = page;
      if (next && (next === previous?.after || next === previous?.anchor || seenCursors.has(next))) {
        this.cursor = undefined;
        throw new BoardError('uncertain');
      }
      this.observe('polling');
      yield page.items;
      if (!next) {
        this.cursor = undefined;
        return;
      }
      seenCursors.add(next);
      // Brent's doubling checkpoint catches even cycles longer than a
      // scan without retaining an ever-growing set across polls.
      if (!previous || previous.remaining === 1) {
        const span = previous ? previous.span * 2 : 1;
        this.cursor = { after: next, anchor: next, span, remaining: span };
      } else this.cursor = { ...previous, after: next, remaining: previous.remaining - 1 };
    }
  }

  private async scan(board: Board) {
    const read = (after?: string) => board.wake(after, this.kinds);
    for await (const items of this.pages(read, () => this.canPickUp())) {
      for (const p of items) {
        if (!this.canPickUp()) return;
        if (this.kinds && !this.kinds.includes(p.kind)) continue;
        const local = resources(this.config, p.task_id);
        const existing = this.state.data.attempts[p.task_id];
        if (existing?.phase === 'unresolved' && existing.kind !== 'mention' && p.kind !== 'mention'
            && p.generation > existing.generation) this.release(existing, 'superseded');
        if (this.reserved(p) || this.busy(local)) continue;
        const offer = await board.offer(p);
        if (offer?.state !== 'pending') continue;
        if (!this.canPickUp()) return;
        const claim = {
          ...offer.target, phase: 'claim' as const, at: Date.now(), key: randomUUID(),
          target: this.context, resources: local,
        };
        this.update(claim);
        const won = await this.win(board, claim);
        if (won) this.launch(board, won);
      }
    }
  }

  private async deliver(event: WakeEvent) {
    const { event_id, task_id } = event;
    this.notifying.add(event_id);
    this.active.add(task_id);
    const accepted = await this.harness.notify(event);
    this.notifying.delete(event_id);
    this.active.delete(task_id);

    const records = this.state.data.notifications ??= {};
    const prior = records[event_id];
    // Server-local created_at has no timezone. Seven days from first
    // observation covers the full pointer lifetime without parsing its age.
    const expiresAt = prior?.expiresAt ?? Date.now() + 7 * day;
    if (accepted) {
      records[event_id] = { accepted, expiresAt };
      this.state.save();
      log('notified', event);
    } else {
      const failures = prior && !prior.accepted ? prior.failures + 1 : 1;
      const retryMs = Math.min(300000, 10000 * 2 ** Math.min(5, failures - 1));
      records[event_id] = { accepted, expiresAt, failures, retryAt: Date.now() + retryMs };
      this.state.save();
      log('notification-failed', event, { retryMs });
    }
    this.notify();
  }

  private async scanNotifications(board: Pick<Board, 'notifications' | 'checkToken'>) {
    const { concurrency } = this.config;
    if (this.stopping || this.active.size >= concurrency) return;
    const records = this.state.data.notifications ??= {};
    let pruned = false;
    for (const [id, record] of Object.entries(records)) {
      if (record.expiresAt <= Date.now() && !this.notifying.has(id)) {
        delete records[id];
        pruned = true;
      }
    }
    if (pruned) this.state.save();

    // A first delivery occupies a slot before its process starts. A
    // completion during a page read converts that reservation into a
    // persisted record. Retries already own their slots.
    let occupied = Object.keys(records).length;
    for (const id of this.notifying) if (!records[id]) occupied++;
    let full = false;
    const offer = (event: WakeEvent) => {
      if (this.notifying.has(event.event_id) || this.active.has(event.task_id)) return;
      const record = records[event.event_id];
      if (record && (record.accepted || record.retryAt > Date.now())) return;
      if (!record && occupied >= notificationLimit) {
        if (!full) log('notification-journal-full');
        full = true;
        return;
      }
      const local = resources(this.config, event.task_id);
      if (this.busy(local) || [...this.active].some(id => resources(this.config, id).some(r => local.includes(r)))) return;
      board.checkToken();
      if (!record) occupied++;
      void this.deliver(event);
    };

    // Give new events first use of the slots, including on later pages.
    // Retain at most this scan's 32 x 50 pointers. A due retry may be
    // blocked by a resource or a concurrent delivery until offer time.
    const retries: { event: WakeEvent; retryAt: number }[] = [];
    const read = (after?: string) => board.notifications(after, this.kinds);
    for await (const items of this.pages(read, () => !this.stopping && this.active.size < concurrency)) {
      for (const event of items) {
        if (this.stopping || this.active.size >= concurrency) return;
        if (this.kinds && !this.kinds.includes(event.kind)) continue;
        if (this.reserved(event)) continue;
        const record = records[event.event_id];
        if (!record) offer(event);
        else if (!record.accepted && record.retryAt <= Date.now()) retries.push({ event, retryAt: record.retryAt });
      }
    }
    // A repeatedly failing receiver moves behind previously due events,
    // even when the next sweep arrives after its backoff has elapsed.
    retries.sort((a, b) => a.retryAt - b.retryAt);
    for (const { event } of retries) {
      if (this.stopping || this.active.size >= concurrency) return;
      offer(event);
    }
  }

  private scoped?: Board;

  private async cycle(oauth?: OAuthFile) {
    const board = oauth ? await oauth.board() : await Board.scoped(this.config, this.scoped);
    if (!oauth) this.scoped = board;
    // The command only rings the receiver. Even old supervised failures
    // and keyed claims must stay untouched under this configuration.
    if (this.config.harness === 'command') return this.scanNotifications(board);
    for (const p of this.attempts()) {
      try { await this.recover(board, p); }
      catch (e) {
        // A missing task and denied access share one public refusal. Fence
        // that attempt, then recheck authorization before further pickups.
        if (e instanceof BoardError && !e.retryable) {
          const current = this.state.data.attempts[p.task_id];
          if (current?.phase === 'claim' || current?.phase === 'won') this.unresolved(current);
        }
        throw e;
      }
    }
    if (this.stopping) return;
    if (this.state.data.fault && !this.trial) {
      if (!this.config.health) {
        log('repair-harness-then-restart-for-one-pickup');
        throw new HealthFailure();
      }
      if (this.state.data.fault === this.context && !await this.harness.healthy()) {
        log('check-harness-sign-in-and-health-command');
        throw new HealthFailure();
      }
      delete this.state.data.fault;
      this.state.save();
      this.notify();
      return;
    }
    if (this.canPickUp()) await this.scan(board);
  }

  async listen(): Promise<void> {
    let failures = 0, retryAt = 0;
    let oauth;
    try {
      if (this.config.oauthFile) oauth = new OAuthFile(this.config);
      log('listening');
      for (;;) {
        this.changed = false;
        if (Date.now() >= retryAt) {
          try {
            await this.cycle(oauth);
            failures = retryAt = 0;
          } catch (e) {
            if (e instanceof BoardError && e.reason === 'rotated') {
              this.observe('unknown');
            } else if (e instanceof BoardError) this.observe(e.reason === 'access' ? 'denied' : 'unavailable');
            else if (!(e instanceof HealthFailure)) throw e;
            if (e instanceof IdentityMismatch) log(e.detail);
            const retryMs = Math.max(e.retryMs, Math.min(300000, 1000 * 2 ** Math.min(failures++, 9)));
            retryAt = Date.now() + retryMs;
            log(e.reason === 'access' ? 'check-token-binding-and-grants' : e.reason, undefined, { retryMs });
          }
        }
        if (this.stopping && !this.active.size && (!this.changed || retryAt)) break;
        if (this.changed) continue;
        const delay = retryAt ? Math.min(2147483647, Math.max(0, retryAt - Date.now())) : 10000;
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, delay);
          this.interrupt = () => { clearTimeout(timer); resolve(); };
        });
        this.interrupt = undefined;
      }
    } finally {
      oauth?.close();
      this.state.close();
      log('stopped');
    }
  }
}
