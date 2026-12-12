import { structuredPatch } from 'diff';

export interface DiffLine {
  kind: 'add' | 'del' | 'ctx' | 'gap';
  text: string;
}

/** A line diff with a little context, as rows that are easy to print or render. */
export function lineDiff(before: string, after: string, context = 2): DiffLine[] {
  const patch = structuredPatch('before', 'after', before, after, '', '', { context });
  const lines: DiffLine[] = [];
  patch.hunks.forEach((hunk, index) => {
    if (index > 0) lines.push({ kind: 'gap', text: '' });
    for (const line of hunk.lines) {
      if (line.startsWith('\\')) continue; // "\ No newline at end of file"
      const kind = line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : 'ctx';
      lines.push({ kind, text: line.slice(1) });
    }
  });
  return lines;
}

export function diffStats(lines: DiffLine[]): { added: number; removed: number } {
  return {
    added: lines.filter((line) => line.kind === 'add').length,
    removed: lines.filter((line) => line.kind === 'del').length,
  };
}

export function formatDiff(lines: DiffLine[]): string {
  const marks = { add: '+ ', del: '- ', ctx: '  ', gap: '  ...' } as const;
  return lines.map((line) => `${marks[line.kind]}${line.text}`).join('\n');
}
