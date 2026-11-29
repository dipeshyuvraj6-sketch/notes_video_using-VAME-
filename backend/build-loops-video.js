#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const PROJECT_DIR = __dirname;
const PROJECT_ROOT = path.dirname(PROJECT_DIR);
const VAWE_DIR = path.resolve(process.env.VAWE_DIR || path.join(PROJECT_DIR, "vawe"));
const FILM_DIR = path.join(VAWE_DIR, "films", "loops");
const PAGE_PATH = path.join(FILM_DIR, "page.html");
const AUDIO_PATH = path.join(FILM_DIR, "narration.mp3");
const TEMPLATE_PATH = path.join(PROJECT_DIR, "loops-template.html");
const VAWE_CLI = path.join(VAWE_DIR, "bin", "vawe");
const VIDEO_OUTPUT_DIR = path.join(PROJECT_DIR, "videos");
const VIDEO_OUTPUT_PATH = path.join(VIDEO_OUTPUT_DIR, "loops-draft.mp4");
const PYTHON_VENV = process.platform === "win32"
  ? path.join(PROJECT_ROOT, ".venv", "Scripts", "python.exe")
  : path.join(PROJECT_ROOT, ".venv", "bin", "python");
const PYTHON = process.env.PYTHON || (fs.existsSync(PYTHON_VENV)
  ? PYTHON_VENV
  : (process.platform === "win32" ? "python" : "python3"));
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";
const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const VIDEO_DURATION_SECONDS = 12;
const TARGET_AUDIO_DURATION_SECONDS = VIDEO_DURATION_SECONDS - 2;
const NARRATION =
  "In C, a for loop is used to repeat a block of code a specific number of times. " +
  "It takes three arguments: initialization, condition, and increment.";

function runCommand(command, args, { cwd, inherit = false } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    windowsHide: true,
    encoding: "utf8",
    stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const detail = result.stderr?.trim() || result.stdout?.trim();
    throw new Error(
      `${command} exited with ${result.signal ? `signal ${result.signal}` : `status ${result.status}`}` +
      (detail ? `: ${detail}` : ""),
    );
  }
  return result.stdout || "";
}

function probeDuration(filePath) {
  const output = execFileSync(FFPROBE, [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1",
    filePath,
  ], { encoding: "utf8" }).trim();
  const duration = Number(output);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`ffprobe returned an invalid duration for ${filePath}: ${output}`);
  }
  return duration;
}

function renderWithSourceApi(pagePath, outputPath) {
  const rendererPath = path.join(VAWE_DIR, "harness", "media", "render-page.mjs");
  if (!fs.existsSync(rendererPath)) {
    throw new Error(`Vawe renderer not found at ${rendererPath}.`);
  }

  const rendererUrl = pathToFileURL(rendererPath).href;
  const source = `import(${JSON.stringify(rendererUrl)})
    .then(async ({ renderPage }) => {
      await renderPage(${JSON.stringify(pagePath)}, ${JSON.stringify(outputPath)}, {
        progress: true,
      });
    })
    .catch((error) => {
      console.error(error.stack || error);
      process.exitCode = 1;
    });`;
  runCommand(process.execPath, ["--input-type=module", "-e", source], {
    cwd: VAWE_DIR,
    inherit: true,
  });
}

function main() {
  if (!fs.existsSync(VAWE_CLI)) {
    throw new Error(`Vawe CLI not found at ${VAWE_CLI}. Set VAWE_DIR to the Vawe checkout.`);
  }
  if (!fs.existsSync(TEMPLATE_PATH)) {
    throw new Error(`HTML template not found at ${TEMPLATE_PATH}.`);
  }

  execFileSync(FFPROBE, ["-version"], { stdio: "ignore" });
  fs.mkdirSync(FILM_DIR, { recursive: true });
  fs.mkdirSync(VIDEO_OUTPUT_DIR, { recursive: true });

  const pythonSource = [
    "import sys",
    "from gtts import gTTS",
    "gTTS(text=sys.argv[1], lang='en', timeout=(5, 20)).save(sys.argv[2])",
  ].join("\n");
  runCommand(PYTHON, ["-c", pythonSource, NARRATION, AUDIO_PATH], {
    cwd: PROJECT_DIR,
  });

  let audioStat = fs.statSync(AUDIO_PATH);
  if (audioStat.size === 0) {
    throw new Error(`gTTS created an empty narration file at ${AUDIO_PATH}.`);
  }
  let audioDuration = probeDuration(AUDIO_PATH);
  if (audioDuration > TARGET_AUDIO_DURATION_SECONDS) {
    const tempo = audioDuration / TARGET_AUDIO_DURATION_SECONDS;
    if (tempo > 2) {
      throw new Error(
        `Narration is ${audioDuration.toFixed(3)}s long; it cannot be sped up enough ` +
        `to fit in ${TARGET_AUDIO_DURATION_SECONDS}s without excessive acceleration.`,
      );
    }

    const adjustedAudioPath = path.join(FILM_DIR, `narration-adjusted-${process.pid}.mp3`);
    try {
      runCommand(FFMPEG, [
        "-hide_banner",
        "-loglevel", "error",
        "-y",
        "-i", AUDIO_PATH,
        "-filter:a", `atempo=${tempo.toFixed(6)}`,
        "-vn",
        adjustedAudioPath,
      ], { cwd: PROJECT_DIR });
      fs.copyFileSync(adjustedAudioPath, AUDIO_PATH);
    } finally {
      fs.rmSync(adjustedAudioPath, { force: true });
    }

    audioStat = fs.statSync(AUDIO_PATH);
    audioDuration = probeDuration(AUDIO_PATH);
  }
  if (audioStat.size === 0 || audioDuration > TARGET_AUDIO_DURATION_SECONDS + 0.05) {
    throw new Error(
      `Narration is ${audioDuration.toFixed(3)}s after processing; expected at most ` +
      `${TARGET_AUDIO_DURATION_SECONDS}s to preserve the two-second video outro.`,
    );
  }
  console.log(
    `Narration: ${audioDuration.toFixed(3)}s; ` +
    `${(VIDEO_DURATION_SECONDS - audioDuration).toFixed(3)}s of remaining video time.`,
  );

  fs.writeFileSync(PAGE_PATH, fs.readFileSync(TEMPLATE_PATH, "utf8"), "utf8");
  console.log(`Page: ${PAGE_PATH}`);

  const relativePage = path.relative(VAWE_DIR, PAGE_PATH);
  const previousVideo = fs.existsSync(VIDEO_OUTPUT_PATH)
    ? fs.statSync(VIDEO_OUTPUT_PATH)
    : null;
  runCommand(process.execPath, [
    VAWE_CLI,
    "dev",
    relativePage,
    "--out",
    VIDEO_OUTPUT_PATH,
    "--no-judge",
  ], { cwd: VAWE_DIR, inherit: true });

  let videoStat = fs.existsSync(VIDEO_OUTPUT_PATH)
    ? fs.statSync(VIDEO_OUTPUT_PATH)
    : null;
  const cliProducedFreshVideo = videoStat?.size > 0 &&
    (previousVideo ? videoStat.mtimeMs !== previousVideo.mtimeMs : true);
  if (!cliProducedFreshVideo) {
    console.warn("Vawe CLI did not write a fresh MP4; retrying with Vawe's source renderer.");
    renderWithSourceApi(PAGE_PATH, VIDEO_OUTPUT_PATH);
    videoStat = fs.existsSync(VIDEO_OUTPUT_PATH)
      ? fs.statSync(VIDEO_OUTPUT_PATH)
      : null;
  }

  if (!videoStat || !videoStat.isFile() || videoStat.size === 0) {
    throw new Error(`Vawe did not create an MP4 at ${VIDEO_OUTPUT_PATH}.`);
  }
  const videoDuration = probeDuration(VIDEO_OUTPUT_PATH);
  if (Math.abs(videoDuration - VIDEO_DURATION_SECONDS) > 0.1) {
    throw new Error(
      `Rendered video is ${videoDuration.toFixed(3)}s; expected ` +
      `${VIDEO_DURATION_SECONDS}s.`,
    );
  }

  console.log(`Video output: ${VIDEO_OUTPUT_PATH}`);
  console.log("To download: run `npm start` in another terminal, then open http://localhost:3000/download/loops");
}

try {
  main();
} catch (error) {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
}
