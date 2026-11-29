#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const PROJECT_DIR = __dirname;
const VIDEO_OUTPUT_DIR = path.join(PROJECT_DIR, "videos");
const DEFAULT_TEXT =
  "Photosynthesis is the process by which plants convert light into energy.";

function usage() {
  console.log(`Usage:
  node generate-video.js [text]
  node generate-video.js --file <input.txt> [--name <film-name>] [--aspect 16:9|9:16]

Options:
  -f, --file     Read the text from a UTF-8 text file
  -n, --name     Output film name (default: text-video)
  -a, --aspect   Video aspect ratio (default: 16:9)
      --vawe-dir Use a Vawe source checkout instead of npx
  -h, --help     Show this help

Alternatively, set VAWE_DIR to the path of a Vawe source checkout.`);
}

function parseArgs(args) {
  const options = { name: "text-video", aspect: "16:9", text: [] };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const nextValue = () => {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for ${arg}.`);
      }
      i += 1;
      return value;
    };

    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--file" || arg === "-f") {
      options.file = nextValue();
    } else if (arg === "--name" || arg === "-n") {
      options.name = nextValue();
    } else if (arg === "--aspect" || arg === "-a") {
      options.aspect = nextValue();
    } else if (arg === "--vawe-dir") {
      options.vaweDir = nextValue();
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      options.text.push(arg);
    }
  }

  if (options.file && options.text.length > 0) {
    throw new Error("Provide either input text or --file, not both.");
  }
  if (options.aspect !== "16:9" && options.aspect !== "9:16") {
    throw new Error("Aspect must be 16:9 or 9:16.");
  }

  return options;
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (character) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character];
  });
}

function filmName(value) {
  const slug = value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) {
    throw new Error("Film name must contain at least one letter or number.");
  }
  return slug;
}

function durationFor(text) {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(5, Math.ceil(words / 2.5) + 2);
}

function createPage(text, aspect, duration) {
  return `<!doctype html>
<html lang="en" data-aspect="${aspect}">
<head>
  <meta charset="utf-8">
  <meta name="duration" content="${duration}">
  <meta name="message" content="${escapeHtml(text)}">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Text video</title>
  <style>
    * { box-sizing: border-box; }
    html, body { width: 100%; height: 100%; margin: 0; }
    body {
      display: grid;
      place-items: center;
      padding: 8%;
      overflow: hidden;
      background: #0f1115;
      color: #fff;
      font-family: Arial, Helvetica, sans-serif;
    }
    p {
      max-width: 100%;
      margin: 0;
      font-size: clamp(2rem, 6vw, 5rem);
      font-weight: 700;
      line-height: 1.15;
      text-align: center;
      overflow-wrap: anywhere;
      animation: rise 0.8s ease-out 0.25s both;
    }
    @keyframes rise {
      from { opacity: 0; transform: translateY(36px); }
      to { opacity: 1; transform: translateY(0); }
    }
  </style>
</head>
<body>
  <p data-world="text">${escapeHtml(text)}</p>
</body>
</html>
`;
}

function runVawe(pagePath, vaweDir, workingDir) {
  const relativePage = path.relative(workingDir, pagePath);
  let command;
  let args;
  let shell = false;

  if (vaweDir) {
    const cliPath = path.join(path.resolve(process.cwd(), vaweDir), "bin", "vawe");
    if (!fs.existsSync(cliPath)) {
      throw new Error(`Vawe CLI not found at ${cliPath}`);
    }
    command = process.execPath;
    args = [cliPath, "dev", relativePage];
  } else {
    command = process.platform === "win32" ? "npx.cmd" : "npx";
    args = ["vawe", "dev", relativePage];
    shell = process.platform === "win32";
  }

  const result = spawnSync(command, args, {
    cwd: workingDir,
    stdio: "inherit",
    shell,
  });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exitCode = result.status || 1;
    return false;
  }
  return true;
}

function renderWithVaweSource(pagePath, videoPath, vaweDir) {
  const rendererPath = path.join(vaweDir, "harness", "media", "render-page.mjs");
  if (!fs.existsSync(rendererPath)) {
    throw new Error(`Vawe renderer not found at ${rendererPath}`);
  }

  const rendererUrl = pathToFileURL(rendererPath).href;
  const renderScript = `import(${JSON.stringify(rendererUrl)})
    .then(async ({ renderPage }) => {
      await renderPage(${JSON.stringify(pagePath)}, ${JSON.stringify(videoPath)}, {
        audio: false,
        progress: true,
      });
    })
    .catch((error) => {
      console.error(error.stack || error);
      process.exitCode = 1;
    });`;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", renderScript],
    { cwd: vaweDir, stdio: "inherit" },
  );

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`Vawe renderer exited with status ${result.status}.`);
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return;
  }

  const text = options.file
    ? fs.readFileSync(path.resolve(process.cwd(), options.file), "utf8").trim()
    : options.text.join(" ").trim() || DEFAULT_TEXT;
  if (!text) {
    throw new Error("Input text is empty.");
  }

  const name = filmName(options.name);
  const vaweDir = options.vaweDir || process.env.VAWE_DIR;
  const workingDir = vaweDir
    ? path.resolve(process.cwd(), vaweDir)
    : PROJECT_DIR;
  const pagePath = path.join(workingDir, "films", name, "page.html");
  fs.mkdirSync(path.dirname(pagePath), { recursive: true });
  fs.writeFileSync(
    pagePath,
    createPage(text, options.aspect, durationFor(text)),
    "utf8",
  );
  console.log(`Generated ${path.relative(workingDir, pagePath)}`);

  const vaweOutputPath = path.join(workingDir, "out", `${name}-draft.mp4`);
  const videoPath = path.join(VIDEO_OUTPUT_DIR, `${name}-draft.mp4`);
  fs.mkdirSync(VIDEO_OUTPUT_DIR, { recursive: true });
  const previousVideo = fs.existsSync(vaweOutputPath)
    ? fs.statSync(vaweOutputPath)
    : null;
  const renderStartedAt = Date.now();
  if (!runVawe(pagePath, vaweDir, workingDir)) {
    return;
  }

  let vaweVideoStat = fs.existsSync(vaweOutputPath)
    ? fs.statSync(vaweOutputPath)
    : null;
  const cliProducedVideo =
    vaweVideoStat &&
    vaweVideoStat.size > 0 &&
    (previousVideo
      ? vaweVideoStat.mtimeMs !== previousVideo.mtimeMs
      : vaweVideoStat.mtimeMs >= renderStartedAt);

  if (cliProducedVideo) {
    fs.copyFileSync(vaweOutputPath, videoPath);
  } else if (vaweDir) {
    console.error(
      "Vawe CLI did not write a fresh MP4; rendering with the Vawe source renderer.",
    );
    renderWithVaweSource(pagePath, videoPath, workingDir);
  }

  const videoStat = fs.existsSync(videoPath) ? fs.statSync(videoPath) : null;
  if (!videoStat || videoStat.size === 0) {
    throw new Error(`Vawe returned success but did not create the draft MP4 at ${videoPath}.`);
  }
  console.log(`Video output: ${videoPath}`);
}

try {
  main();
} catch (error) {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
}
