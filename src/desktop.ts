import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, parse, sep } from 'node:path';
import { withReconciledState, kindSelections, type Config } from './local.js';

export class ServiceError extends Error {}
export type Action = 'install' | 'stop' | 'uninstall';
export interface Unit {
  contents?: string;
  active: string;
  invocation?: string;
  enabled: boolean;
  loaded: boolean;
}

export interface DesktopJob {
  name: string;
  definition(kinds?: string[]): string;
  lock(create: boolean): () => void;
  inspect(): Unit;
  create(definition: string): void;
  start(unit: Unit): void;
  disable(unit: Unit): void;
  remove(): void;
}

export function conflict(): never {
  throw new ServiceError('Check service ownership, original executable, config and settings. Leave unrelated files intact.');
}

// realpath can retain the caller's case on an insensitive volume. Render
// one stable spelling in the plist or encoded task, keeping the command
// comparison exact. Reject ambiguous names on case-sensitive volumes.
export function desktopFile(input: string): string {
  const actual = realpathSync.native(input);
  if (actual.toLowerCase() !== input.toLowerCase()) conflict();
  const root = parse(actual).root;
  let path = root.toUpperCase();
  for (const part of actual.slice(root.length).split(sep)) {
    const names = readdirSync(path).filter(name => name.toLowerCase() === part.toLowerCase());
    if (names.length !== 1) conflict();
    path = join(path, names[0]);
    if (lstatSync(path).isSymbolicLink()) conflict();
  }
  const supplied = lstatSync(input, { bigint: true });
  const resolved = lstatSync(path, { bigint: true });
  if (!supplied.isFile() || supplied.nlink !== 1n || supplied.dev !== resolved.dev || supplied.ino !== resolved.ino) conflict();
  return path;
}

export function register(c: Config, create: () => void): void {
  if (!withReconciledState(c, create, true)) {
    throw new ServiceError('Reconcile outstanding work using the original listener before installing a service.');
  }
}

export function retire(c: Config, keepState: boolean, remove: () => void): void {
  if (!withReconciledState(c, remove, keepState)) {
    throw new ServiceError('Stopped and disabled. Preserve state, reconcile every attempt, then retry uninstall. See OPERATIONS.md.');
  }
}

export class DesktopService {
  constructor(private readonly c: Config, private readonly job: DesktopJob) {}

  get name(): string { return this.job.name; }

  inspect(): Unit {
    const unit = this.job.inspect();
    if (unit.contents !== undefined && !kindSelections.some(k => unit.contents === this.job.definition(k))) conflict();
    if (unit.contents === undefined && (unit.loaded || unit.enabled || unit.active !== 'inactive')) conflict();
    return unit;
  }

  change(action: Action, kinds?: string[], keepState = false): void {
    const release = this.job.lock(action === 'install');
    try {
      let before = this.inspect();
      if (action === 'install') {
        const expected = this.job.definition(kinds);
        if (before.contents === undefined) {
          register(this.c, () => this.job.create(expected));
          before = this.inspect();
          if (before.contents !== expected) conflict();
        }
        if (kinds && before.contents !== expected) throw new ServiceError('Installed --kinds differs. Uninstall first.');
        if (!before.enabled && before.active !== 'inactive') throw new ServiceError('Wait for the service to drain.');
        this.job.start(before);
        const after = this.inspect();
        if (after.contents !== before.contents || !after.enabled || !after.loaded) conflict();
        return;
      }

      if (!before.contents) throw new ServiceError('No matching installed service. Check the original configuration.');
      this.job.disable(before);
      for (;;) {
        const stopped = this.inspect();
        if (stopped.contents !== before.contents || stopped.enabled) conflict();
        if (stopped.active === 'inactive') break;
        // Do not ask the manager to force-stop a job with children.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      }
      if (action === 'stop') return;
      retire(this.c, keepState, () => {
        const final = this.inspect();
        if (final.contents !== before.contents || final.enabled || final.active !== 'inactive') conflict();
        this.job.remove();
      });
    } finally { release(); }
  }
}
