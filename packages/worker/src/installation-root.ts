import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const INSTALLATION_ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
