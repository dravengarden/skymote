import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, ".."), pages = ["site/index.html", "site/zh/index.html"].map((file) => ({ file, text: readFileSync(path.join(root, file), "utf8") }));
const all = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((m) => m[1]!);

test("both languages have the same structure, code and links", () => {
  const [en, zh] = pages.map(({ text }) => {
    const body = text.slice(text.indexOf('<div class="sky">')).replace(/<h1>[^]*?<\/h1>/, "").replace(/<a class="lang"[^>]*>/, "");
    return { tags: all(body, /<(\/?\w+)/g), ids: all(body, /\bid="([^"]*)"/g), code: all(body, /<pre[^>]*>([^]*?)<\/pre>/g), links: all(body, /href="([^"]*)"/g) };
  });
  assert.ok(en!.code.length > 5);
  assert.deepEqual(zh, en);
});

test("everything the pages point to exists, and nothing is loaded from another host", () => {
  for (const { file, text } of pages) {
    const head = text.slice(0, text.indexOf("</head>"));
    for (const at of [...all(text, /\bsrc="([^"]*)"/g), ...all(head, /<link rel="(?:icon|preload|stylesheet)" href="([^"]*)"/g)]) assert.ok(!/^(?:https?:)?\/\//.test(at) && existsSync(path.join(root, path.dirname(file), at)), `${file}: ${at}`);
    for (const id of all(text, /href="#([^"]*)"/g)) assert.ok(text.includes(`id="${id}"`), `${file}: #${id}`);
    for (const at of all(text, /blob\/main\/([^"#]+)/g)) assert.ok(existsSync(path.join(root, at)), `${file}: ${at}`);
  }
  assert.doesNotMatch(readFileSync(path.join(root, "site/styles.css"), "utf8"), /url\(["']?(?:https?:)?\/\//);
});
