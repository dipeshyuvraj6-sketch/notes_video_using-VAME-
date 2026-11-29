"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const {
  TARGET_VIDEO_SECONDS,
  buildLessonPrompt,
  renderSceneMarkup,
  sceneTimeline,
  validateLesson,
  videoDurationForAudio,
} = require("../video-content");

const evidence = [
  "A virtual environment is an isolated Python environment for a project.",
  "Packages installed in one environment are separate from packages in another.",
  "Projects can require different versions of the same dependency.",
  "The environment can be activated before installing project packages.",
  "A requirements file records the packages used by a project.",
];
const pdfText = evidence.join(" ");
const narration = Array(80).fill("source").join(" ");

function validLesson() {
  return {
    sourceSufficient: true,
    title: "Project Environments",
    sections: evidence.map((sourceQuote, index) => ({
      heading: `Section ${index + 1}`,
      keyPoint: "The PDF describes an isolated project environment.",
      sourceQuote,
      narration,
    })),
  };
}

test("lesson prompt is document-led and requests a three-minute explanation", () => {
  const prompt = buildLessonPrompt(pdfText);
  assert.match(prompt, /three-minute spoken lesson/);
  assert.match(prompt, /Uploaded PDF text begins:/);
  assert.match(prompt, /sole source of facts/);
  assert.doesNotMatch(prompt, /C Pointers/);
});

test("lesson validation requires evidence quotes from the uploaded PDF", () => {
  const lesson = validLesson();
  assert.equal(validateLesson(lesson, pdfText).sections.length, 5);

  lesson.sections[0].sourceQuote = "This invented quote is not from the source document.";
  assert.throws(() => validateLesson(lesson, pdfText), /verifiable quote/);
});

test("insufficient source material is reported rather than padded with invented facts", () => {
  assert.throws(
    () => validateLesson({
      sourceSufficient: false,
      insufficientReason: "The PDF contains too little material.",
      sections: [],
    }, pdfText),
    (error) => error.statusCode === 422 && /does not contain enough/.test(error.message),
  );
});

test("short narration cannot pass the three-minute lesson contract", () => {
  const lesson = validLesson();
  lesson.sections.forEach((section) => { section.narration = "Only a few words."; });
  assert.throws(() => validateLesson(lesson, pdfText), /enough source-grounded narration/);
});

test("overlong narration is rejected as a model response error", () => {
  const lesson = validLesson();
  lesson.sections.forEach((section) => {
    section.narration = Array(105).fill("source").join(" ");
  });
  assert.throws(
    () => validateLesson(lesson, pdfText),
    (error) => error.statusCode === 502 && /more narration than/.test(error.message),
  );
});

test("video duration is at least three minutes and scene timing follows narration", () => {
  assert.equal(videoDurationForAudio(120), TARGET_VIDEO_SECONDS);
  assert.equal(videoDurationForAudio(181), 183);

  const sections = [
    { heading: "First", narration: "one two" },
    { heading: "Second", narration: "one two three four" },
  ];
  const timeline = sceneTimeline(sections, 100, 180);
  assert.equal(timeline[0].start, 0);
  assert.ok(Math.abs(timeline[0].duration - 100 / 3) < 1e-9);
  assert.ok(Math.abs(timeline[1].start - 100 / 3) < 1e-9);
  assert.ok(Math.abs(timeline[1].duration - (180 - 100 / 3)) < 1e-9);
});

test("scene markup escapes PDF content and the template has no fixed pointer lesson", () => {
  const markup = renderSceneMarkup([
    {
      heading: "<script>alert(1)</script>",
      keyPoint: "A source-grounded point.",
      sourceQuote: "The PDF says <unsafe> content.",
      narration: "one two",
    },
  ], 10, 180);
  assert.match(markup, /&lt;script&gt;/);
  assert.match(markup, /The PDF says &lt;unsafe&gt; content\./);
  assert.doesNotMatch(markup, /<script>/);

  const template = fs.readFileSync(path.join(__dirname, "..", "template.html"), "utf8");
  assert.match(template, /\{\{SCENES\}\}/);
  assert.doesNotMatch(template, /C pointer|pointers\.c|memory diagram/iu);
});
