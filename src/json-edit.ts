// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

/**
 * Appends to an array in a JSON document without reformatting the rest of it, so the roster
 * diff a reviewer approves shows only what was proposed.
 */
import { isDeepStrictEqual } from "node:util";

type Path = (string | number)[];
// biome-ignore lint/suspicious/noExplicitAny: walks an arbitrary JSON document
type Json = any;

interface Item {
  key: string | number;
  /** Offsets of the item (its key, in an object), of its value, and just past its end. */
  start: number;
  value: number;
  end: number;
}

/** Appends `value` to the array at `path`. A missing array is added to its parent object. */
export function appendJson(text: string, path: Path, value: unknown): string {
  const expected = JSON.parse(text);
  const parent = path.slice(0, -1).reduce<Json>((node, step) => node[step], expected);
  const name = path[path.length - 1];
  let edited: string | null = null;
  if (Array.isArray(parent[name])) {
    edited = insert(text, path, value, "");
    parent[name].push(value);
  } else {
    if (!Object.hasOwn(parent, name)) edited = insert(text, path.slice(0, -1), [value], `${JSON.stringify(name)}: `);
    parent[name] = [value];
  }
  // The text edit only preserves formatting. The parsed document decides what is correct.
  return edited !== null && isDeepStrictEqual(JSON.parse(edited), expected)
    ? edited
    : `${JSON.stringify(expected, null, 2)}\n`;
}

/** Inserts after the last item of the container at `path`, laid out like that item. */
function insert(text: string, path: Path, value: unknown, prefix: string): string {
  let open = skipSpace(text, 0);
  for (const step of path) open = (items(text, open).list.findLast((item) => item.key === step) as Item).value;
  const { list, close } = items(text, open);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const unit = /\n([ \t]+)\S/.exec(text)?.[1] ?? "  ";
  const last = list.at(-1);

  if (!last) {
    if (!isNested(value)) return `${text.slice(0, open + 1)}${inline(value)}${text.slice(close)}`;
    const outer = `${eol}${indentAt(text, open)}`;
    const inner = `${outer}${unit}`;
    return `${text.slice(0, open + 1)}${inner}${block(value, unit).join(inner)}${outer}${text.slice(close)}`;
  }
  const indent = indentAt(text, last.start);
  const onOwnLine = text.slice(0, last.start).endsWith(`\n${indent}`);
  const newLine = `${eol}${indent}`;
  const multiline = onOwnLine && !prefix && text.slice(last.start, last.end).includes("\n");
  const body = prefix + (multiline ? block(value, unit).join(newLine) : inline(value));
  return `${text.slice(0, last.end)},${onOwnLine ? newLine : " "}${body}${text.slice(last.end)}`;
}

/** Items of the object or array opening at `open`, and the offset of its closing bracket. */
function items(text: string, open: number): { list: Item[]; close: number } {
  const list: Item[] = [];
  const isObject = text[open] === "{";
  let at = skipSpace(text, open + 1);
  while (text[at] !== "}" && text[at] !== "]") {
    const start = at;
    let key: string | number = list.length;
    if (isObject) {
      const keyEnd = endOfValue(text, at);
      key = JSON.parse(text.slice(at, keyEnd)) as string;
      at = skipSpace(text, skipSpace(text, keyEnd) + 1); // past the colon
    }
    const end = endOfValue(text, at);
    list.push({ key, start, value: at, end });
    at = skipSpace(text, end);
    if (text[at] === ",") at = skipSpace(text, at + 1);
  }
  return { list, close: at };
}

function endOfValue(text: string, start: number): number {
  const token = /"[^"\\]*(?:\\.[^"\\]*)*"|[[{]|[\]}]|[^"[\]{}\s,:]+/g;
  token.lastIndex = start;
  let depth = 0;
  do {
    const [match] = token.exec(text) as RegExpExecArray;
    if (match === "{" || match === "[") depth++;
    else if (match === "}" || match === "]") depth--;
  } while (depth > 0);
  return token.lastIndex;
}

function skipSpace(text: string, start: number): number {
  let at = start;
  while (at < text.length && " \t\r\n".includes(text[at])) at++;
  return at;
}

/** Leading whitespace of the line containing `at`. */
function indentAt(text: string, at: number): string {
  const line = text.slice(text.lastIndexOf("\n", at - 1) + 1, at);
  return /^[ \t]*/.exec(line)?.[0] ?? "";
}

function isNested(value: unknown): value is object {
  return typeof value === "object" && value !== null && Object.values(value).some((v) => typeof v === "object");
}

/** The value on one line, spaced as in the documented roster: `{ "a": 1 }` and `["a"]`. */
function inline(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(inline).join(", ")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  return `{ ${Object.entries(value)
    .map(([key, v]) => `${JSON.stringify(key)}: ${inline(v)}`)
    .join(", ")} }`;
}

/** The value as lines, with one property per line. */
function block(value: unknown, unit: string): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [inline(value)];
  const properties = Object.entries(value).map(([key, v]) => `${unit}${JSON.stringify(key)}: ${inline(v)}`);
  return ["{", ...properties.map((line, i) => (i < properties.length - 1 ? `${line},` : line)), "}"];
}
