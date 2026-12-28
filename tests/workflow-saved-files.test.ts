import assert from "node:assert/strict";
import { test } from "node:test";
import { fileLines, filesNote, tellMainApart, withSavedPaths } from "../src/workflow/saved-files.ts";

const work = "/private/var/folders/aa/T/ach-prompt-1", saved = "/runs/one/files";
const place = (...paths: string[]) => ({ folder: work, ...(paths.length ? { saved } : {}), files: new Map(paths.map((path) => [path, `${saved}/${path}`])) });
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
  assert.deepEqual(apart("Write a Makefile", "Done", "Makefile", "helper.sh").main, ["Makefile"]);
  // An answer names its notes too.
  assert.deepEqual(apart("Make a page", "Made page.html, and notes.txt beside it", "notes.txt", "page.html"), { main: ["page.html"], extras: ["notes.txt"], mainFrom: "answer" });
  assert.deepEqual(apart("Make pages", "Made a.html, b.html and notes.txt", "a.html", "b.html", "notes.txt").main, ["a.html", "b.html"]);
  assert.deepEqual(apart("Make a page", "Done"), { main: undefined, extras: undefined, mainFrom: "none" });
});

test("a result that was left out is not replaced by another file", () => {
  const files = [{ path: "notes.txt", bytes: 1, sha256: "", picture: false }], skipped = [{ path: "movie.mp4", reason: "over 20 MB" }];
  for (const [prompt, answer] of [["Make movie.mp4", "Done"], ["Make a movie", "See movie.mp4"], ["Make a movie", "Done"]] as const) {
    const told = tellMainApart({ files, skipped }, prompt, answer, work);
    assert.equal(told.mainFrom, "unknown");
    assert.equal(told.main, undefined);
    assert.match(fileLines(told, saved).join("\n"), /not clear, 1 file[^]*notes\.txt\nnot saved: movie\.mp4 \(over 20 MB\)/);
    assert.match(filesNote(told, saved), /not clear[^]*notes\.txt[^]*Not saved:\n\n- movie\.mp4/);
  }
});

test("hundreds of files do not flood the log, and the answer still lists them", () => {
  const told = tellMainApart({ files: Array.from({ length: 300 }, (_, i) => ({ path: `f${i}.txt`, bytes: 1, sha256: "", picture: false })), skipped: [] }, "x", "y", work);
  assert.ok(fileLines(told, saved).length < 15);
  assert.match(fileLines(told, saved).join("\n"), /and 290 more/);
  assert.equal(filesNote(told, saved).match(/^- /gm)!.length, 300);
});

test("a path that was not saved never becomes a saved path", () => {
  assert.equal(show(`${work}/\u65e5\u672c.html`, "page.html"), `${work}/\u65e5\u672c.html (not saved)`);
  assert.equal(show(`${work}/app/[id]/big.bin`, "app/a.txt"), `${work}/app/[id]/big.bin (not saved)`);
  assert.equal(withSavedPaths(`${work}/Final report.mp4`, [{ ...place("Final/a.txt"), skipped: ["Final report.mp4"] }]).startsWith(work), true);
});

test("other ways to write a saved path", () => {
  assert.equal(show(`${work}/page.html... done`, "page.html"), `${saved}/page.html... done`);
  assert.equal(show(`${work}//page.html, ${work}/sub/../page.html`, "page.html"), `${saved}/page.html, ${saved}/page.html`);
  assert.equal(show(`open ${work}/my\\ page.html now`, "my page.html"), `open ${saved}/my\\ page.html now`);
  assert.equal(show(`${work}/page.html\u4e2d`, "page.html"), `${saved}/page.html\u4e2d`);
});

test("code that looks like a link is left alone", () => {
  const code = "Use `cb[0](data)`:\n\n```js\nhandlers[key](index); fns[i](./x)\n```\n";
  assert.equal(show(code, "data", "index"), code);
  assert.equal(show(`${code}[d](data)`, "data"), `${code}[d](${saved}/data)`);
  assert.equal(show("```sh\nopen " + work + "/p.html\n```", "p.html"), "```sh\nopen " + saved + "/p.html\n```");
});

test("JSON inside JSON stays valid", () => {
  const twice = JSON.stringify({ p: `Look at "${work}/miss" and "${work}/p.html"\nok` });
  assert.deepEqual(JSON.parse(show(twice, "p.html")), { p: `Look at "${work}/miss (not saved)" and "${saved}/p.html"\nok` });
});

test("a long line does not take long", () => {
  const started = Date.now();
  show("[a](./zz ".repeat(20_000), "page.html");
  tellMainApart({ files: Array.from({ length: 1000 }, (_, i) => ({ path: `file${i}.txt`, bytes: 1, sha256: "", picture: false })), skipped: [] }, "x", "file file1 file2 ".repeat(20_000), work);
  assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
});

test("a path that leaves the folder is not a saved path", () => {
  for (const [path, file] of [["../other/x.html", "page.html"], ["..hidden", "page.html"], ["out/../missing.html", "out/a.txt"], ["sub/../../page.html", "page.html"]] as const) {
    assert.equal(show(`See ${work}/${path} now`, file), `See ${work}/${path} (not saved) now`);
  }
});

test("a file that was left out is marked after its whole name", () => {
  const place1 = { ...place("Final/a.txt"), skipped: ["Final report.mp4", "movie.mp4"] };
  assert.equal(withSavedPaths(`${work}/Final report.mp4 and [m](movie.mp4)`, [place1]), `${work}/Final report.mp4 (not saved) and [m](movie.mp4) (not saved)`);
  assert.ok(!show(`${work}/Final plan.html`, "Final/a.txt").includes(saved));
  assert.equal(show(`${work}/Final is the folder. Next`, "Final/a.txt"), `${saved}/Final is the folder. Next`);
});

test("links still work after a code block in a list and after inline code", () => {
  for (const before of ["- ```js\n  x\n  ```\n", "```ls``` then\n", "1. ~~~\n   x\n   ~~~\n"]) {
    assert.equal(show(`${before}[p](./my%20page.html) [m](./miss.html)`, "my page.html"), `${before}[p](${saved}/my%20page.html) [m](./miss.html) (not saved)`);
  }
});

test("a folder before any punctuation", () => {
  assert.equal(show(`${work}/\u3002 ${work}/out/\u3001 ${work}/\u2014 ${work}/{a,b}.html`, "out/a.txt"), `${saved}/\u3002 ${saved}/out/\u3001 ${saved}/\u2014 ${saved}/{a,b}.html`);
});

test("a line number after an odd spelling", () => {
  assert.equal(show(`${work}//page.html:12 ok`, "page.html"), `${saved}/page.html:12 ok`);
});

test("what a tool left behind does not hide the main result", () => {
  const files = ["chart.png", "draw.py"].map((path) => ({ path, bytes: 1, sha256: "", picture: false })), skipped = [{ path: ".venv/bin/python", reason: "symbolic link" }];
  assert.deepEqual(tellMainApart({ files, skipped }, "Draw a chart with `python`", "Made chart.png", work).main, ["chart.png"]);
  assert.deepEqual(tellMainApart({ files: files.slice(0, 1), skipped }, "Draw", "Done", work).mainFrom, "only file");
  assert.deepEqual(tellMainApart({ files: ["a.PNG", "b.png"].map((path) => ({ ...files[0]!, path })), skipped: [] }, "Draw", "a.PNG and b.png", work).main, ["a.PNG", "b.png"]);
});

test("a saved folder in a sentence that also names a file or a number", () => {
  for (const after of [" and index.html is the start", " in 2.5 s", ", then e.g. more", " e.g. more", " (index.html)"]) {
    assert.equal(show(`Built ${work}/out${after}`, "out/index.html"), `Built ${saved}/out${after}`);
  }
});

test("a name that starts with a symbol is not the saved folder", () => {
  for (const name of ["\u3010final\u3011.mp4", "out/\u300c\u56f3\u300d.png", "~tmp.txt", "{id}/big.bin", "!notes.txt", "\u2014draft.txt", "/../a.txt"]) {
    assert.equal(show(`See ${work}/${name} now`, "a.txt", "out/a.txt"), `See ${work}/${name} (not saved) now`);
    if (!name.includes("..")) assert.equal(show(`See ${work}/${name} now`, name), `See ${saved}/${name} now`);
  }
  assert.equal(show(`[a](${work}/\u3010final\u3011 v.html)`, "\u3010final\u3011 v.html"), `[a](${encodeURI(`${saved}/\u3010final\u3011 v.html`)})`);
  assert.equal(show(`${work}/! ${work}/*.txt ~~${work}/~~`, "a.txt"), `${saved}/! ${saved}/*.txt ~~${saved}/~~`);
});

test("an odd spelling of a name with # or ?", () => {
  assert.equal(show(`open ${work}/my\\ chart\\ #2.html`, "my chart #2.html"), `open ${saved}/my\\ chart\\ #2.html`);
  assert.equal(show(`open ${work}//c#notes.md`, "c#notes.md"), `open ${saved}/c#notes.md`);
  assert.equal(show(`open ${work}//page.html#top`, "page.html"), `open ${saved}/page.html#top`);
});

test("a list line in a code block does not close it", () => {
  const block = "```md\n- ```\n[a](page.html)\n```\n";
  assert.equal(show(`${block}[p](page.html)`, "page.html"), `${block}[p](${saved}/page.html)`);
});

test("a link the model left behind does not hide the main result", () => {
  const files = [{ path: "chart.png", bytes: 1, sha256: "", picture: false }];
  const left = (path: string) => ({ files, skipped: [{ path, reason: "symbolic link" }] });
  assert.deepEqual(tellMainApart(left("env/bin/python"), "Draw with `python`", "Made chart.png", work).main, ["chart.png"]);
  assert.equal(tellMainApart(left("latest.png"), "Draw", "Done", work).mainFrom, "only file");
  assert.equal(tellMainApart(left("latest.png"), "Make `latest.png`", "Done", work).mainFrom, "unknown");
});

test("a dash, bracket or quote right after a saved folder", () => {
  for (const after of ["\u2014open index.html", "\u2013open it", "\uff08\u51713\uff09", "\u300cx\u300d", "\u201cx\u201d"]) {
    assert.equal(show(`In ${work}/out/${after}`, "out/a.txt"), `In ${saved}/out/${after}`);
  }
});

test("a path in italics or struck through, and an escaped folder", () => {
  for (const mark of ["_", "__", "~~"]) for (const path of ["out/a.txt", "out"]) {
    assert.equal(show(`${mark}${work}/${path}${mark}, ok`, "out/a.txt"), `${mark}${saved}/${path}${mark}, ok`);
  }
  assert.ok(show(`${work}/out/a.txt_old`, "out/a.txt").endsWith("a.txt_old (not saved)"));
  assert.equal(show(`cd ${work}/My\\ Folder/ && ls ${work}//out/`, "My Folder/a.txt", "out/b.txt"), `cd ${saved}/My\\ Folder/ && ls ${saved}/out/`);
  assert.ok(!show(`${work}/data (2).csv`, "data/a.txt").includes(saved));
});
