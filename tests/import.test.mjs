import test from "node:test";
import assert from "node:assert/strict";
import { importBook } from "../site/js/books/import.js";
import { textAsFile } from "../site/js/books/txt.js";
import { makeEpub } from "./helpers/epub.mjs";

const fileOf = (name, data) => {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return { name, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
};

test("the extension picks the reader", async () => {
  assert.equal((await importBook(fileOf("a.TXT", "Chapter 1\n\nA.\n\nChapter 2\n\nB."))).chapters.length, 2);
  const epub = makeEpub({ toc: "nav", chapters: [{ title: "One", paragraphs: ["Text."] }] });
  assert.equal((await importBook(fileOf("b.epub", epub))).chapters.length, 1);
});

test("other files are refused", async () => {
  await assert.rejects(importBook(fileOf("d.docx", "x")), { code: "type" });
});

test("a TXT without text is refused", async () => {
  await assert.rejects(importBook(fileOf("e.txt", " \n\n ")), { name: "BookError", code: "empty" });
});

test("pasted text becomes a TXT book with its title", async () => {
  const one = await importBook(textAsFile({ title: "  My notes ", text: "First line.\n\nSecond paragraph." }));
  assert.equal(one.title, "My notes");
  assert.deepEqual(one.chapters.map((c) => c.title), ["My notes"]);
  const two = await importBook(textAsFile({ title: "Vol. 2", text: "Chapter 1\n\nA.\n\nChapter 2\n\nB." }));
  assert.equal(two.title, "Vol. 2");
  assert.equal(two.chapters.length, 2);
});

test("pasted text without a title takes its first line, cut to 60 characters", async () => {
  assert.equal((await importBook(textAsFile({ title: "", text: "\n  The first line \nMore." }))).title, "The first line");
  assert.equal((await importBook(textAsFile({ title: " ", text: "x".repeat(100) }))).title, "x".repeat(60));
  assert.equal(textAsFile({ title: "a/b\\c", text: "T." }).name, "a-b-c.txt");
});

test("pasted text with no text is refused", async () => {
  await assert.rejects(importBook(textAsFile({ title: "Empty", text: " \n\n " })), { name: "BookError", code: "empty" });
});
