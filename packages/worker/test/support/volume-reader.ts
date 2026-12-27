/** Model descriptor reads in the in-memory settings helper fixtures. */
export function volumeReaderFiles(files: Map<string, string>) {
  function stat(file: string) {
    if (!files.has(file)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return { isFile: () => true, size: Buffer.byteLength(files.get(file)!) };
  }
  return {
    constants: { O_RDONLY: 0, O_NOFOLLOW: 1, O_NONBLOCK: 2 },
    lstatSync: stat,
    openSync: (file: string) => file,
    fstatSync: stat,
    readSync: (file: string, bytes: Buffer, offset: number, length: number) =>
      Buffer.from(files.get(file)!).copy(bytes, offset, offset, offset + length),
    closeSync: () => undefined,
  };
}
