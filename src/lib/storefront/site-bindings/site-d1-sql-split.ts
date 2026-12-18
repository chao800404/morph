/**
 * Splits one D1 migration file into the statements `D1Database.batch()` takes,
 * the way Wrangler's own `d1 migrations apply` / `d1 execute` do
 * (`unstable_splitSqlQuery`, workers-utils `d1-splitter.ts`): the same
 * tokenizer and state machine, so a `CREATE TRIGGER ... BEGIN ...; END;` body
 * stays one statement and a `;` inside a string, a `[quoted]` name or a
 * comment splits nothing.
 *
 * Why a copy: the Live Preview container runs the Theme's pinned Astro
 * toolchain, which has no Wrangler to import it from, and D1's `exec()` splits
 * on line breaks, which breaks every multi-line `CREATE TABLE`. Its output is
 * held equal to Wrangler's by `site-d1-sql-split.test.ts` over the same inputs
 * (the parity test); a difference there is a bug in this copy.
 *
 * Self-contained on purpose: the Live Preview integration embeds it with
 * `toString()`, so it may name nothing outside its own body.
 */
export function splitD1Sql(input: string): string[] {
  // trimSqlQuery: D1 runs a file in a transaction of its own.
  let sql = input;
  if (sql.includes("BEGIN TRANSACTION")) {
    sql = sql.replace("BEGIN TRANSACTION;", "").replace("COMMIT;", "");
    if (sql.includes("BEGIN TRANSACTION")) {
      throw new Error(
        "SITE_D1_MIGRATION_TRANSACTIONS: The SQL file contains several transactions. D1 runs each migration in a transaction of its own.",
      );
    }
  }
  // mayContainMultipleStatements
  const trimmed = sql.trimEnd();
  const firstSemicolon = trimmed.indexOf(";");
  if (firstSemicolon === -1 || firstSemicolon === trimmed.length - 1) {
    return [sql];
  }

  type State =
    | "INVALID"
    | "START"
    | "NORMAL"
    | "EXPLAIN"
    | "CREATE"
    | "TRIGGER"
    | "SEMI"
    | "END";
  type Token =
    | "tkSEMI"
    | "tkWS"
    | "tkOTHER"
    | "tkEXPLAIN"
    | "tkCREATE"
    | "tkTEMP"
    | "tkTRIGGER"
    | "tkEND";
  const row = (
    tkSEMI: State,
    tkWS: State,
    tkOTHER: State,
    tkEXPLAIN: State,
    tkCREATE: State,
    tkTEMP: State,
    tkTRIGGER: State,
    tkEND: State,
  ): Record<Token, State> => ({
    tkSEMI,
    tkWS,
    tkOTHER,
    tkEXPLAIN,
    tkCREATE,
    tkTEMP,
    tkTRIGGER,
    tkEND,
  });
  const transitions: Record<State, Record<Token, State>> = {
    INVALID: row("START", "INVALID", "NORMAL", "EXPLAIN", "CREATE", "NORMAL", "NORMAL", "NORMAL"),
    START: row("START", "START", "NORMAL", "EXPLAIN", "CREATE", "NORMAL", "NORMAL", "NORMAL"),
    NORMAL: row("START", "NORMAL", "NORMAL", "NORMAL", "NORMAL", "NORMAL", "NORMAL", "NORMAL"),
    EXPLAIN: row("START", "EXPLAIN", "EXPLAIN", "NORMAL", "CREATE", "NORMAL", "NORMAL", "NORMAL"),
    CREATE: row("START", "CREATE", "NORMAL", "NORMAL", "NORMAL", "CREATE", "TRIGGER", "NORMAL"),
    TRIGGER: row("SEMI", "TRIGGER", "TRIGGER", "TRIGGER", "TRIGGER", "TRIGGER", "TRIGGER", "TRIGGER"),
    SEMI: row("SEMI", "SEMI", "TRIGGER", "TRIGGER", "TRIGGER", "TRIGGER", "TRIGGER", "END"),
    END: row("START", "END", "TRIGGER", "TRIGGER", "TRIGGER", "TRIGGER", "TRIGGER", "TRIGGER"),
  };
  const isIdentifierChar = (char: string) =>
    /[A-Za-z0-9_$\u0080-\uffff]/.test(char);
  const classify = (identifier: string): Token => {
    switch (identifier.toLowerCase()) {
      case "explain":
        return "tkEXPLAIN";
      case "create":
        return "tkCREATE";
      case "temp":
      case "temporary":
        return "tkTEMP";
      case "trigger":
        return "tkTRIGGER";
      case "end":
        return "tkEND";
      default:
        return "tkOTHER";
    }
  };
  const statementEnd = (
    start: number,
  ): { end: number | undefined; hasUsefulToken: boolean } => {
    let state: State = "INVALID";
    let hasUsefulToken = false;
    for (let index = start; index < sql.length; index++) {
      const char = sql[index]!;
      let token: Token;
      if (char === ";") token = "tkSEMI";
      else if (
        char === " " ||
        char === "\r" ||
        char === "\t" ||
        char === "\n" ||
        char === "\f"
      ) {
        token = "tkWS";
      } else if (char === "/" && sql[index + 1] === "*") {
        const end = sql.indexOf("*/", index + 2);
        if (end === -1) return { end: undefined, hasUsefulToken };
        index = end + 1;
        token = "tkWS";
      } else if (char === "-" && sql[index + 1] === "-") {
        const end = sql.indexOf("\n", index + 2);
        if (end === -1) return { end: undefined, hasUsefulToken };
        index = end;
        token = "tkWS";
      } else if (char === "[") {
        const end = sql.indexOf("]", index + 1);
        if (end === -1) return { end: undefined, hasUsefulToken: true };
        index = end;
        token = "tkOTHER";
      } else if (char === "'" || char === '"' || char === "`") {
        const end = sql.indexOf(char, index + 1);
        if (end === -1) return { end: undefined, hasUsefulToken: true };
        index = end;
        token = "tkOTHER";
      } else if (isIdentifierChar(char)) {
        const identifierStart = index;
        while (index + 1 < sql.length && isIdentifierChar(sql[index + 1]!)) {
          index++;
        }
        token = classify(sql.slice(identifierStart, index + 1));
      } else {
        token = "tkOTHER";
      }
      hasUsefulToken ||= token !== "tkSEMI" && token !== "tkWS";
      state = transitions[state][token];
      if (state === "START") return { end: index + 1, hasUsefulToken };
    }
    return { end: undefined, hasUsefulToken };
  };

  const statements: string[] = [];
  let start = 0;
  while (start < sql.length) {
    const { end, hasUsefulToken } = statementEnd(start);
    if (end === undefined) {
      if (hasUsefulToken) statements.push(sql.slice(start).trim());
      break;
    }
    const statement = sql.slice(start, end - 1).trim();
    if (hasUsefulToken && statement.length > 0) statements.push(statement);
    start = end;
  }
  return statements.length === 0 ? [sql] : statements;
}
