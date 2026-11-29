# Run the application locally

These instructions describe the Windows setup used by this repository. Run project commands from the repository root unless a step says otherwise.

## 1. System prerequisites

### Node.js

The backend and bundled Vawe checkout both declare `node >=22`. Install Node.js 22 or newer. For example, with Windows Package Manager:

```powershell
winget install --id OpenJS.NodeJS.LTS --exact
```

Open a new PowerShell window after installation and confirm the installed version is v22 or higher:

```powershell
node --version
npm --version
```

### Git

Git is needed to clone the repository. Install Git for Windows:

```powershell
winget install --id Git.Git --exact
```

Confirm it is available:

```powershell
git --version
```

### FFmpeg and ffprobe

Vawe uses FFmpeg to render video. The Kokoro service also uses FFmpeg to encode MP3 audio, and the backend calls `ffprobe` to read audio duration. Install a Windows FFmpeg build, for example:

```powershell
winget install --id Gyan.FFmpeg.Shared --exact
```

Open a new PowerShell window and verify both executables are on `PATH`:

```powershell
ffmpeg -version
ffprobe -version
```

**Windows warning:** If on Windows, ensure Smart App Control is disabled or FFmpeg is whitelisted, otherwise video rendering will fail.

### Python and eSpeak NG

The Kokoro TTS service is Python-based. The repository's setup uses Python 3.11 (Python 3.10+ is required). Install Python 3.11:

```powershell
winget install --id Python.Python.3.11 --exact
```

Install eSpeak NG using its official Windows installer, then verify the command is available:

```powershell
espeak-ng --version
```

Restart PowerShell after installing Python or eSpeak NG if a command is not found.

### Docker

Docker is **not required by this repository's current local setup**. There is no Kokoro Docker image, Dockerfile, or Compose configuration in the project. Kokoro is implemented as a local Python FastAPI service; use the commands in [Kokoro TTS setup](#2-kokoro-tts-setup) instead of `docker run`.

If you also want Docker for other development work, install Docker Desktop and start it:

```powershell
winget install --id Docker.DockerDesktop --exact
```

Verify Docker Desktop is running:

```powershell
docker version
docker info
```

## 2. Kokoro TTS setup

Kokoro runs locally on `127.0.0.1:3000`. It loads its model during startup; the first run may take longer while model files are downloaded. Keep this terminal open while using the application.

From the repository root, create the Python environment and install the pinned project requirements:

```powershell
py -3.11 -m venv .venv-kokoro
.\.venv-kokoro\Scripts\python.exe -m pip install --upgrade pip
.\.venv-kokoro\Scripts\python.exe -m pip install -r .\backend\kokoro-requirements.txt
```

Start the Kokoro service:

```powershell
.\.venv-kokoro\Scripts\python.exe -m uvicorn kokoro_service:app --app-dir .\backend --host 127.0.0.1 --port 3000
```

In another PowerShell window, check that its health endpoint reports `ok: True` and `modelLoaded: True`:

```powershell
Invoke-RestMethod http://127.0.0.1:3000/health
```

The backend calls the OpenAI-compatible speech endpoint at `http://127.0.0.1:3000/api/v1/audio/speech`. No Docker container or external TTS API key is needed.

## 3. Project installation

The repository includes Vawe under `backend\vawe`; do not clone a separate Vawe repository for this setup. Install both Node projects:

```powershell
cd .\backend
npm install
cd .\vawe
npm install
cd ..\..
```

`frontend` is static HTML, CSS, and JavaScript served by the backend. It has no `package.json`, so there is no separate frontend `npm install` command.

## 4. Environment variables (.env)

Create `backend\.env` and add a real Gemini API key. The server does not load `.env` automatically, so the start command below explicitly passes the file to Node.

```powershell
notepad .\backend\.env
```

Use this template:

```dotenv
GEMINI_API_KEY=
PORT=3001
GEMINI_MODEL=gemini-3.6-flash
GEMINI_TIMEOUT_MS=180000
KOKORO_BASE_URL=http://127.0.0.1:3000/api/v1
KOKORO_MODEL=kokoro
KOKORO_VOICE=af_sarah
KOKORO_TIMEOUT_MS=180000
```

Set `GEMINI_API_KEY` to a valid key from Google AI Studio before starting the backend. It is the only required API key: this application calls Gemini directly and does not use Groq or Cerebras. `KOKORO_API_KEY` is optional and defaults to `not-needed` for the local service.

Configuration details:

| Variable | Purpose | Default |
| --- | --- | --- |
| `GEMINI_API_KEY` | Required Gemini API key | None |
| `PORT` | Backend HTTP port | `3001` |
| `GEMINI_MODEL` | Gemini generation model | `gemini-3.6-flash` |
| `GEMINI_TIMEOUT_MS` | Gemini request timeout in milliseconds | `180000` |
| `KOKORO_BASE_URL` | Local Kokoro API base URL | `http://127.0.0.1:3000/api/v1` |
| `KOKORO_MODEL` | Kokoro model name | `kokoro` |
| `KOKORO_VOICE` | Kokoro voice | `af_sarah` |
| `KOKORO_TIMEOUT_MS` | Kokoro request timeout in milliseconds | `180000` |
| `KOKORO_API_KEY` | Optional compatibility value for the OpenAI client | `not-needed` |
| `FRONTEND_ORIGINS` | Comma-separated allowed browser origins for a separate frontend host | Empty (same-origin local use) |
| `VAWE_DIR` | Path to the Vawe checkout, if overriding the bundled checkout | Bundled `backend\vawe` directory |
| `FFPROBE_PATH` | `ffprobe` executable path if it is not on `PATH` | `ffprobe` |
| `FFMPEG_PATH` | `ffmpeg` executable path for the Kokoro process if it is not on `PATH` | `ffmpeg` |

Do not commit the API key. The repository's `.gitignore` excludes `.env` files. The Python Kokoro service does not read `backend\.env`; if you change its model, voice, or FFmpeg path, set the corresponding environment variable in the PowerShell window that starts Kokoro as well as in `backend\.env` where applicable. The defaults above already match between the two processes.

## 5. Running the application

Start Kokoro first as described in section 2 and leave it running. In another PowerShell window, start the backend from the `backend` directory:

```powershell
cd .\backend
node --env-file=.env .\server.js
```

The backend performs a startup check for Vawe and `ffprobe`. When it reports that it is listening, open the application at:

```text
http://localhost:3001
```

The frontend is served by the backend on port `3001`. Port `3000` belongs to Kokoro; it is not the browser UI. The default frontend configuration uses the same origin, so no frontend URL change is required for local use.

Upload a text-based PDF in the browser to generate a video. Generated files are stored at:

- Narration audio: `audio_created\narration.mp3`
- Final video: `backend\videos\final-video.mp4`
- Vawe render output and intermediate project: `backend\vawe\out\` and `backend\vawe\films\final-video\`
- Uploaded PDFs are temporarily stored in `backend\uploads\` and removed after processing.

The generated video is served at `http://localhost:3001/videos/final-video.mp4`; the download endpoint is `http://localhost:3001/download/final-video`.

## 6. Troubleshooting

### FFmpeg not found

Confirm both `ffmpeg` and `ffprobe` are available in a newly opened PowerShell window:

```powershell
ffmpeg -version
ffprobe -version
```

If either command is missing, install FFmpeg and ensure its `bin` directory is on `PATH`. The backend requires `ffprobe` at startup; Kokoro requires `ffmpeg` when encoding MP3. If they are installed outside `PATH`, set `FFPROBE_PATH` in `backend\.env` and set `FFMPEG_PATH` in the PowerShell environment used to launch Kokoro. On Windows, also check the Smart App Control warning above.

### Docker daemon not running

Docker is not part of this repository's local Kokoro setup. If you are using Docker for another purpose, start Docker Desktop and wait for its engine to finish starting before checking:

```powershell
docker info
```

For the application as provided, start the Python Kokoro service with the `uvicorn` command in section 2; no Docker daemon is needed.

### Vawe render timeout

The first render may take longer while Vawe downloads its pinned Chrome browser. Ensure the machine has internet access, leave the Kokoro and backend terminals running, and allow time for that initial download. Verify FFmpeg is installed and retry with a shorter PDF if necessary. Vawe's render output is under `backend\vawe\out\`.

### LLM API rate limit exceeded

Check that `GEMINI_API_KEY` is valid and has available Gemini API quota, then wait for the provider's rate-limit window to reset before retrying. Do not put the key in frontend files or commit it. The model can be changed with `GEMINI_MODEL` if another model is enabled for your key.

### Kokoro is not ready or speech requests fail

Check that the Kokoro terminal has completed model initialization and that the health response has `modelLoaded: True`:

```powershell
Invoke-RestMethod http://127.0.0.1:3000/health
```

If the service cannot start or encode audio, verify the Python dependencies were installed from `backend\kokoro-requirements.txt`, eSpeak NG is installed, and `ffmpeg -version` succeeds.

### Backend does not start

Make sure the current directory is `backend`, `backend\.env` contains a valid `GEMINI_API_KEY`, both Node installs completed, and Vawe is present at `backend\vawe`. The backend listens on `127.0.0.1`, using port `3001` by default.
