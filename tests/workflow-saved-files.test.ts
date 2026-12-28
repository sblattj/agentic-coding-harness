import assert from "node:assert/strict";
import { test } from "node:test";
import { tellMainApart, withSavedPaths } from "../src/workflow/saved-files.ts";

const work = "/private/var/folders/aa/T/ach-prompt-1", saved = "/runs/one/files";
const place = (...paths: string[]) => ({ folder: work, saved, files: new Map(paths.map((path) => [path, `${saved}/${path}`])) });
const show = (text: string, ...paths: string[]) => withSavedPaths(text, [place(...paths)]);

test("both macOS names of the work folder point at the saved copy", () => {
  for (const folder of [work, work.slice("/private".length)]) {
    assert.equal(show(`See ${folder}/page.html.`, "page.html"), `See ${saved}/page.html.`);
    assert.equal(show(`[p](file://${folder}/page.html)`, "page.html"), `[p](file://${saved}/page.html)`);
  }
  assert.equal(show("See /private/var/folders/aa/T/ach-prompt-12/page.html", "page.html"), "See /private/var/folders/aa/T/ach-prompt-12/page.html");
});

test("spaces, brackets and accents in a name", () => {
  assert.equal(show(`Open ${work}/my page (1).html now`, "my page (1).html"), `Open ${saved}/my page (1).html now`);
  assert.equal(show(`[p](${work}/my%20page.html) [q](<${work}/my page.html>)`, "my page.html"), `[p](${saved}/my%20page.html) [q](<${saved}/my%20page.html>)`);
  assert.equal(show(`${work}/caf\u00e9.md`, "cafe\u0301.md"), `${saved}/cafe\u0301.md`);
});

test("two files with one name keep their own folders", () => {
  assert.equal(show(`${work}/a/index.html and ${work}/b/index.html`, "a/index.html", "b/index.html"), `${saved}/a/index.html and ${saved}/b/index.html`);
  assert.equal(show(`${work}/index.html`, "a/index.html"), `${work}/index.html (not saved)`);
});

test("a part of a name is not the name", () => {
  assert.equal(show(`${work}/page.html.bak, ${work}/page.htm`, "page.html"), `${work}/page.html.bak (not saved), ${work}/page.htm (not saved)`);
  assert.equal(show(`${work}/page.html:12 and ${work}/page.html#top`, "page.html"), `${saved}/page.html:12 and ${saved}/page.html#top`);
});

test("the mark does not break a link, a code span or JSON", () => {
  assert.equal(show(`[log](${work}/a (1).log) and \`${work}/b c.log\``), `[log](${work}/a (1).log) (not saved) and \`${work}/b c.log\` (not saved)`);
  assert.deepEqual(JSON.parse(show(JSON.stringify({ log: `${work}/a.log`, page: `${work}/p.html` }), "p.html")), { log: `${work}/a.log (not saved)`, page: `${saved}/p.html` });
});

test("the folder itself and folders inside it", () => {
  assert.equal(show(`In ${work}/ and ${work}/src/`, "src/a.ts"), `In ${saved}/ and ${saved}/src/`);
  assert.equal(show(`In ${work}.`), `In ${work} (not saved).`);
});

test("text without a work folder stays as it is", () => {
  const text = "See [docs](https://example.com/page.html), /tmp/page.html and `page.html`.\n";
  assert.equal(show(text, "page.html"), text);
});

test("the main result", () => {
  const apart = (prompt: string, answer: string, ...paths: string[]) => {
    const { main, extras, mainFrom } = tellMainApart({ files: paths.map((path) => ({ path, bytes: 1, sha256: "", picture: false })), skipped: [] }, prompt, answer, work);
    return { main, extras, mainFrom };
  };
  assert.deepEqual(apart("Write page.html", "I made notes.md", "notes.md", "page.html"), { main: ["page.html"], extras: ["notes.md"], mainFrom: "prompt" });
  assert.deepEqual(apart("Make a page", `Open ${work}/out/page.html`, "out/page.html", "page.html"), { main: ["out/page.html"], extras: ["page.html"], mainFrom: "answer" });
  assert.deepEqual(apart("Make a page", "Done", "page.html"), { main: ["page.html"], extras: [], mainFrom: "only file" });
  assert.deepEqual(apart("Make a page", "Done", "a.html", "b.html"), { main: undefined, extras: undefined, mainFrom: "unknown" });
  // One name, two files: naming it picks out neither.
  assert.deepEqual(apart("Write index.html", "Done", "a/index.html", "b/index.html").mainFrom, "unknown");
  assert.deepEqual(apart("Write index.html.bak or myindex.html", "Done", "index.html", "b.txt").mainFrom, "unknown");
  // `notes` is a word before it is a file.
  assert.deepEqual(apart("Keep notes", "Done", "notes", "b.txt").mainFrom, "unknown");
  assert.deepEqual(apart("Keep `notes`", "Done", "notes", "b.txt").main, ["notes"]);
});
