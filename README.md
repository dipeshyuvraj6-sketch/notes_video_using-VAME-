# Vawe PDF-to-video

Turn study-note PDFs into source-grounded, roughly three-minute narrated MP4 explainers. The vanilla frontend uploads a PDF to the Node.js backend, which extracts text, asks Gemini for a multi-section lesson with verifiable PDF quotes, synthesizes the voiceover with a locally running native Kokoro CPU service, and renders timed chapters with Vawe. If the PDF cannot support a three-minute explanation without invented details, generation reports that instead of padding the lesson with outside information.

## Components

- `frontend/`: static HTML, CSS, and JavaScript. `frontend/config.js` selects the backend origin.
- `backend/`: Express API, PDF/Gemini processing, Vawe templates, and `kokoro_service.py`.
- `audio_created/`: generated narration MP3s.
- `backend/videos/`: rendered MP4 output.
- `deployment/oracle/`: systemd service examples for the Kokoro service and Node API.

## Local setup (Windows, no Docker)

Prerequisites: Node.js 22+, Python 3.10+, FFmpeg/ffprobe on `PATH`, eSpeak NG installed, and a Gemini API key. Kokoro downloads its model weights on first startup; allow enough disk space and time for the initial download.

1. Install the Node backend and the Vawe dependencies:

   ```powershell
   cd .\backend
   npm install
   cd .\vawe
   npm install
   cd ..\..
   ```

2. Create and install Kokoro's Python environment:

   ```powershell
   py -3.11 -m venv .venv-kokoro
   .\.venv-kokoro\Scripts\python.exe -m pip install --upgrade pip
   .\.venv-kokoro\Scripts\python.exe -m pip install -r .\backend\kokoro-requirements.txt
   ```

   Install eSpeak NG using its official Windows installer if it is not already available.

3. Create a project-root `.env` file:

   ```dotenv
   GEMINI_API_KEY=replace-with-your-key
   PORT=3001
   KOKORO_MODEL=kokoro
   KOKORO_VOICE=af_sarah
   KOKORO_BASE_URL=http://127.0.0.1:3000/api/v1
   ```

4. Start Kokoro in one PowerShell window:

   ```powershell
   .\.venv-kokoro\Scripts\python.exe -m uvicorn kokoro_service:app --app-dir .\backend --host 127.0.0.1 --port 3000
   ```

   Wait until model initialization finishes, then check `http://127.0.0.1:3000/health` for `"modelLoaded": true`.

5. Start the Vawe API in another window:

   ```powershell
   cd .\backend
   node --env-file=..\.env .\server.js
   ```

6. Open `http://localhost:3001`, select a valid text-based PDF, and generate the video. The API returns `{ "videoUrl": "/videos/final-video.mp4" }`.

## Netlify + Oracle VM deployment (no Docker)

Netlify serves only the static `frontend/`; the Oracle Linux VM runs the Node API, Kokoro, and Vawe. Oracle Always Free A1 capacity and eligibility are account/region dependent, and Oracle may reclaim idle Always Free instances. Kokoro's model is downloaded and run locally on the VM; speech text is not sent to a third-party TTS service.

1. Provision an Oracle Linux A1 VM if an Always Free shape is available. Install Node.js 22+, Python 3.10+, FFmpeg/ffprobe, eSpeak NG, Nginx, and the Vawe project's runtime dependencies. Provide sufficient disk space for the model cache and rendered videos.
2. Copy the project to `/opt/notes-to-video`, create the `vawe` service user, and make that directory writable by `vawe`. Install the Node and Python dependencies and create writable caches:

   ```sh
   sudo install -d -o vawe -g vawe /var/lib/notes-to-video/puppeteer /var/lib/notes-to-video/huggingface
   sudo -u vawe npm --prefix /opt/notes-to-video/backend ci
   sudo -u vawe env PUPPETEER_CACHE_DIR=/var/lib/notes-to-video/puppeteer npm --prefix /opt/notes-to-video/backend/vawe ci
   sudo -u vawe python3 -m venv /opt/notes-to-video/.venv-kokoro
   sudo -u vawe /opt/notes-to-video/.venv-kokoro/bin/pip install -r /opt/notes-to-video/backend/kokoro-requirements.txt
   ```

   Vawe downloads its pinned Chrome on first setup/render; allow network access and disk space for the browser cache.
3. Create the backend environment file:

   ```sh
   sudo install -d -o root -g root -m 750 /etc/notes-to-video
   sudo nano /etc/notes-to-video/backend.env
   sudo chmod 600 /etc/notes-to-video/backend.env
   ```

   Set `GEMINI_API_KEY`, `GEMINI_MODEL=gemini-3.6-flash`, and `FRONTEND_ORIGINS=https://YOUR-SITE.netlify.app` in the file. Keep the API key out of the frontend and source control. The supplied units run Kokoro on loopback port 3000 and the Node API on loopback port 3001.
4. Install the systemd units. If Node is not at `/usr/bin/node`, update `ExecStart` in `vawe-api.service` to the path returned by `command -v node`:

   ```sh
   sudo install -m 644 /opt/notes-to-video/deployment/oracle/kokoro.service /etc/systemd/system/
   sudo install -m 644 /opt/notes-to-video/deployment/oracle/vawe-api.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now kokoro.service vawe-api.service
   sudo systemctl status kokoro.service vawe-api.service
   ```

   The first Kokoro startup downloads the model. Confirm `curl http://127.0.0.1:3000/health` reports `"modelLoaded":true`.
5. Configure Nginx to proxy an API hostname such as `https://api.example.com` to `http://127.0.0.1:3001`, permit 20 MB uploads, and allow at least 15 minutes for generation:

   ```sh
   sudo install -m 644 /opt/notes-to-video/deployment/oracle/nginx-api.conf /etc/nginx/conf.d/notes-to-video.conf
   sudo nano /etc/nginx/conf.d/notes-to-video.conf
   sudo nginx -t
   sudo systemctl reload nginx
   sudo certbot --nginx -d api.example.com
   ```

   Replace the example hostname before reloading. Expose only SSH and HTTPS through the VM firewall; do not expose Kokoro port 3000.
6. Set `window.VAWE_API_BASE_URL` in `frontend/config.js` to the public API origin (for example `https://api.example.com`) and deploy the repository to Netlify. Ensure `FRONTEND_ORIGINS` exactly matches the deployed site origin, then restart `vawe-api.service`.

The backend permits cross-origin requests only from origins listed in `FRONTEND_ORIGINS`. Locally, leave `frontend/config.js` empty to use the same-origin Express server. The API's `/download/final-video` route sends the MP4 as an attachment, while `/videos/final-video.mp4` is used for playback.

## Other Vawe scripts

The separate For Loops in C builder uses the legacy Python requirements in `backend/requirements.txt`:

```powershell
.\.venv\Scripts\python.exe -m pip install -r .\backend\requirements.txt
cd .\backend
node .\build-loops-video.js
```
