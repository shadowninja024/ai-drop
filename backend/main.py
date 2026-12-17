import os
import time
import uuid
import json
import mimetypes
from pathlib import Path
from typing import Dict

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse

app = FastAPI(title="Nexus Drop API")

# Allow your GitHub Pages frontend to talk to this backend
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # Lock this down to ["https://shadowninja024.github.io"] later if you want
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

UPLOAD_DIR = Path("uploads")
META_FILE = Path("metadata.json")
UPLOAD_DIR.mkdir(exist_ok=True)

MAX_BYTES = 100 * 1024 * 1024  # 100 MB
CHUNK_SIZE = 1024 * 1024       # 1 MB stream chunks to keep RAM low


def load_meta() -> Dict[str, dict]:
    if not META_FILE.exists():
        return {}
    try:
        return json.loads(META_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_meta(data: Dict[str, dict]) -> None:
    META_FILE.write_text(json.dumps(data), encoding="utf-8")


def cleanup_expired() -> None:
    now = time.time()
    meta = load_meta()
    expired = [k for k, v in meta.items() if v.get("expires_at", 0) < now]
    for token in expired:
        file_path = UPLOAD_DIR / meta[token]["stored_name"]
        if file_path.exists():
            file_path.unlink(missing_ok=True)
        meta.pop(token, None)
    if expired:
        save_meta(meta)


@app.get("/")
def health():
    cleanup_expired()
    return {"status": "ok", "service": "nexus-drop-backend"}


@app.post("/upload")
async def upload_file(file: UploadFile = File(...), ttl: int = Form(86400)):
    cleanup_expired()

    if ttl < 60 or ttl > 604800:
        raise HTTPException(status_code=400, detail="TTL must be between 60s and 7 days.")

    token = uuid.uuid4().hex[:12]
    safe_name = os.path.basename(file.filename or "file.bin").replace(" ", "_")
    stored_name = f"{token}_{safe_name}"
    dest = UPLOAD_DIR / stored_name

    total_size = 0
    try:
        with dest.open("wb") as out:
            while True:
                chunk = await file.read(CHUNK_SIZE)
                if not chunk:
                    break
                total_size += len(chunk)
                if total_size > MAX_BYTES:
                    out.close()
                    dest.unlink(missing_ok=True)
                    raise HTTPException(status_code=413, detail="File exceeds 100 MB limit.")
                out.write(chunk)
    finally:
        await file.close()

    expires_at = time.time() + ttl
    meta = load_meta()
    meta[token] = {
        "original_name": safe_name,
        "stored_name": stored_name,
        "size": total_size,
        "expires_at": expires_at,
    }
    save_meta(meta)

    return {
        "token": token,
        "filename": safe_name,
        "size": total_size,
        "expires_at": expires_at,
        "path": f"/f/{token}/{safe_name}",
    }


@app.get("/f/{token}/{filename}")
def download_file(token: str, filename: str):
    cleanup_expired()
    meta = load_meta()
    entry = meta.get(token)
    if not entry:
        raise HTTPException(status_code=404, detail="File not found or expired.")

    file_path = UPLOAD_DIR / entry["stored_name"]
    if not file_path.exists():
        raise HTTPException(status_code=404, detail="File no longer available on disk.")

    media_type, _ = mimetypes.guess_type(entry["original_name"])
    return FileResponse(
        path=file_path,
        media_type=media_type or "application/octet-stream",
        filename=entry["original_name"],
        headers={"Cache-Control": "no-store"},
    )
  
