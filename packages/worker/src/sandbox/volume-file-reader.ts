// Embedded in Node helpers that mount CLI volumes. The descriptor can grow after stat.
export const BOUNDED_VOLUME_READ = String.raw`
function readBounded(fd, maxBytes) {
  const bytes = Buffer.alloc(maxBytes + 1);
  let length = 0;
  while (length < bytes.length) {
    const n = fs.readSync(fd, bytes, length, bytes.length - length);
    if (!n) break;
    length += n;
  }
  return length === bytes.length ? null : bytes.toString("utf8", 0, length);
}
`;

export const VOLUME_TEXT_READER = String.raw`
${BOUNDED_VOLUME_READ}
function readVolumeText(file, maxBytes, refuse) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return refuse("non_regular");
    if (stat.size > maxBytes) return refuse("size_limit");
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    if (!fs.fstatSync(fd).isFile()) return refuse("non_regular");
    const text = readBounded(fd, maxBytes);
    return text === null ? refuse("size_limit") : text;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (error.code === "ELOOP") return refuse("non_regular");
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
`;

export const MCP_MARKER_READ_LIMIT = 256 * 1024;
export const MCP_MARKER_READER = String.raw`
function readManagedMarker(file, maxBytes = ${MCP_MARKER_READ_LIMIT}) {
  return readVolumeText(file, maxBytes, reason => {
    process.stderr.write("haive-mcp: marker_" + reason + "\n");
    return "";
  }) ?? "";
}
`;
