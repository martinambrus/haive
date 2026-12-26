// Runs only inside the disposable app container. One JSON line per verified
// blob, then exactly size bytes. No shell expansion, symlinks or overwrites.
const fs = require('node:fs');
const path = require('node:path');
async function receive() {
  const root = process.argv[2];
  fs.mkdirSync(root, { mode: 0o700 });
  let header = Buffer.alloc(0),
    remaining = 0,
    fd;
  for await (let chunk of process.stdin) {
    while (chunk.length) {
      if (remaining) {
        const n = Math.min(remaining, chunk.length);
        fs.writeFileSync(fd, chunk.subarray(0, n));
        chunk = chunk.subarray(n);
        remaining -= n;
        if (!remaining) fs.closeSync(fd);
        continue;
      }
      const end = chunk.indexOf(10);
      header = Buffer.concat([header, end < 0 ? chunk : chunk.subarray(0, end)]);
      if (end < 0) break;
      chunk = chunk.subarray(end + 1);
      const entry = JSON.parse(header.toString());
      header = Buffer.alloc(0);
      const file = path.resolve(root, entry.path);
      if (!file.startsWith(root + '/')) throw new Error('Invalid replay path');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const mode = entry.mode === '100755' ? 0o755 : 0o644;
      fd = fs.openSync(file, 'wx', mode);
      fs.fchmodSync(fd, mode);
      remaining = entry.size;
      if (!remaining) fs.closeSync(fd);
    }
  }
  if (header.length || remaining) throw new Error('Incomplete replay tree');
}
receive().catch((error) => {
  // Never echo a file name or the rejected entry.
  process.stderr.write('Replay receiver failed (' + (error.code || error.name) + ')\n');
  process.exitCode = 1;
});
