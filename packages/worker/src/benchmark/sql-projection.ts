/** Parse a SELECT list, never SQL statements or predicates. This is deliberately smaller than
 * PostgreSQL: comments, wildcard projections and unbalanced/unterminated tokens refuse. Exact
 * query authorization still belongs to the seed reader/frozen log, not to this parser. */
export function sqlProjection(query: string): string[] {
  const start = /^\s*select\s+/i.exec(query);
  if (!start) throw new Error('Unsupported SQL projection');
  const result: string[] = [];
  let at = start[0].length;
  let begin = at;
  const nesting: string[] = [];
  const append = (end: number) => {
    const item = query.slice(begin, end).trim();
    if (!item || item === '*' || item.endsWith('.*')) throw new Error('Unsupported SQL projection');
    result.push(item);
  };
  while (at < query.length) {
    const char = query[at]!;
    if (query.startsWith('--', at) || query.startsWith('/*', at))
      throw new Error('Unsupported SQL projection comment');
    if (char === "'" || char === '"') {
      const quote = char;
      at++;
      let closed = false;
      while (at < query.length) {
        if (query[at] === '\\') throw new Error('Unsupported SQL projection escape');
        if (query[at++] !== quote) continue;
        if (query[at] === quote) {
          at++;
          continue;
        }
        closed = true;
        break;
      }
      if (!closed) throw new Error('Unterminated SQL projection quote');
      continue;
    }
    if (char === '$') {
      const dollar = /^(?:\$\$|\$[A-Za-z_][A-Za-z_0-9]*\$)/.exec(query.slice(at))?.[0];
      if (dollar) {
        const close = query.indexOf(dollar, at + dollar.length);
        if (close < 0) throw new Error('Unterminated SQL projection dollar quote');
        at = close + dollar.length;
        continue;
      }
    }
    if (char === '(' || char === '[') nesting.push(char);
    if ((char === ')' || char === ']') && nesting.pop() !== (char === ')' ? '(' : '['))
      throw new Error('Unbalanced SQL projection');
    if (nesting.length === 0) {
      if (char === ',') {
        append(at);
        begin = at + 1;
      }
      if (/\s/.test(char) && /^\s+from\s/i.test(query.slice(at))) {
        append(at);
        return result;
      }
    }
    at++;
  }
  throw new Error('Missing FROM or unbalanced SQL projection');
}

/** A direct projected column, with optional table qualification and SQL alias. */
export function projectedColumn(expression: string): string | null {
  const match = /^(?:"(?:[^"]|"")+"\.)?"((?:[^"]|"")+)"(?:\s+as\s+"(?:[^"]|"")+")?$/i.exec(
    expression,
  );
  return match ? match[1]!.replaceAll('""', '"') : null;
}

export function hostWorkspaceColumns(query: string): number[] {
  const result: number[] = [];
  for (const [index, expression] of sqlProjection(query).entries()) {
    const column = projectedColumn(expression);
    if (
      column &&
      ['worktree_path', 'workspace_path', 'storage_path', 'local_path'].includes(column)
    )
      result.push(index);
    else if (/"(?:worktree_path|workspace_path|storage_path|local_path)"/i.test(expression))
      throw new Error('Unsupported workspace SQL projection');
  }
  return result;
}
