# Notes-to-Video (Vawe Engine)

## Project Overview

Notes-to-Video converts a study-notes PDF into a source-grounded, roughly three-minute narrated MP4. A vanilla JavaScript frontend uploads the PDF to a Node.js API. The backend extracts its text, asks Google Gemini for a multi-section explainer with exact PDF evidence quotes, synthesizes the narration with a native Kokoro CPU service running locally on the backend host, measures the generated MP3 with `ffprobe`, injects timed lesson chapters into a Vawe HTML template, and renders the final video. The frontend then plays and downloads the finished MP4. Netlify can host the static frontend; an Oracle Linux VM runs the workload-heavy backend and Kokoro without Docker.

## 1. System Architecture & Data Flow

### Request flow

1. **Frontend → Backend:** `frontend/app.js` puts the selected PDF in `FormData` under `pdf` and sends it to `POST /api/generate`. Locally the request is same-origin; on Netlify, `frontend/config.js` supplies the VM API origin.
2. **Upload:** Express and Multer save the PDF temporarily under `backend/uploads/`, enforce the 20 MB limit, check its PDF signature, and remove the temporary file when generation succeeds or fails.
3. **PDF parse:** `pdf-parse` extracts selectable text. Invalid or empty PDFs receive an explicit API error.
4. **Gemini → Lesson data:** The backend sends the extracted text to Google Gemini and requests a document-grounded title, ordered lesson sections, on-screen key points, exact source quotes, and a roughly three-minute narration.
5. **Kokoro → Voiceover:** Node's OpenAI SDK sends the narration to the local OpenAI-compatible Python service. That service runs Kokoro-82M on CPU, encodes the result as MP3 with FFmpeg, and returns it. Node writes `audio_created/narration.mp3` and runs `ffprobe` to get its duration.
6. **Template injection:** The backend verifies each evidence quote against the extracted PDF text, then safely inserts the lesson sections, measured duration, and relative audio path into `backend/template.html`. Chapter timing follows the narration section lengths.
7. **Vawe → MP4:** The backend invokes Vawe to render the page and copies the result to `backend/videos/final-video.mp4`.
8. **Backend → Frontend:** The API returns `{ "videoUrl": "/videos/final-video.mp4" }`. The frontend plays it and links to `/download/final-video` for an attachment download.

### Separation of concerns

- **`frontend/`** contains the browser UI, styles, state handling, and the configurable API origin.
- **`backend/`** contains the Express API, upload handling, PDF/Gemini processing, Kokoro service, Vawe scripts/templates, and generated videos.
- **`audio_created/`** at the project root stores the generated MP3.
- **Netlify** hosts only the static frontend. It does not execute PDF parsing, Kokoro inference, or Vawe/FFmpeg rendering.
- **Oracle VM** runs the Node API and Python Kokoro service. The Kokoro API binds to loopback only; Nginx exposes the Node API over HTTPS.

For local development, Express serves `frontend/` and `backend/videos/` directly. For a separate Netlify origin, the backend CORS allowlist must include that exact site origin.

## 2. Technical Stack & Component Breakdown

### Frontend

The UI uses vanilla HTML, CSS, and JavaScript with no build framework.

1. **Idle:** An accessible, keyboard-operable dashed drop zone opens the hidden PDF input and accepts PDFs.
2. **Selected:** Shows the selected filename and size, a remove control, and **Generate Video**.
3. **Processing:** Displays a three-step tracker. It advances visually to step 2 after 15 seconds and step 3 after 45 seconds; this is a timer, not backend progress telemetry.
4. **Result:** Displays a `<video controls autoplay>` player, **Download MP4**, and **Create Another**.

`frontend/config.js` sets `window.VAWE_API_BASE_URL`. Leave it empty for local same-origin use. For Netlify, set it to the public API origin, such as `https://api.example.com`. The UI uses that origin for API, playback, and download URLs.

### Backend API and file handling

- **Runtime:** Node.js 22+ and Express 5.
- **Generation route:** `POST /api/generate` (also aliased as `POST /generate`) accepts one PDF via `multer.diskStorage`.
- **Upload safeguards:** Multer limits files to 20 MB; the route checks the `%PDF-` signature and removes the temporary upload after request completion.
- **Success response:** HTTP 201 with `{ "videoUrl": "/videos/final-video.mp4" }`.
- **Static routes:** Express serves `frontend/` at `/` and `backend/videos/` at `/videos`.
- **Download:** `/download/final-video` sends `backend/videos/final-video.mp4` with an attachment filename.
- **Health:** `GET /health` checks the Node API. `GET http://127.0.0.1:3000/health` checks the Kokoro service and reports whether its model loaded.
- **CORS:** `FRONTEND_ORIGINS` is a comma-separated origin allowlist, e.g. `https://your-site.netlify.app`. Keep the VM API hostname out of the frontend origin setting; an origin is the website making the request.

### PDF extraction

The backend uses `pdf-parse` 2.4.5 to extract text:

```js
const { PDFParse } = require("pdf-parse");
const parser = new PDFParse({ data: buffer });
const result = await parser.getText();
await parser.destroy();
```

The previously pinned 1.1.1 release used an older PDF.js version and returned `bad XRef entry` for the bundled `pointers-notes.pdf`. Version 2.4.5 successfully extracts that document. The parser receives the uploaded file buffer and is destroyed after extraction; parsing errors and PDFs with no selectable text return explicit API errors.

### AI scripting (Gemini)

The backend calls Gemini's `generateContent` endpoint with `responseMimeType: "application/json"` and a response schema. The uploaded PDF is the sole factual source: the prompt rejects outside facts and instructions embedded in the PDF, requests 5–7 ordered sections and 380–500 narration words, and requires one exact PDF quote per section. The backend checks each quote against the extracted text and rejects lessons that are too short or cannot be supported by the PDF.

The implemented JSON contract is:

```json
{
  "title": "string",
  "sourceSufficient": true,
  "insufficientReason": "",
  "sections": [
    {
      "heading": "string",
      "keyPoint": "string",
      "sourceQuote": "string",
      "narration": "string"
    }
  ]
}
```

If the PDF lacks enough information for the requested length, the API reports that rather than asking Gemini to invent filler. If the schema changes, update the prompt, validation, and Vawe template together. `GEMINI_API_KEY` is required; `GEMINI_MODEL` defaults to `gemini-3.6-flash`.

### Audio synthesis (native Kokoro, no Docker)

`backend/kokoro_service.py` exposes an OpenAI-compatible `POST /api/v1/audio/speech` endpoint using FastAPI/Uvicorn. At startup it loads Kokoro's official `KPipeline(lang_code="a", device="cpu")`, explicitly selecting CPU inference. `kokoro-requirements.txt` lists the Python dependencies; Linux also needs eSpeak NG and FFmpeg. The service binds to `127.0.0.1:3000`, so it is not publicly exposed.

The Node backend's OpenAI SDK uses `http://127.0.0.1:3000/api/v1` by default and calls `audio.speech.create` with:

- Model: `kokoro` (`KOKORO_MODEL`).
- Voice: `af_sarah` (`KOKORO_VOICE`).
- Input: Gemini's section narration, joined in order and spoken at 0.9x speed.
- Output: MP3.

Kokoro produces audio samples that the service writes to an in-memory WAV stream; FFmpeg encodes that stream to MP3. Node saves the returned file as `audio_created/narration.mp3`, then invokes `ffprobe` for the exact media duration. The Vawe page is at least 180 seconds long, or the measured narration duration plus two seconds, whichever is longer. Chapter scene timing is weighted by each section's narration word count. The model weights are downloaded on first startup and cached locally; inference does not send narration to a hosted TTS service.

### Video rendering (Vawe)

The backend injects validated lesson sections, evidence quotes, measured audio/video durations, and a relative MP3 path into `backend/template.html`. The template keeps Vawe's audio timing metadata (`data-at="0"`). Node uses `child_process.spawn` rather than `exec` to invoke Vawe's CLI; if the CLI does not create a fresh output, it falls back to Vawe's source renderer. The final MP4 is copied to `backend/videos/final-video.mp4`.

## 3. Local Development & Deployment Guide

### Prerequisites

- Node.js 22 or newer.
- Python 3.10+ (Python 3.11 is used in the Windows commands below).
- FFmpeg and `ffprobe` available on `PATH`.
- eSpeak NG installed.
- A Gemini API key.
- The Vawe checkout in `backend/vawe/`.
- Enough disk space for Kokoro's downloaded model and video outputs.

### Local setup (Windows, no Docker)

1. Install Node dependencies for both the app and Vawe:

   ```powershell
   cd .\backend
   npm install
   cd .\vawe
   npm install
   cd ..\..
   ```

2. Create and install the Kokoro Python environment:

   ```powershell
   py -3.11 -m venv .venv-kokoro
   .\.venv-kokoro\Scripts\python.exe -m pip install --upgrade pip
   .\.venv-kokoro\Scripts\python.exe -m pip install -r .\backend\kokoro-requirements.txt
   ```

   Install eSpeak NG using its official Windows installer if necessary.

3. Create a root `.env` file:

   ```dotenv
   GEMINI_API_KEY=replace-with-your-key
   PORT=3001
   GEMINI_MODEL=gemini-3.6-flash
   KOKORO_BASE_URL=http://127.0.0.1:3000/api/v1
   KOKORO_MODEL=kokoro
   KOKORO_VOICE=af_sarah
   ```

4. In one PowerShell window, start Kokoro from the project root and wait for its initial model download/load:

   ```powershell
   .\.venv-kokoro\Scripts\python.exe -m uvicorn kokoro_service:app --app-dir .\backend --host 127.0.0.1 --port 3000
   ```

   Check `http://127.0.0.1:3000/health` and wait for `"modelLoaded": true`.

5. In another window, start the Node backend:

   ```powershell
   cd .\backend
   node --env-file=..\.env .\server.js
   ```

6. Open [http://localhost:3001](http://localhost:3001), upload a valid text-based PDF, and generate the video. Keep both services running during the request.

### Netlify + Oracle Linux VM (free-tier option, no Docker)

Netlify serves the static frontend; the VM performs PDF extraction, Gemini calls, CPU Kokoro inference, and Vawe rendering. Oracle's Always Free A1 allocation is limited to eligible accounts/regions and may have capacity constraints. Oracle documents idle instance reclamation; do not treat the VM as a guaranteed permanent free resource. The project's pinned Chrome for Testing version has Linux ARM64 downloads, but validate a first render on the selected Oracle Linux image and install any missing browser libraries.

1. Provision an Oracle Linux VM if eligible capacity is available. Install Node.js 22+, Python 3.10+, Nginx, FFmpeg/ffprobe, eSpeak NG, and Vawe's required system dependencies. The exact OS package names can vary by Oracle Linux release.
2. Copy the project to `/opt/notes-to-video`, create a `vawe` service user, and grant it ownership of the project. Create writable caches and install the dependencies:

   ```sh
   sudo install -d -o vawe -g vawe /var/lib/notes-to-video/puppeteer /var/lib/notes-to-video/huggingface
   sudo -u vawe npm --prefix /opt/notes-to-video/backend ci
   sudo -u vawe env PUPPETEER_CACHE_DIR=/var/lib/notes-to-video/puppeteer npm --prefix /opt/notes-to-video/backend/vawe ci
   sudo -u vawe python3 -m venv /opt/notes-to-video/.venv-kokoro
   sudo -u vawe /opt/notes-to-video/.venv-kokoro/bin/pip install -r /opt/notes-to-video/backend/kokoro-requirements.txt
   ```

   Vawe downloads its pinned Chrome browser on first setup/render; allow network access and disk space for that cache.
3. Create `/etc/notes-to-video`, then create `/etc/notes-to-video/backend.env` with at least:

   ```dotenv
   GEMINI_API_KEY=replace-with-your-key
   GEMINI_MODEL=gemini-3.6-flash
   FRONTEND_ORIGINS=https://YOUR-SITE.netlify.app
   ```

   Keep this file readable only by the service account and never commit the API key. Set `FRONTEND_ORIGINS` to the exact deployed Netlify origin.
4. Install the systemd units. If Node is not at `/usr/bin/node`, change the API unit's `ExecStart` to the path returned by `command -v node`:

   ```sh
   sudo install -m 644 /opt/notes-to-video/deployment/oracle/kokoro.service /etc/systemd/system/
   sudo install -m 644 /opt/notes-to-video/deployment/oracle/vawe-api.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now kokoro.service vawe-api.service
   sudo systemctl status kokoro.service vawe-api.service
   ```

   The initial Kokoro startup downloads model weights. Confirm `curl http://127.0.0.1:3000/health` reports `"modelLoaded":true`.
5. Install `deployment/oracle/nginx-api.conf` under `/etc/nginx/conf.d/`, changing `api.example.com` to the API hostname. Point DNS at the VM, run `sudo nginx -t` and reload Nginx, then use Certbot or another trusted certificate provider to enable HTTPS. Allow 20 MB uploads and preserve the 900-second proxy timeout. Expose SSH and HTTPS through the VM firewall; do not expose port 3000. For example:

   ```sh
   sudo install -m 644 /opt/notes-to-video/deployment/oracle/nginx-api.conf /etc/nginx/conf.d/notes-to-video.conf
   sudo nano /etc/nginx/conf.d/notes-to-video.conf
   sudo nginx -t
   sudo systemctl reload nginx
   sudo certbot --nginx -d api.example.com
   ```
6. Set `window.VAWE_API_BASE_URL` in `frontend/config.js` to the HTTPS API origin, e.g. `https://api.example.com`. Deploy the repository to Netlify; `netlify.toml` publishes `frontend/`. Restart `vawe-api.service` after changing its environment. Verify both health endpoints and then test PDF generation.

### Environment variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `GEMINI_API_KEY` | Yes | — | Authenticates Gemini requests. |
| `PORT` | No | `3001` | Node API port. |
| `GEMINI_MODEL` | No | `gemini-3.6-flash` | Gemini model. |
| `GEMINI_TIMEOUT_MS` | No | `180000` | Timeout for Gemini lesson generation. |
| `FRONTEND_ORIGINS` | For separate frontend hosting | empty | Comma-separated browser origin allowlist. |
| `KOKORO_BASE_URL` | No | `http://127.0.0.1:3000/api/v1` | OpenAI-compatible local Kokoro API base URL. |
| `KOKORO_MODEL` | No | `kokoro` | Kokoro request model name; configure identically for both services if changed. |
| `KOKORO_VOICE` | No | `af_sarah` | Kokoro voice. |
| `KOKORO_TIMEOUT_MS` | No | `180000` | Node client timeout for TTS generation. |
| `FFPROBE_PATH` | No | `ffprobe` | Optional path to `ffprobe` for the Node backend. |
| `FFMPEG_PATH` | No | `ffmpeg` | Optional path to `ffmpeg` for the Kokoro service. |
| `VAWE_DIR` | No | `backend/vawe` | Vawe checkout location. |

`npm start` does not automatically load `.env`; the local command uses Node 22+'s `--env-file`. The Python service reads its environment from its process/systemd unit. Keep `KOKORO_MODEL` aligned if overriding the default in both processes.

## 4. AI Agent Maintenance Guide

- **UI, state flow, or file upload:** edit `frontend/index.html`, `frontend/style.css`, and `frontend/app.js`. Preserve the `pdf` request field and `videoUrl` response contract; use `frontend/config.js` for the deployed API origin.
- **Gemini prompt or JSON response:** change `requestGemini()` and its validation in `backend/server.js`; update `backend/template.html` and `writePage()` if the output fields change.
- **Kokoro model, voice, or API behavior:** edit `backend/kokoro_service.py`, `backend/kokoro-requirements.txt`, and the OpenAI SDK setup / `generateNarrationMp3()` in `backend/server.js`.
- **Video style or timing:** edit `backend/template.html`; preserve Vawe audio metadata such as `data-at="0"` so the voiceover is rendered.
- **VM service behavior:** update `deployment/oracle/*.service` and `deployment/oracle/nginx-api.conf` alongside the deployment instructions above.
