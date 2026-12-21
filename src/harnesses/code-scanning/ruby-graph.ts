import { posix } from "node:path";
import type { Project } from "./project";

export interface RubyRelation {
  from: string;
  to: string;
  kind: "requires" | "inherits" | "includes" | "prepends" | "extends" | "references";
  fromLine: number;
  toLine: number;
}

type Location = { file: string; line: number };
const constant = /(?:::)?[A-Z][A-Za-z0-9_]*(?:::[A-Z][A-Za-z0-9_]*)*/;
const declarationPattern = new RegExp(`^\\s*(?:class|module)\\s+(${constant.source})`);
const referencePattern = new RegExp(`(?<![A-Za-z0-9_])${constant.source}`, "g");
const inheritancePattern = new RegExp(`^\\s*class\\s+${constant.source}\\s*<\\s*(${constant.source})`);
const mixinPattern = new RegExp(`^\\s*(include|prepend|extend)\\s+(${constant.source})`);
const heredocPattern = /<<[-~]?(?:(["'])([A-Za-z_]\w*)\1|([A-Za-z_]\w*))/g;
const pairedDelimiters: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };

/** Mask Ruby comments and literals without changing character positions. Source is never executed. */
function codeLines(source: string): { raw: string; code: string }[] {
  let quote: "'" | '"' | "`" | "/" | undefined;
  let percent: { open: string; close: string; depth: number } | undefined;
  let heredoc: string | undefined;
  let blockComment = false;
  let afterEnd = false;
  return source.split("\n").map(raw => {
    const trimmed = raw.trim();
    if (afterEnd || blockComment || heredoc) {
      if (trimmed === "=end") blockComment = false;
      if (heredoc && trimmed === heredoc) heredoc = undefined;
      return { raw, code: " ".repeat(raw.length) };
    }
    if (trimmed === "__END__") afterEnd = true;
    if (trimmed === "=begin") blockComment = true;
    if (afterEnd || blockComment) return { raw, code: " ".repeat(raw.length) };

    const chars = raw.split("");
    const code = raw.split("");
    for (let i = 0; i < chars.length; i++) {
      const char = chars[i]!;
      if (quote || percent) {
        code[i] = " ";
        if (char === "\\") { if (i + 1 < chars.length) code[++i] = " "; continue; }
        if (quote) { if (char === quote) quote = undefined; continue; }
        if (char === percent!.open && percent!.open !== percent!.close) percent!.depth++;
        if (char === percent!.close && --percent!.depth === 0) percent = undefined;
        continue;
      }
      if (char === "#") { for (let j = i; j < chars.length; j++) code[j] = " "; break; }
      if (char === "'" || char === '"' || char === "`") { quote = char; code[i] = " "; continue; }
      if (char === "/") {
        const prefix = code.slice(0, i).join("").trimEnd();
        if (!prefix || /[=(:,\[{;!&|?]/.test(prefix.at(-1)!) || /\b(?:return|when|if|unless|case)\s*$/.test(prefix)) {
          quote = "/"; code[i] = " "; continue;
        }
      }
      if (char === "%") {
        const type = /[qQwWiIrRxXs]/.test(chars[i + 1] ?? "") ? 1 : 0;
        const open = chars[i + 1 + type];
        if (open && /[([{<\/|!]/.test(open)) {
          percent = { open, close: pairedDelimiters[open] ?? open, depth: 1 };
          code[i] = " ";
          if (type) code[++i] = " ";
          code[++i] = " ";
        }
      }
    }
    const masked = code.join("");
    for (const match of raw.matchAll(heredocPattern)) {
      if (masked.slice(match.index, match.index! + 2) === "<<") {
        heredoc = match[2] ?? match[3];
        for (let index = match.index!; index < match.index! + match[0].length; index++) code[index] = " ";
        break;
      }
    }
    return { raw, code: code.join("") };
  });
}

function railsConstant(path: string): string | undefined {
  if (!path.endsWith(".rb")) return;
  if (/(^|\/)(?:spec|test|tests|fixtures)(\/|$)/.test(path)) return;
  const parts = path.split("/");
  const app = parts.lastIndexOf("app");
  if (app < 0 || app + 2 >= parts.length || ["assets", "javascript", "views"].includes(parts[app + 1]!)) return;
  const names = parts.slice(app + 2);
  if (names[0] === "concerns") names.shift();
  names[names.length - 1] = names.at(-1)!.slice(0, -3);
  if (!names.length || names.some(name => !/^[a-z][a-z0-9_]*$/i.test(name))) return;
  return names.map(name => name.split("_").map(part => part[0]!.toUpperCase() + part.slice(1)).join("")).join("::");
}

function resolveRequire(project: Project, path: string, method: string, spec: string): string | undefined {
  if (!spec || spec.includes("#{") || spec.includes("\\") || !/^[\w./-]+$/.test(spec)) return;
  const suffix = spec.endsWith(".rb") ? spec : `${spec}.rb`;
  const bases = method === "require_relative" || spec.startsWith(".")
    ? [posix.normalize(posix.join(posix.dirname(path), suffix))]
    : [suffix, `lib/${suffix}`];
  const matches = [...new Set(bases)].filter(candidate => project.files.has(candidate));
  return matches.length === 1 ? matches[0] : undefined;
}

function literalRequire(raw: string, code: string, index: number, method: string): string | undefined {
  let at = index + method.length;
  while (raw[at] === " " || raw[at] === "\t") at++;
  const parenthesized = raw[at] === "(";
  if (parenthesized) { at++; while (raw[at] === " " || raw[at] === "\t") at++; }
  const quote = raw[at];
  if (quote !== "'" && quote !== '"') return;
  const end = raw.indexOf(quote, at + 1);
  if (end < 0 || raw.slice(at + 1, end).includes("\\")) return;
  let after = end + 1;
  while (raw[after] === " " || raw[after] === "\t") after++;
  if (parenthesized && raw[after] === ")") after++;
  if (raw.slice(after).trim() && !/^[;#]/.test(raw.slice(after).trim())) return;
  if (code.slice(index, index + method.length) !== method) return;
  return raw.slice(at + 1, end);
}

/** Conservative file relationships from Ruby syntax and conventional Rails autoload paths. */
export function rubyRelations(project: Project): RubyRelation[] {
  const locations = new Map<string, Location[]>();
  const addLocation = (name: string, file: string, line: number) => {
    const existing = locations.get(name) ?? [];
    if (!existing.some(location => location.file === file)) existing.push({ file, line });
    locations.set(name, existing);
  };
  for (const [file, source] of project.files) {
    if (!file.endsWith(".rb")) continue;
    const expected = railsConstant(file);
    const expectedParts = expected?.split("::") ?? [];
    for (const [index, { code }] of codeLines(source).entries()) {
      const match = code.match(declarationPattern);
      if (match) {
        const declared = match[1]!.replace(/^::/, "");
        const name = declared.split("::").at(-1)!;
        if (declared.includes("::") && !/(^|\/)(?:spec|test|tests|fixtures)(\/|$)/.test(file)) addLocation(declared, file, index + 1);
        else if (expected && name.replaceAll("_", "").toLowerCase() === expectedParts.at(-1)!.replaceAll("_", "").toLowerCase()) {
          addLocation([...expectedParts.slice(0, -1), name].join("::"), file, index + 1);
        }
      }
    }
  }

  const relations: RubyRelation[] = [];
  for (const [file, source] of project.files) {
    if (!file.endsWith(".rb")) continue;
    const targets = new Map<string, RubyRelation>();
    const add = (to: string, kind: RubyRelation["kind"], fromLine: number, toLine: number) => {
      if (to === file) return;
      const existing = targets.get(to);
      if (!existing || existing.kind === "references" && kind !== "references") targets.set(to, { from: file, to, kind, fromLine, toLine });
    };
    const reference = (name: string, kind: RubyRelation["kind"], line: number) => {
      const matches = locations.get(name.replace(/^::/, ""));
      if (matches?.length === 1) add(matches[0]!.file, kind, line, matches[0]!.line);
    };
    for (const [index, { raw, code }] of codeLines(source).entries()) {
      const line = index + 1;
      for (const match of code.matchAll(/(?<![.\w:])(require_relative|require)\b/g)) {
        const spec = literalRequire(raw, code, match.index!, match[1]!);
        const to = spec && resolveRequire(project, file, match[1]!, spec);
        if (to) add(to, "requires", line, 1);
      }
      const inheritance = code.match(inheritancePattern);
      if (inheritance) reference(inheritance[1]!, "inherits", line);
      const mixin = code.match(mixinPattern);
      if (mixin) reference(mixin[2]!, mixin[1] === "include" ? "includes" : mixin[1] === "prepend" ? "prepends" : "extends", line);
      for (const match of code.matchAll(referencePattern)) reference(match[0], "references", line);
    }
    relations.push(...targets.values());
  }
  return relations;
}
