import { CONFIG_KEYS, type ConfigService } from '../config/config.service.js';

/** An absent key reads on, as the seed has it, for every reader. A config outage throws and no caller catches it. */
export const resolveCustomToolsEnabled = (
  config: Pick<ConfigService, 'getBoolean'>,
): Promise<boolean> => config.getBoolean(CONFIG_KEYS.CUSTOM_MCP_TOOLS_ENABLED, true);

export const CUSTOM_TOOLS_NO_SIGNING_KEY_REASON = 'custom-tools-no-signing-key';
export const CUSTOM_TOOLS_NO_SIGNING_KEY_MESSAGE =
  'CONFIG_ENCRYPTION_KEY is not set, so custom tools cannot receive a token. Set it for the API and the worker, then try again.';
