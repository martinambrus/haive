import { createHash } from 'node:crypto';

export const pins = {
  installer: '5196d820127a241211c96cf38f0b2e30cff8506a82e9da9508cd5f826632a0ca',
  launcher: 'ffb95b823e2a71f49ce98f9ddcb7cd7c731b77615aae9f5f253819c69453079f',
  payload: 'cd34211ca3e22a1847108c0ea2631a54f5e682b5c4ccda2312443685cde409af',
};

export function requireCurl(available) {
  if (!available) throw new Error('curl is required');
}

export function requireDownload(status) {
  if (status !== 200) throw new Error(`download HTTP ${status}`);
}

export function verifyHash(bytes, expected) {
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected) throw new Error(`checksum mismatch: ${actual}`);
  return actual;
}

export function verifyHelp(text, required, expectedHash) {
  if (expectedHash) verifyHash(text, expectedHash);
  for (const token of required) {
    if (!text.includes(token)) throw new Error(`help missing ${token}`);
  }
}

export const helpPins = {
  help: '9ce057426d680d1053c92ca94f31e3650cb3e9de7fb8a16f8ecd24954d51b647',
  exec: '642f5c43ac8b33bc64d9eecd976f815c0f34045b9399454cecdfe0f3ba533352',
  login: 'b4c8f70ab37939121c125e737a4772746a1b8980fc900c041c87403db8a37f6c',
  usage: '6233ccf89ed250d95f619c627463d0b3a8cd31df155f85d5d889985cb29f0133',
  mcp: 'c7f260a525fee1799a67997b3393cab6862496ad3853592013a4bc941de23947',
  'mcp-add': 'e9e44a0542fca44a38e6ad631c7cf5f3d27b42a7a82def8a2bc3eb839b224aae',
  'mcp-list': 'a6931e5daac5d9111f0d6cd04150d159cd31d0c99b91dc6d873e316269bb6484',
  version: '88ac0a22a69bcd4ff2bb2ab3dd2d5c954b369eafb877e8f0f50b607a6aad32ac',
  'version-json': 'f4c72a0943b20ca0e6508049af860047d4df51c3b3ad5452d19ca83fc3882b4e',
  schema: '400256c96e91374b7a94bb529e7da69748a05060ff39109c5ec4db162722b9e6',
  'skills-list': '54df47349a8149a6be8ab51988ee387ec4d7468caa43c1356cc1c2bcc608875d',
  'skills-disable': '9bb5b72a5c93ba16b3651085cc22f3307eed8b516d8f328c98a244fee827caec',
  'set-help': 'fdbddc306b28a81b2415f35d1d171169b958b7134f3a8efc34c385aa7009bfe5',
};

export function downloadReferences(text) {
  return [...new Set(text.match(/https:\/\/[^\s"'<>`]+/g) ?? [])].filter((value) => {
    if (/[${}()\\*]/.test(value) || /%(?![0-9a-f]{2})/i.test(value)) return false;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname);
    } catch {
      return false;
    }
  });
}
