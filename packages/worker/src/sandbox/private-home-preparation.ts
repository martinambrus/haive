import { shellQuote } from './shell-quote.js';

/** Copy settings into a private home; retry once into an emptied destination.
 * Shared Codex credentials are deliberately excluded from the settings snapshot. */
export function privateHomeCopyPrelude(
  from: string,
  home: string,
  sharedCredentials = false,
): string {
  const source = shellQuote(`${from}/.`);
  const target = shellQuote(`${home}/`);
  const copy = sharedCredentials
    ? `find ${source} -mindepth 1 -maxdepth 1 ! -name .haive-cred -exec cp -a -t ${target} -- {} +`
    : `cp -a ${source} ${target}`;
  return (
    `${copy} 2>/dev/null || ` +
    `{ find ${shellQuote(`${home}/.`)} ! -name . -prune -exec rm -rf {} + && ${copy}; } || ` +
    `{ echo ${shellQuote(`haive: could not copy private home ${home}`)} >&2; exit 97; }; `
  );
}

/** Link only credential files to the caller's mounted credential directory.
 * MCP configuration and admission remain the caller's responsibility. */
export function codexCredentialLinksPrelude(home: string): string {
  return (
    `rm -rf -- ${shellQuote(`${home}/.haive-cred`)} ${shellQuote(`${home}/auth.json`)} ${shellQuote(`${home}/auth.lock`)} && ` +
    `ln -s /haive/codex-cred/auth.json ${shellQuote(`${home}/auth.json`)} && ` +
    `ln -s /haive/codex-cred/auth.lock ${shellQuote(`${home}/auth.lock`)} || exit 97; `
  );
}
