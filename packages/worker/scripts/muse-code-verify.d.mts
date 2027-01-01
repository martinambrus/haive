export const pins: { installer: string; launcher: string; payload: string };
export function requireCurl(available: boolean): void;
export function requireDownload(status: number): void;
export function verifyHash(bytes: Uint8Array | string, expected: string): string;
export function verifyHelp(text: string, required: string[], expectedHash?: string): void;
export const helpPins: Record<string, string>;

export function downloadReferences(text: string): string[];
