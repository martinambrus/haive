import { describe, expect, it } from 'vitest';
import { GIT_CONFIG_SAFETY_ARGS, hardenGitArgs } from '../src/git-args.js';

/** The argv from the subcommand on, without the config Haive prepends. */
const after = (args: string[], name: string): string[] => {
  const argv = hardenGitArgs(args);
  return argv.slice(argv.indexOf(name, GIT_CONFIG_SAFETY_ARGS.length));
};

describe('host git hardening for nested repositories', () => {
  it('keeps submodule comparisons to the commit id in config', () => {
    for (const setting of [
      'diff.ignoreSubmodules=dirty',
      'diff.submodule=short',
      'status.submoduleSummary=false',
    ]) {
      expect(GIT_CONFIG_SAFETY_ARGS).toContain(setting);
    }
  });

  it('adds the flag to commands that compare a work tree', () => {
    for (const name of ['status', 'diff', 'diff-files', 'diff-index']) {
      expect(after([name], name)).toContain('--ignore-submodules=dirty');
    }
  });

  it('drops a weaker setting from before the separator only', () => {
    expect(
      after(['status', '--ignore-submodules=none', '--', '--ignore-submodules=none'], 'status'),
    ).toEqual(['status', '--ignore-submodules=dirty', '--', '--ignore-submodules=none']);
    expect(after(['status', '--ignore-submodules=untracked'], 'status')).toEqual([
      'status',
      '--ignore-submodules=dirty',
    ]);
  });

  it('leaves a stronger setting and index-only comparisons alone', () => {
    for (const args of [
      ['status', '--ignore-submodules'],
      ['status', '--ignore-submodules=all'],
    ]) {
      expect(after(args, 'status')).toEqual(args);
    }
    for (const args of [
      ['diff', '--cached', '--ignore-submodules=none'],
      ['diff', '--staged'],
      ['diff-index', '--cached', 'HEAD'],
    ]) {
      expect(after(args, args[0]!)).not.toContain('--ignore-submodules=dirty');
    }
  });

  it('keeps checkout and switch from listing local changes', () => {
    expect(after(['checkout', 'main'], 'checkout')).toEqual(['checkout', '-q', 'main']);
    expect(after(['switch', 'main'], 'switch')).toEqual(['switch', '-q', 'main']);
  });
});
