import { parseJsonc } from "./jsonc";

/**
 * Strict, dependency-free TOML parser tailored for Wrangler configuration files
 * (`wrangler.toml`), usable identically in Node and Cloudflare Workers.
 *
 * Covers comments, bare/quoted/dotted keys, `[table]` and `[[array_of_tables]]`
 * headers (including nested `[env.preview]` / `[[env.production.d1_databases]]`),
 * basic/literal/multiline strings, numbers, booleans, arrays, and inline tables.
 * Fails closed on malformed syntax, duplicate keys, or conflicting redefinitions.
 */

type TomlObject = Record<string, unknown>;

const BARE_KEY_CHAR = /[A-Za-z0-9_-]/;
const DIGIT = /[0-9]/;
const HEX_DIGIT = /[0-9a-fA-F]/;
const OCT_DIGIT = /[0-7]/;
const BIN_DIGIT = /[01]/;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_TOML_BYTES = 256 * 1024;
const MAX_TOML_DEPTH = 32;
const UNQUOTED_DATETIME_RE = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}|$)/;

class TomlParser {
  private pos = 0;
  private readonly len: number;
  private readonly root: TomlObject = Object.create(null);
  private current: TomlObject;
  private readonly definedTables = new Set<string>();
  private readonly dottedTables = new Set<string>();
  private readonly arrayTables = new Set<string>();
  private readonly closedInline = new WeakSet<object>();

  constructor(private readonly input: string) {
    if (new TextEncoder().encode(input).byteLength > MAX_TOML_BYTES) {
      throw new Error(`Invalid TOML: config exceeds ${MAX_TOML_BYTES} bytes`);
    }
    this.len = input.length;
    this.current = this.root;
  }

  parse(): TomlObject {
    // Strip optional UTF-8 BOM
    if (this.input.charCodeAt(0) === 0xfeff) this.pos = 1;
    while (this.pos < this.len) {
      this.skipWs();
      if (this.pos >= this.len) break;
      const ch = this.input[this.pos]!;
      if (ch === "#") {
        this.skipComment();
        this.consumeLineEndOrEof();
        continue;
      }
      if (ch === "\n" || ch === "\r") {
        this.consumeLineEnd();
        continue;
      }
      if (ch === "[") {
        this.parseTableHeader();
        this.skipWs();
        if (this.input[this.pos] === "#") this.skipComment();
        this.consumeLineEndOrEof();
        continue;
      }
      this.parseKeyValue(this.current, 0, this.currentPathKey);
      this.skipWs();
      if (this.input[this.pos] === "#") this.skipComment();
      this.consumeLineEndOrEof();
    }
    return toPlainObject(this.root);
  }

  private error(message: string): never {
    const line = this.input.slice(0, this.pos).split("\n").length;
    throw new Error(`Invalid TOML at line ${line}: ${message}`);
  }

  private skipWs(): void {
    while (this.pos < this.len) {
      const ch = this.input[this.pos];
      if (ch === " " || ch === "\t") this.pos += 1;
      else break;
    }
  }

  private skipWsAndNewlines(): void {
    while (this.pos < this.len) {
      const ch = this.input[this.pos];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        this.pos += 1;
      } else if (ch === "#") {
        this.skipComment();
      } else {
        break;
      }
    }
  }

  private skipComment(): void {
    while (this.pos < this.len && this.input[this.pos] !== "\n") {
      this.pos += 1;
    }
  }

  private consumeLineEnd(): void {
    if (this.input[this.pos] === "\r") {
      this.pos += 1;
      if (this.input[this.pos] === "\n") this.pos += 1;
      return;
    }
    if (this.input[this.pos] === "\n") {
      this.pos += 1;
      return;
    }
    this.error("expected newline");
  }

  private consumeLineEndOrEof(): void {
    if (this.pos >= this.len) return;
    const ch = this.input[this.pos];
    if (ch === "\n" || ch === "\r") {
      this.consumeLineEnd();
      return;
    }
    this.error(`unexpected character ${JSON.stringify(ch)}`);
  }

  private checkKeyAllowed(key: string): void {
    if (FORBIDDEN_KEYS.has(key)) {
      this.error(`forbidden key ${JSON.stringify(key)}`);
    }
  }

  private parseKeySegment(): string {
    this.skipWs();
    const ch = this.input[this.pos];
    if (ch === '"') {
      const key = this.parseBasicString(false);
      this.checkKeyAllowed(key);
      return key;
    }
    if (ch === "'") {
      const key = this.parseLiteralString(false);
      this.checkKeyAllowed(key);
      return key;
    }
    const start = this.pos;
    while (this.pos < this.len && BARE_KEY_CHAR.test(this.input[this.pos]!)) {
      this.pos += 1;
    }
    if (this.pos === start) {
      this.error("expected key name");
    }
    const key = this.input.slice(start, this.pos);
    this.checkKeyAllowed(key);
    return key;
  }

  private parseKeyPath(): string[] {
    const keys: string[] = [this.parseKeySegment()];
    while (true) {
      this.skipWs();
      if (this.input[this.pos] !== ".") break;
      this.pos += 1;
      keys.push(this.parseKeySegment());
    }
    return keys;
  }

  private currentPathKey = "";

  private parseTableHeader(): void {
    this.pos += 1; // first '['
    const isArray = this.input[this.pos] === "[";
    if (isArray) this.pos += 1;
    const keys = this.parseKeyPath();
    if (keys.length > MAX_TOML_DEPTH) {
      this.error(`nesting depth exceeds ${MAX_TOML_DEPTH}`);
    }
    this.skipWs();
    if (this.input[this.pos] !== "]") this.error("expected ']'");
    this.pos += 1;
    if (isArray) {
      if (this.input[this.pos] !== "]") this.error("expected ']]'");
      this.pos += 1;
    }

    let cursor: TomlObject = this.root;
    let pathKey = "";
    for (let i = 0; i < keys.length - 1; i += 1) {
      const part = keys[i]!;
      pathKey = pathKey ? `${pathKey}\0${part}` : part;
      const existing = cursor[part];
      if (existing === undefined) {
        const next: TomlObject = Object.create(null);
        cursor[part] = next;
        cursor = next;
      } else if (Array.isArray(existing)) {
        if (!this.arrayTables.has(pathKey) || existing.length === 0) {
          this.error(`cannot traverse non-table array "${keys.slice(0, i + 1).join(".")}"`);
        }
        cursor = existing[existing.length - 1] as TomlObject;
      } else if (isTomlObject(existing)) {
        if (this.closedInline.has(existing)) {
          this.error(`cannot extend inline table "${keys.slice(0, i + 1).join(".")}"`);
        }
        cursor = existing;
      } else {
        this.error(`key "${keys.slice(0, i + 1).join(".")}" is already defined as a value`);
      }
    }

    const leaf = keys[keys.length - 1]!;
    const fullPath = pathKey ? `${pathKey}\0${leaf}` : leaf;
    const existing = cursor[leaf];
    if (isArray) {
      if (existing === undefined) {
        const item: TomlObject = Object.create(null);
        cursor[leaf] = [item];
        this.arrayTables.add(fullPath);
        this.current = item;
        this.currentPathKey = fullPath;
        return;
      }
      if (!Array.isArray(existing) || !this.arrayTables.has(fullPath)) {
        this.error(`cannot redefine "${keys.join(".")}" as an array of tables`);
      }
      const item: TomlObject = Object.create(null);
      existing.push(item);
      this.current = item;
      this.currentPathKey = fullPath;
      return;
    }

    if (this.dottedTables.has(fullPath)) {
      this.error(`cannot reopen table "[${keys.join(".")}]" defined with dotted keys`);
    }
    if (this.definedTables.has(fullPath) && cursor === this.root) {
      this.error(`duplicate table "[${keys.join(".")}]"`);
    }
    if (existing !== undefined) {
      if (!isTomlObject(existing) || this.closedInline.has(existing)) {
        this.error(`duplicate or conflicting table "[${keys.join(".")}]"`);
      }
      if (this.definedTables.has(fullPath)) {
        // Allow `[a.b]` after `[[arr]]` only when leaf belongs to a fresh array element.
        const isUnderArray = keys.slice(0, -1).some((_, idx) => {
          const prefix = keys.slice(0, idx + 1).join("\0");
          return this.arrayTables.has(prefix);
        });
        if (!isUnderArray) {
          this.error(`duplicate table "[${keys.join(".")}]"`);
        }
      }
      this.definedTables.add(fullPath);
      this.current = existing;
      this.currentPathKey = fullPath;
      return;
    }
    const next: TomlObject = Object.create(null);
    cursor[leaf] = next;
    this.definedTables.add(fullPath);
    this.current = next;
    this.currentPathKey = fullPath;
  }

  private parseKeyValue(target: TomlObject, depth: number, basePath = ""): void {
    if (depth > MAX_TOML_DEPTH) {
      this.error(`nesting depth exceeds ${MAX_TOML_DEPTH}`);
    }
    const keys = this.parseKeyPath();
    if (depth + keys.length > MAX_TOML_DEPTH) {
      this.error(`nesting depth exceeds ${MAX_TOML_DEPTH}`);
    }
    this.skipWs();
    if (this.input[this.pos] !== "=") this.error("expected '='");
    this.pos += 1;
    this.skipWs();
    const value = this.parseValue(depth + 1);

    let cursor = target;
    let pathKey = basePath;
    for (let i = 0; i < keys.length - 1; i += 1) {
      const part = keys[i]!;
      pathKey = pathKey ? `${pathKey}\0${part}` : part;
      const existing = cursor[part];
      if (existing === undefined) {
        const next: TomlObject = Object.create(null);
        cursor[part] = next;
        this.dottedTables.add(pathKey);
        cursor = next;
      } else if (isTomlObject(existing) && !this.closedInline.has(existing)) {
        if (this.definedTables.has(pathKey)) {
          this.error(`cannot extend explicitly defined table "${part}" with dotted keys`);
        }
        cursor = existing;
      } else {
        this.error(`cannot assign dotted key through "${part}"`);
      }
    }
    const leaf = keys[keys.length - 1]!;
    if (Object.prototype.hasOwnProperty.call(cursor, leaf)) {
      this.error(`duplicate key ${JSON.stringify(leaf)}`);
    }
    cursor[leaf] = value;
  }

  private parseValue(depth = 0): unknown {
    if (depth > MAX_TOML_DEPTH) this.error(`nesting depth exceeds ${MAX_TOML_DEPTH}`);
    if (this.pos >= this.len) this.error("expected value");
    const ch = this.input[this.pos]!;
    if (ch === '"') {
      if (this.input.startsWith('"""', this.pos)) {
        return this.parseBasicString(true);
      }
      return this.parseBasicString(false);
    }
    if (ch === "'") {
      if (this.input.startsWith("'''", this.pos)) {
        return this.parseLiteralString(true);
      }
      return this.parseLiteralString(false);
    }
    if (ch === "[") return this.parseArray(depth + 1);
    if (ch === "{") return this.parseInlineTable(depth + 1);
    if (this.input.startsWith("true", this.pos) && isValueBoundary(this.input[this.pos + 4])) {
      this.pos += 4;
      return true;
    }
    if (this.input.startsWith("false", this.pos) && isValueBoundary(this.input[this.pos + 5])) {
      this.pos += 5;
      return false;
    }
    if (UNQUOTED_DATETIME_RE.test(this.input.slice(this.pos, this.pos + 20))) {
      this.error("unquoted TOML date/time literals are not supported; quote compatibility_date as a string");
    }
    if (ch === "+" || ch === "-" || DIGIT.test(ch)) {
      return this.parseNumber();
    }
    if (
      this.input.startsWith("inf", this.pos) ||
      this.input.startsWith("nan", this.pos)
    ) {
      this.error("non-finite numbers are not supported");
    }
    this.error(`unexpected token starting with ${JSON.stringify(ch)}`);
  }

  private parseBasicString(multiline: boolean): string {
    const quote = multiline ? '"""' : '"';
    this.pos += quote.length;
    if (multiline) {
      if (this.input[this.pos] === "\r" && this.input[this.pos + 1] === "\n") {
        this.pos += 2;
      } else if (this.input[this.pos] === "\n") {
        this.pos += 1;
      }
    }
    let out = "";
    while (this.pos < this.len) {
      if (multiline && this.input.startsWith('"""', this.pos)) {
        // Allow up to two extra quotes before the closing delimiter
        let extra = 0;
        while (this.input[this.pos + 3 + extra] === '"') extra += 1;
        if (extra > 2) this.error("too many consecutive quotes in multiline string");
        out += '"'.repeat(extra);
        this.pos += 3 + extra;
        return out;
      }
      const ch = this.input[this.pos]!;
      if (!multiline && ch === '"') {
        this.pos += 1;
        return out;
      }
      if (!multiline && (ch === "\n" || ch === "\r")) {
        this.error("unterminated string");
      }
      if (ch === "\\") {
        this.pos += 1;
        if (this.pos >= this.len) this.error("unterminated escape sequence");
        const esc = this.input[this.pos]!;
        if (multiline && (esc === "\n" || esc === "\r" || esc === " " || esc === "\t")) {
          // Line-ending backslash trims all following whitespace and newlines
          while (this.pos < this.len) {
            const w = this.input[this.pos]!;
            if (w === " " || w === "\t" || w === "\n" || w === "\r") {
              this.pos += 1;
            } else {
              break;
            }
          }
          continue;
        }
        this.pos += 1;
        switch (esc) {
          case "b":
            out += "\b";
            break;
          case "t":
            out += "\t";
            break;
          case "n":
            out += "\n";
            break;
          case "f":
            out += "\f";
            break;
          case "r":
            out += "\r";
            break;
          case '"':
            out += '"';
            break;
          case "\\":
            out += "\\";
            break;
          case "u":
            out += this.parseUnicodeEscape(4);
            break;
          case "U":
            out += this.parseUnicodeEscape(8);
            break;
          default:
            this.error(`invalid escape sequence "\\${esc}"`);
        }
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code <= 0x08 || (code >= 0x0a && code <= 0x1f && !(multiline && (ch === "\n" || ch === "\r"))) || code === 0x7f) {
        if (ch !== "\t") {
          this.error(`invalid control character U+${code.toString(16).padStart(4, "0")}`);
        }
      }
      out += ch;
      this.pos += 1;
    }
    this.error("unterminated string");
  }

  private parseUnicodeEscape(digits: 4 | 8): string {
    const hex = this.input.slice(this.pos, this.pos + digits);
    if (hex.length !== digits || ![...hex].every((c) => HEX_DIGIT.test(c))) {
      this.error(`invalid \\${digits === 4 ? "u" : "U"} escape`);
    }
    const codePoint = Number.parseInt(hex, 16);
    if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      this.error("invalid Unicode scalar value");
    }
    this.pos += digits;
    return String.fromCodePoint(codePoint);
  }

  private parseLiteralString(multiline: boolean): string {
    const quote = multiline ? "'''" : "'";
    this.pos += quote.length;
    if (multiline) {
      if (this.input[this.pos] === "\r" && this.input[this.pos + 1] === "\n") {
        this.pos += 2;
      } else if (this.input[this.pos] === "\n") {
        this.pos += 1;
      }
    }
    const start = this.pos;
    while (this.pos < this.len) {
      if (multiline && this.input.startsWith("'''", this.pos)) {
        let extra = 0;
        while (this.input[this.pos + 3 + extra] === "'") extra += 1;
        if (extra > 2) this.error("too many consecutive quotes in multiline literal string");
        const value = this.input.slice(start, this.pos + extra);
        this.pos += 3 + extra;
        return value;
      }
      const ch = this.input[this.pos]!;
      if (!multiline && ch === "'") {
        const value = this.input.slice(start, this.pos);
        this.pos += 1;
        return value;
      }
      if (!multiline && (ch === "\n" || ch === "\r")) {
        this.error("unterminated literal string");
      }
      const code = ch.charCodeAt(0);
      const isMultilineCrlf =
        multiline && ch === "\r" && this.input[this.pos + 1] === "\n";
      if (
        !isMultilineCrlf &&
        (code <= 0x08 ||
          (code >= 0x0b && code <= 0x1f) ||
          code === 0x7f ||
          (!multiline && code === 0x0a))
      ) {
        if (ch !== "\t") {
          this.error(`invalid control character U+${code.toString(16).padStart(4, "0")}`);
        }
      }
      this.pos += 1;
    }
    this.error("unterminated literal string");
  }

  private parseArray(depth = 0): unknown[] {
    if (depth > MAX_TOML_DEPTH) this.error(`nesting depth exceeds ${MAX_TOML_DEPTH}`);
    this.pos += 1; // '['
    const items: unknown[] = [];
    this.skipWsAndNewlines();
    while (this.pos < this.len && this.input[this.pos] !== "]") {
      items.push(this.parseValue(depth + 1));
      this.skipWsAndNewlines();
      if (this.input[this.pos] === ",") {
        this.pos += 1;
        this.skipWsAndNewlines();
      } else if (this.input[this.pos] !== "]") {
        this.error("expected ',' or ']' in array");
      }
    }
    if (this.input[this.pos] !== "]") this.error("unterminated array");
    this.pos += 1;
    return items;
  }

  private parseInlineTable(depth = 0): TomlObject {
    if (depth > MAX_TOML_DEPTH) this.error(`nesting depth exceeds ${MAX_TOML_DEPTH}`);
    this.pos += 1; // '{'
    const table: TomlObject = Object.create(null);
    this.skipWs();
    if (this.input[this.pos] === "}") {
      this.pos += 1;
      this.closedInline.add(table);
      return table;
    }
    while (this.pos < this.len) {
      this.skipWs();
      if (this.input[this.pos] === "\n" || this.input[this.pos] === "\r") {
        this.error("newlines are not allowed inside inline tables");
      }
      this.parseKeyValue(table, depth + 1);
      this.skipWs();
      const ch = this.input[this.pos];
      if (ch === ",") {
        this.pos += 1;
        this.skipWs();
        if (this.input[this.pos] === "}") {
          this.error("trailing comma is not allowed in inline tables");
        }
        continue;
      }
      if (ch === "}") {
        this.pos += 1;
        this.closedInline.add(table);
        return table;
      }
      this.error("expected ',' or '}' in inline table");
    }
    this.error("unterminated inline table");
  }

  private parseNumber(): number {
    const start = this.pos;
    if (this.input[this.pos] === "+" || this.input[this.pos] === "-") {
      this.pos += 1;
    }
    if (
      this.input[start] !== "+" &&
      this.input[start] !== "-" &&
      this.input[this.pos] === "0" &&
      (this.input[this.pos + 1] === "x" ||
        this.input[this.pos + 1] === "o" ||
        this.input[this.pos + 1] === "b")
    ) {
      const prefix = this.input[this.pos + 1]!;
      this.pos += 2;
      const digitsStart = this.pos;
      const re = prefix === "x" ? HEX_DIGIT : prefix === "o" ? OCT_DIGIT : BIN_DIGIT;
      let prevUnderscore = true;
      while (this.pos < this.len) {
        const ch = this.input[this.pos]!;
        if (re.test(ch)) {
          prevUnderscore = false;
          this.pos += 1;
        } else if (ch === "_" && !prevUnderscore) {
          prevUnderscore = true;
          this.pos += 1;
        } else {
          break;
        }
      }
      if (this.pos === digitsStart || prevUnderscore || !isValueBoundary(this.input[this.pos])) {
        this.error("invalid prefixed integer");
      }
      const raw = this.input.slice(digitsStart, this.pos).replaceAll("_", "");
      const radix = prefix === "x" ? 16 : prefix === "o" ? 8 : 2;
      return Number.parseInt(raw, radix);
    }

    while (this.pos < this.len) {
      const ch = this.input[this.pos]!;
      if (DIGIT.test(ch) || ch === "_" || ch === "." || ch === "e" || ch === "E" || ch === "+" || ch === "-") {
        if ((ch === "+" || ch === "-") && this.input[this.pos - 1] !== "e" && this.input[this.pos - 1] !== "E") {
          break;
        }
        this.pos += 1;
      } else {
        break;
      }
    }
    const raw = this.input.slice(start, this.pos);
    if (!isValueBoundary(this.input[this.pos])) {
      this.error(`invalid number ${JSON.stringify(raw)}`);
    }
    if (/__/.test(raw) || /^[-+]?_/.test(raw) || /_$/.test(raw) || /\._|_\./.test(raw)) {
      this.error(`invalid underscore placement in number ${JSON.stringify(raw)}`);
    }
    const cleaned = raw.replaceAll("_", "");
    const intPattern = /^[-+]?(?:0|[1-9][0-9]*)$/;
    const floatPattern = /^[-+]?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?$/;
    if (intPattern.test(cleaned)) {
      const parsed = Number.parseInt(cleaned, 10);
      if (!Number.isSafeInteger(parsed)) {
        this.error(`integer out of safe range: ${raw}`);
      }
      return parsed;
    }
    if (floatPattern.test(cleaned)) {
      const parsed = Number.parseFloat(cleaned);
      if (!Number.isFinite(parsed)) {
        this.error(`float out of finite range: ${raw}`);
      }
      return parsed;
    }
    this.error(`invalid number ${JSON.stringify(raw)}`);
  }
}

function isValueBoundary(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "#" ||
    ch === "," ||
    ch === "]" ||
    ch === "}"
  );
}

function isTomlObject(value: unknown): value is TomlObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toPlainObject(obj: TomlObject): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (Array.isArray(value)) {
      out[key] = value.map((item) => (isTomlObject(item) ? toPlainObject(item) : item));
    } else if (isTomlObject(value)) {
      out[key] = toPlainObject(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function parseWranglerToml(content: string): Record<string, unknown> {
  return new TomlParser(content).parse();
}

export function parseWranglerConfigFile(
  filePath: string,
  content: string,
): Record<string, unknown> {
  const lower = filePath.toLowerCase();
  const parsed = lower.endsWith(".toml")
    ? parseWranglerToml(content)
    : parseJsonc(content);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("not an object");
  }
  return parsed as Record<string, unknown>;
}
