import { EventEmitter } from 'node:events';

// Model the interactive flock command. The underlying Docker fixture sees
// a restore only after the worker actually authorizes it on stdin.
export function withRestoreInput(
  exec: (...args: unknown[]) => unknown,
  locked?: () => 'busy' | 'unconfirmed' | void,
  receipt?: () => string,
) {
  return (bin: string, args: string[], opts: unknown) => {
    const command = args.at(-1) ?? '';
    if (!args.includes('-i') || !command.includes('ddev snapshot restore'))
      return exec(bin, args, opts);
    if (
      !command.includes('flock --exclusive') ||
      !command.includes('/tmp/haive-ddev-lifecycle.lock') ||
      !command.includes('read -r') ||
      command.indexOf('read -r') > command.indexOf('ddev snapshot restore')
    )
      throw new Error('restore must wait inside flock');
    const result = Promise.withResolvers<unknown>();
    const stdout = new EventEmitter();
    const stdin = Object.assign(new EventEmitter(), {
      end: (answer?: string) => {
        if (
          answer &&
          /^restore [\w-]+\n$/.test(answer) &&
          (!receipt || answer === 'restore ' + receipt() + '\n')
        )
          result.resolve(exec(bin, args, opts));
        else result.reject(Object.assign(new Error('not authorized'), { code: 1 }));
      },
    });
    queueMicrotask(() => {
      const state = locked?.();
      if (state === 'unconfirmed') {
        result.reject(Object.assign(new Error('exec failed'), { code: 125 }));
        return;
      }
      if (state === 'busy') {
        result.reject(Object.assign(new Error('lock busy'), { code: 75 }));
        return;
      }
      stdout.emit('data', Buffer.from('R'));
    });
    return Object.assign(result.promise, { child: { stdin, stdout } });
  };
}
