import io
import logging
import os
import subprocess
import threading
from contextlib import asynccontextmanager
from typing import Literal

import numpy as np
import soundfile as sf
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from kokoro import KPipeline
from pydantic import BaseModel, Field

logger = logging.getLogger("kokoro_service")
KOKORO_MODEL = os.getenv("KOKORO_MODEL", "kokoro")
KOKORO_VOICE = os.getenv("KOKORO_VOICE", "af_sarah")
FFMPEG = os.getenv("FFMPEG_PATH", "ffmpeg")
pipeline: KPipeline | None = None
synthesis_lock = threading.Lock()


class SpeechRequest(BaseModel):
    model: str = KOKORO_MODEL
    input: str = Field(min_length=1, max_length=10000)
    voice: str = KOKORO_VOICE
    response_format: Literal["mp3", "wav"] = "mp3"
    speed: float = Field(default=1.0, ge=0.5, le=2.0)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global pipeline
    pipeline = KPipeline(lang_code="a", device="cpu")
    yield
    pipeline = None


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None)


@app.get("/health")
def health():
    return {"ok": True, "modelLoaded": pipeline is not None}


@app.post("/api/v1/audio/speech")
def generate_speech(request: SpeechRequest):
    if request.model != KOKORO_MODEL:
        raise HTTPException(status_code=400, detail=f"Unsupported model: {request.model}")
    if not request.input.strip():
        raise HTTPException(status_code=400, detail="Speech input cannot be blank.")
    if pipeline is None:
        raise HTTPException(status_code=503, detail="Kokoro is still loading.")

    with synthesis_lock:
        chunks = [
            np.asarray(audio.detach().cpu() if hasattr(audio, "detach") else audio)
            for _, _, audio in pipeline(
                request.input,
                voice=request.voice,
                speed=request.speed,
            )
        ]

    if not chunks:
        raise HTTPException(status_code=500, detail="Kokoro returned no audio.")

    wav_buffer = io.BytesIO()
    sf.write(
        wav_buffer,
        np.concatenate(chunks, axis=0),
        24000,
        format="WAV",
        subtype="PCM_16",
    )
    wav_audio = wav_buffer.getvalue()
    if request.response_format == "wav":
        return Response(content=wav_audio, media_type="audio/wav")

    try:
        result = subprocess.run(
            [
                FFMPEG,
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                "pipe:0",
                "-codec:a",
                "libmp3lame",
                "-b:a",
                "128k",
                "-f",
                "mp3",
                "pipe:1",
            ],
            input=wav_audio,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=True,
            timeout=120,
        )
    except subprocess.CalledProcessError as error:
        logger.error("ffmpeg failed to encode Kokoro audio: %s", error.stderr.decode(errors="replace"))
        raise HTTPException(status_code=500, detail="Could not encode Kokoro audio as MP3.") from error
    except subprocess.TimeoutExpired as error:
        raise HTTPException(status_code=504, detail="Kokoro audio encoding timed out.") from error

    return Response(content=result.stdout, media_type="audio/mpeg")
