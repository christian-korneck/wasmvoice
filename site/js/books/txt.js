import { cleanChapters, splitIntoParts } from "./book.js";
import { stripMarks } from "../text/marks.js";

const WORDS = "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty";
// A roman numeral up to 399. The words "dim", "mix" and "CIVIL" are none.
const ROMAN = /^(?=[ivxlc])c{0,3}(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/i;
const NUMBER = new RegExp(`^([0-9]+|${WORDS})$`, "i");
// A heading line with nothing after its number.
const BARE_HEADING = /^(?:(?:chapter|part|book)\s+)?[a-z0-9]+[.:]?$/i;

/**
 * Read a TXT file as a book. Chapters come from lines that look like chapter titles.
 * @param {Uint8Array} bytes
 * @param {{ fileName: string }} options
 * @returns {import("./book.js").Book}
 */
export function parseTxt(bytes, { fileName }) {
  // The book's own private-use characters go, so speech never takes one for a code marker.
  const all = stripMarks(decodeText(bytes)).replace(/\r\n?/g, "\n");
  const { body, title: gTitle, author } = stripGutenberg(all);
  const title = gTitle || fileName.replace(/\.[^./\\]*$/, "");
  const paragraphs = body.split(/\n[ \t]*\n/).map((p) => p.trim()).filter(Boolean);
  const headings = paragraphs.filter(isHeading).length;

  let chapters;
  if (headings >= 2) {
    chapters = [{ title, text: "" }];
    for (const p of paragraphs) {
      if (isHeading(p)) chapters.push({ title: p, text: p });
      else {
        const last = chapters[chapters.length - 1];
        last.text += (last.text ? "\n\n" : "") + p;
      }
    }
  } else {
    const parts = splitIntoParts(paragraphs.join("\n\n"));
    chapters = parts.map((text, i) => ({ title: parts.length === 1 ? title : `Part ${i + 1}`, text }));
  }
  return { title, author, language: null, chapters: cleanChapters(chapters), cover: null };
}

/** The longest title that a pasted text takes from its first line. */
const PASTED_TITLE_CHARS = 60;

/**
 * Pasted text as a TXT file for importBook: the file name gives the book its title. Without a title, the
 * first line of the text (at most 60 characters) is the title, else "Pasted text".
 * @param {{ title: string, text: string }} input
 * @returns {{ name: string, arrayBuffer(): Promise<ArrayBuffer> }}
 */
export function textAsFile({ title, text }) {
  const firstLine = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const named = title.replace(/\s+/g, " ").trim() || [...firstLine].slice(0, PASTED_TITLE_CHARS).join("").trim() || "Pasted text";
  const bytes = new TextEncoder().encode(text);
  return { name: `${named.replace(/[/\\]/g, "-")}.txt`, arrayBuffer: async () => bytes.buffer };
}

/**
 * Valid UTF-8 as it is; a UTF-8 file with a few stray bytes loses them; anything else is read as Windows-1252
 * (Latin-1 Project Gutenberg files).
 * @param {Uint8Array} bytes
 */
export function decodeText(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    const text = new TextDecoder("utf-8").decode(bytes);
    const bad = [...text].filter((c) => c === "\uFFFD").length;
    const good = [...text].filter((c) => c > "\u007F" && c !== "\uFFFD").length;
    return good > bad ? text.replaceAll("\uFFFD", "") : new TextDecoder("windows-1252").decode(bytes);
  }
}

function isHeading(paragraph) {
  const lines = paragraph.split("\n");
  if (paragraph.length > 80 || lines.length > 2) return false;
  // "CHAPTER I." alone on its line, with the chapter's title on the next one.
  if (lines.length === 2) return BARE_HEADING.test(lines[0].trim()) && isHeadingLine(lines[0].trim());
  return isHeadingLine(paragraph);
}

/** "Chapter 2", "PART IV: Title", "Book Twelve"; or a bare numeral, alone or with a dot and a title ("I went home." is none). */
function isHeadingLine(line) {
  const word = /^(?:chapter|part|book)\s+([a-z0-9]+)\b/i.exec(line)?.[1];
  if (word) return NUMBER.test(word) || ROMAN.test(word);
  const numeral = /^([IVXLC]+)(?:\.?$|\.\s+\S)/.exec(line)?.[1];
  return numeral !== undefined && ROMAN.test(numeral);
}

/** The line indexes of the Project Gutenberg START marker (-1 when there is none) and of the END marker after it (else the line count). */
export function gutenbergBounds(lines) {
  const start = lines.findIndex((l) => /^\*\*\* ?START OF (THE|THIS) PROJECT GUTENBERG EBOOK/i.test(l));
  if (start < 0) return { start, end: lines.length };
  const end = lines.findIndex((l, i) => i > start && /^\*\*\* ?END OF (THE|THIS) PROJECT GUTENBERG EBOOK/i.test(l));
  return { start, end: end < 0 ? lines.length : end };
}

/** The text between the Project Gutenberg markers, with the header's title and author. */
function stripGutenberg(text) {
  const lines = text.split("\n");
  const { start, end } = gutenbergBounds(lines);
  if (start < 0) return { body: text, title: "", author: "" };
  const header = (key) => lines.slice(0, start).find((l) => l.startsWith(`${key}:`))?.slice(key.length + 1).trim() ?? "";
  return { body: lines.slice(start + 1, end).join("\n"), title: header("Title"), author: header("Author") };
}
