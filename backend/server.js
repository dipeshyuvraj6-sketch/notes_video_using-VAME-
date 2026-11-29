"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const express = require("express");
const multer = require("multer");
const OpenAI = require("openai");
const { PDFParse } = require("pdf-parse");
const {
  buildLessonPrompt,
  escapeHtml,
  renderSceneMarkup,
  validateLesson,
  videoDurationForAudio,
} = require("./video-content");

const BACKEND_DIR = __dirname;
const PROJECT_DIR = path.dirname(BACKEND_DIR);
const VIDEO_OUTPUT_DIR = path.join(BACKEND_DIR, "videos");
const UPLOAD_DIR = path.join(BACKEND_DIR, "uploads");
const AUDIO_OUTPUT_DIR = path.join(PROJECT_DIR, "audio_created");
const FRONTEND_DIR = path.join(PROJECT_DIR, "frontend");
const TEMPLATE_PATH = path.join(BACKEND_DIR, "template.html");
const PORT = Number(process.env.PORT || 3001);
const MAX_PDF_BYTES = 20 * 1024 * 1024;
const MAX_PDF_TEXT_CHARS = 50000;
const KOKORO_SPEECH_SPEED = 0.9;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.6-flash";
const GEMINI_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS || 180000);
const KOKORO_MODEL = process.env.KOKORO_MODEL || "kokoro";
const KOKORO_VOICE = process.env.KOKORO_VOICE || "af_sarah";
const FRONTEND_ORIGINS = new Set(
  (process.env.FRONTEND_ORIGINS || "").split(",").map((origin) => origin.trim()).filter(Boolean),
);
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";
const VAWE_DIR = path.resolve(process.env.VAWE_DIR || path.join(BACKEND_DIR, "vawe"));
const VAWE_CLI = path.join(VAWE_DIR, "bin", "vawe");
const VAWE_RENDERER = path.join(VAWE_DIR, "harness", "media", "render-page.mjs");
const VAWE_OUTPUT_DIR = path.join(VAWE_DIR, "out");
const kokoro = new OpenAI({
  apiKey: process.env.KOKORO_API_KEY || "not-needed",
  baseURL: process.env.KOKORO_BASE_URL || "http://127.0.0.1:3000/api/v1",
  timeout: Number(process.env.KOKORO_TIMEOUT_MS || 180000),
});

function httpError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function runCommand(command, args, { cwd, inherit = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";

    if (!inherit) {
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
    }

    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code !== 0) {
        const detail = stderr.trim();
        reject(new Error(
          `${command} exited with ${signal ? `signal ${signal}` : `status ${code}`}` +
          (detail ? `: ${detail}` : ""),
        ));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function extractPdfText(buffer) {
  let result;
  let parser;
  try {
    parser = new PDFParse({ data: buffer });
    result = await parser.getText();
  } catch (error) {
    throw httpError(`Could not parse the uploaded PDF: ${error.message}`, 422);
  } finally {
    if (parser) {
      await parser.destroy();
    }
  }

  const text = result.text.trim();
  if (!text) {
    throw httpError("The PDF contains no extractable text.", 422);
  }
  return text.slice(0, MAX_PDF_TEXT_CHARS);
}

async function requestGemini(pdfText) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw httpError("GEMINI_API_KEY is not set on the server.", 500);
  }

  const requestStartedAt = Date.now();
  let response;
  try {
    response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: buildLessonPrompt(pdfText) }] }],
          generationConfig: {
            responseMimeType: "application/json",
            responseSchema: {
              type: "OBJECT",
              properties: {
                title: { type: "STRING" },
                sourceSufficient: { type: "BOOLEAN" },
                insufficientReason: { type: "STRING" },
                sections: {
                  type: "ARRAY",
                  items: {
                    type: "OBJECT",
                    properties: {
                      heading: { type: "STRING" },
                      keyPoint: { type: "STRING" },
                      sourceQuote: { type: "STRING" },
                      narration: { type: "STRING" },
                    },
                    required: ["heading", "keyPoint", "sourceQuote", "narration"],
                  },
                },
              },
              required: ["title", "sourceSufficient", "insufficientReason", "sections"],
            },
          },
        }),
        signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
      },
    );
  } catch (error) {
    const errorName = error instanceof Error ? error.name : "UnknownError";
    const errorMessage = error instanceof Error ? error.message : String(error);
    const errorCode = error instanceof Error ? error.cause?.code || error.code || null : null;
    const safeErrorMessage = errorMessage.replaceAll(apiKey, "[REDACTED]");
    console.error("Gemini generation request failed", {
      model: GEMINI_MODEL,
      durationMs: Date.now() - requestStartedAt,
      timeoutMs: GEMINI_TIMEOUT_MS,
      errorName,
      errorCode,
      errorMessage: safeErrorMessage,
    });
    throw httpError(`Gemini request failed: ${safeErrorMessage}`, 502);
  }

  if (!response.ok) {
    const responseText = await response.text();
    let providerError = {};
    try {
      const responseBody = JSON.parse(responseText);
      providerError = responseBody && responseBody.error !== null &&
        typeof responseBody.error === "object"
        ? responseBody.error
        : {};
    } catch {
      // Some gateways return a non-JSON error body.
    }

    const providerStatus = typeof providerError.status === "string"
      ? providerError.status
      : null;
    const providerMessage = typeof providerError.message === "string"
      ? providerError.message.replaceAll(apiKey, "[REDACTED]").slice(0, 1000)
      : "Gemini did not provide a structured error message.";
    const requestId = response.headers.get("x-goog-request-id")
      || response.headers.get("x-request-id");
    const retryAfter = response.headers.get("retry-after");

    console.error("Gemini API returned an error", {
      httpStatus: response.status,
      providerStatus,
      providerCode: Number.isInteger(providerError.code) ? providerError.code : null,
      providerMessage,
      requestId,
      retryAfter,
      durationMs: Date.now() - requestStartedAt,
    });
    throw httpError(
      `Gemini returned HTTP ${response.status}` +
        (providerStatus ? ` (${providerStatus})` : "") +
        `: ${providerMessage}`,
      502,
    );
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw httpError("Gemini returned an invalid response.", 502);
  }
  const responseText = payload.candidates?.[0]?.content?.parts
    ?.map((part) => part.text || "")
    .join("")
    .trim();
  if (!responseText) {
    throw httpError("Gemini returned an empty response.", 502);
  }

  let result;
  try {
    result = JSON.parse(responseText);
  } catch {
    throw httpError("Gemini did not return valid JSON.", 502);
  }

  return validateLesson(result, pdfText);
}

async function generateNarrationMp3(narration, audioPath) {
  const speech = await kokoro.audio.speech.create({
    model: KOKORO_MODEL,
    voice: KOKORO_VOICE,
    input: narration,
    speed: KOKORO_SPEECH_SPEED,
    response_format: "mp3",
  });
  const audio = Buffer.from(await speech.arrayBuffer());
  await fsp.mkdir(path.dirname(audioPath), { recursive: true });
  await fsp.writeFile(audioPath, audio);

  const stat = await fsp.stat(audioPath);
  if (stat.size === 0) {
    throw new Error("Kokoro created an empty audio file.");
  }
}

async function probeAudioDuration(audioPath) {
  const { stdout } = await runCommand(FFPROBE, [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1",
    audioPath,
  ]);
  const duration = Number(stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`ffprobe returned an invalid duration: ${stdout.trim()}`);
  }
  return duration;
}

function formatSeconds(seconds) {
  return Number(seconds.toFixed(3)).toString();
}

async function writePage({ filmDir, title, sections, audioDuration, duration, audioSrc }) {
  const template = await fsp.readFile(TEMPLATE_PATH, "utf8");
  const sceneMarkup = renderSceneMarkup(sections, audioDuration, duration);
  const replacements = {
    TITLE: escapeHtml(title),
    VIDEO_DURATION: formatSeconds(duration),
    SCENES: sceneMarkup,
    AUDIO_SRC: escapeHtml(audioSrc),
  };
  const page = template.replace(/\{\{([A-Z_]+)\}\}/g, (match, key) => {
    if (!Object.hasOwn(replacements, key)) {
      throw new Error(`Unknown template placeholder: ${match}`);
    }
    return replacements[key];
  });

  if (/\{\{[A-Z_]+\}\}/.test(page)) {
    throw new Error("Unfilled placeholder remains in template.html.");
  }
  const pagePath = path.join(filmDir, "page.html");
  await fsp.writeFile(pagePath, page, "utf8");
  return pagePath;
}

async function renderWithSourceApi(pagePath, outputPath) {
  if (!fs.existsSync(VAWE_RENDERER)) {
    throw new Error(`Vawe renderer not found at ${VAWE_RENDERER}`);
  }

  const rendererUrl = pathToFileURL(VAWE_RENDERER).href;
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
  await runCommand(process.execPath, ["--input-type=module", "-e", source], {
    cwd: VAWE_DIR,
    inherit: true,
  });
}

async function renderWithVawe(pagePath, videoId) {
  if (!fs.existsSync(VAWE_CLI)) {
    throw new Error(`Vawe CLI not found at ${VAWE_CLI}. Set VAWE_DIR to the Vawe checkout.`);
  }

  const relativePage = path.relative(VAWE_DIR, pagePath);
  await fsp.mkdir(VAWE_OUTPUT_DIR, { recursive: true });
  const outputPath = path.join(VAWE_OUTPUT_DIR, `${videoId}-draft.mp4`);
  const previous = fs.existsSync(outputPath) ? await fsp.stat(outputPath) : null;

  await runCommand(process.execPath, [
    VAWE_CLI,
    "dev",
    relativePage,
    "--out",
    outputPath,
    "--no-judge",
  ], { cwd: VAWE_DIR, inherit: true });

  let outputStat = fs.existsSync(outputPath) ? await fsp.stat(outputPath) : null;
  const cliProducedOutput = outputStat?.size > 0 &&
    (previous ? outputStat.mtimeMs !== previous.mtimeMs : true);

  if (!cliProducedOutput) {
    console.warn("Vawe CLI did not write a fresh MP4; retrying with Vawe's source renderer.");
    await renderWithSourceApi(pagePath, outputPath);
    outputStat = fs.existsSync(outputPath) ? await fsp.stat(outputPath) : null;
  }

  if (!outputStat || outputStat.size === 0) {
    throw new Error(`Vawe did not create an MP4 at ${outputPath}`);
  }
  return outputPath;
}

function validVideoId(value) {
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
}

const app = express();
const generatingVideos = new Set();
const upload = multer({
  storage: multer.diskStorage({
    destination(_req, _file, callback) {
      fs.mkdir(UPLOAD_DIR, { recursive: true }, (error) => callback(error, UPLOAD_DIR));
    },
    filename(_req, _file, callback) {
      callback(null, `${crypto.randomUUID()}.pdf`);
    },
  }),
  limits: { fileSize: MAX_PDF_BYTES, files: 1 },
  fileFilter(_req, file, callback) {
    if (file.mimetype !== "application/pdf" && path.extname(file.originalname).toLowerCase() !== ".pdf") {
      callback(httpError("Upload a PDF file in the 'pdf' field.", 400));
      return;
    }
    callback(null, true);
  },
});

app.use((req, res, next) => {
  const origin = req.get("origin");
  if (origin && FRONTEND_ORIGINS.size > 0) {
    if (!FRONTEND_ORIGINS.has(origin)) {
      res.status(403).json({ error: "This frontend origin is not allowed." });
      return;
    }

    res.vary("Origin");
    res.set("Access-Control-Allow-Origin", origin);
    res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");
  }

  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});
app.use(express.static(FRONTEND_DIR));
app.use("/videos", express.static(VIDEO_OUTPUT_DIR));

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/download/:videoId", (req, res, next) => {
  const { videoId } = req.params;
  if (!validVideoId(videoId)) {
    res.status(400).json({ error: "Invalid videoId." });
    return;
  }

  const videoPaths = [
    path.join(VIDEO_OUTPUT_DIR, `${videoId}.mp4`),
    path.join(VIDEO_OUTPUT_DIR, `${videoId}-draft.mp4`),
    path.join(VAWE_OUTPUT_DIR, `${videoId}-draft.mp4`),
  ];
  let videoPath;
  for (const candidate of videoPaths) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile() && stat.size > 0) {
        videoPath = candidate;
        break;
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        next(error);
        return;
      }
    }
  }
  if (!videoPath) {
    res.status(404).json({ error: "Generated video not found." });
    return;
  }

  res.download(videoPath, `${videoId}-draft.mp4`, (error) => {
    if (error?.code === "ENOENT" && !res.headersSent) {
      res.status(404).json({ error: "Generated video not found." });
      return;
    }
    if (error) {
      next(error);
    }
  });
});

app.post(["/api/generate", "/generate"], upload.single("pdf"), async (req, res, next) => {
  const videoId = "final-video";
  if (generatingVideos.has(videoId)) {
    if (req.file?.path) {
      await fsp.rm(req.file.path, { force: true });
    }
    res.status(409).json({ error: "A video is already being generated." });
    return;
  }

  generatingVideos.add(videoId);
  try {
    if (!req.file) {
      throw httpError("Upload a PDF file in the 'pdf' field.", 400);
    }
    const pdfBuffer = await fsp.readFile(req.file.path);
    if (pdfBuffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
      throw httpError("The uploaded file does not have a valid PDF signature.", 400);
    }

    const pdfText = await extractPdfText(pdfBuffer);
    const { title, sections, narration } = await requestGemini(pdfText);
    const filmDir = path.join(VAWE_DIR, "films", videoId);
    await fsp.mkdir(filmDir, { recursive: true });

    const audioPath = path.join(AUDIO_OUTPUT_DIR, "narration.mp3");
    await generateNarrationMp3(narration, audioPath);
    const audioDuration = await probeAudioDuration(audioPath);
    const duration = videoDurationForAudio(audioDuration);

    const audioSrc = path.relative(filmDir, audioPath).replace(/\\/g, "/");
    const pagePath = await writePage({
      filmDir,
      title,
      sections,
      audioDuration,
      duration,
      audioSrc,
    });
    const renderedVideoPath = await renderWithVawe(pagePath, videoId);
    await fsp.mkdir(VIDEO_OUTPUT_DIR, { recursive: true });
    await fsp.copyFile(renderedVideoPath, path.join(VIDEO_OUTPUT_DIR, `${videoId}.mp4`));

    res.status(201).json({ videoUrl: "/videos/final-video.mp4" });
  } catch (error) {
    next(error);
  } finally {
    generatingVideos.delete(videoId);
    if (req.file?.path) {
      await fsp.rm(req.file.path, { force: true });
    }
  }
});

app.use((error, _req, res, _next) => {
  const status = error instanceof multer.MulterError
    ? (error.code === "LIMIT_FILE_SIZE" ? 413 : 400)
    : (error.statusCode || 500);
  if (status >= 500) {
    console.error(error.stack || error.message);
  } else {
    console.warn(error.message);
  }
  res.status(status).json({ error: error.message });
});

async function startServer() {
  if (!fs.existsSync(VAWE_CLI)) {
    throw new Error(`Vawe CLI not found at ${VAWE_CLI}. Set VAWE_DIR to the Vawe checkout.`);
  }
  await runCommand(FFPROBE, ["-version"]);
  await fsp.mkdir(VIDEO_OUTPUT_DIR, { recursive: true });
  await fsp.mkdir(AUDIO_OUTPUT_DIR, { recursive: true });
  app.listen(PORT, "127.0.0.1", () => {
    console.log(`PDF-to-video app listening on http://localhost:${PORT}`);
  });
}

startServer().catch((error) => {
  console.error(`Server failed to start: ${error.message}`);
  process.exitCode = 1;
});
