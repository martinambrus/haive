/**
 * A stored write-only secret is sent only where it was entered to be sent. An edit that would send it
 * anywhere else needs it entered again, or cleared (T937; a module source token has the same rule).
 */
export function sendsSecretElsewhere(before: readonly string[], after: readonly string[]): boolean {
  return after.some((destination) => !before.includes(destination));
}

/** Where a URL sends: its scheme, host and port. Text that names none (no scheme, `data:`) matches
 *  only itself. */
export function urlDestination(url: string): string {
  const text = url.trim();
  try {
    const { origin } = new URL(text);
    return origin === 'null' ? text : origin;
  } catch {
    return text;
  }
}

/** Where mail settings send the SMTP password. `secure` picks the scheme. */
export function mailDestinations(mail: {
  secure: boolean;
  smtpHost: string;
  smtpPort: number;
}): string[] {
  const host = mail.smtpHost.trim().toLowerCase();
  return host ? [`${mail.secure ? 'smtps' : 'smtp'}://${host}:${mail.smtpPort}`] : [];
}

/** Where the test browser types a repository's app login: its login page. */
export function appLoginDestinations(
  config: { loginUrl?: string | null } | null | undefined,
): string[] {
  const url = config?.loginUrl?.trim();
  return url ? [urlDestination(url)] : [];
}
