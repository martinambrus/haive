import { z } from 'zod';
import { CONFIG_KEYS } from '../config/config.service.js';

const userIdSchema = z.uuid().transform((id) => id.toLowerCase());
export const museCodeAcceptanceUserIdsSchema = z
  .array(userIdSchema)
  .transform((ids) => [...new Set(ids)].sort());

export type MuseCodeConfigRead = (key: string) => Promise<string | null>;

/** Read fresh at admission; invalid values deny access and read failures remain retryable. */
export async function canUseMuseCode(ownerId: string, read: MuseCodeConfigRead): Promise<boolean> {
  const [enabled, rawIds] = await Promise.all([
    read(CONFIG_KEYS.MUSE_CODE_ENABLED),
    read(CONFIG_KEYS.MUSE_CODE_ACCEPTANCE_USER_IDS),
  ]);
  try {
    const owner = userIdSchema.parse(ownerId);
    if (enabled !== 'true' && enabled !== 'false') return false;
    if (rawIds === null) return false;
    const ids = museCodeAcceptanceUserIdsSchema.parse(JSON.parse(rawIds));
    return enabled === 'true' || ids.includes(owner);
  } catch {
    return false;
  }
}
