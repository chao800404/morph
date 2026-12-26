export type EditorCodeSearchOptions = Readonly<{
  matchCase: boolean;
  wholeWord: boolean;
  useRegex: boolean;
}>;

export type EditorCodeSearchFile = Readonly<{
  path: string;
  content: string;
}>;

export type EditorCodeSearchMatch = Readonly<{
  path: string;
  line: number;
  column: number;
  endColumn: number;
  preview: string;
  match: string;
}>;

export type EditorCodeReplacement = Readonly<{
  path: string;
  content: string;
  replacementCount: number;
}>;

const MAX_WORKSPACE_MATCHES = 1_000;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function createSearchExpression(
  query: string,
  options: EditorCodeSearchOptions,
): RegExp | null {
  if (!query) return null;
  const source = options.useRegex ? query : escapeRegExp(query);
  const bounded = options.wholeWord ? `\\b(?:${source})\\b` : source;
  try {
    return new RegExp(bounded, options.matchCase ? "g" : "gi");
  } catch {
    return null;
  }
}

export function findEditorCodeMatches(
  files: readonly EditorCodeSearchFile[],
  query: string,
  options: EditorCodeSearchOptions,
  limit = MAX_WORKSPACE_MATCHES,
): EditorCodeSearchMatch[] {
  const expression = createSearchExpression(query, options);
  if (!expression) return [];

  const results: EditorCodeSearchMatch[] = [];
  for (const file of files) {
    expression.lastIndex = 0;
    const content = file.content;
    // Advance forward per file so each character is scanned at most once
    // for line/column numbers instead of slicing from offset 0 per match.
    let cursor = 0;
    let line = 1;
    let lineStart = 0;
    let match: RegExpExecArray | null;
    while ((match = expression.exec(content))) {
      let nl = content.indexOf("\n", cursor);
      while (nl !== -1 && nl < match.index) {
        line += 1;
        lineStart = nl + 1;
        nl = content.indexOf("\n", lineStart);
      }
      cursor = match.index;
      const column = match.index - lineStart + 1;
      const lineEnd = nl < 0 ? content.length : nl;
      results.push({
        path: file.path,
        line,
        column,
        endColumn: column + match[0].length,
        preview: content.slice(lineStart, lineEnd).trim(),
        match: match[0],
      });
      if (results.length >= limit) return results;
      if (match[0].length === 0) expression.lastIndex += 1;
    }
  }
  return results;
}

export function replaceEditorCodeMatches(
  files: readonly EditorCodeSearchFile[],
  query: string,
  replacement: string,
  options: EditorCodeSearchOptions,
): EditorCodeReplacement[] {
  const expression = createSearchExpression(query, options);
  if (!expression) return [];

  const replacements: EditorCodeReplacement[] = [];
  for (const file of files) {
    expression.lastIndex = 0;
    const replacementCount = Array.from(
      file.content.matchAll(expression),
    ).length;
    expression.lastIndex = 0;
    const content = file.content.replace(expression, replacement);
    if (replacementCount > 0 && content !== file.content) {
      replacements.push({ path: file.path, content, replacementCount });
    }
  }
  return replacements;
}
