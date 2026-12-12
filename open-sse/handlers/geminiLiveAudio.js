import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

// Dedicated PCM decode helper for the Gemini Live STT transport.
//
// The Live API expects raw PCM, so non-PCM uploads are decoded with ffmpeg
// before the session opens. Kept in its own module (instead of reusing the
// codex audio helper) so the live transport never couples to the codex path:
// same wire contract as upstream, zero blast radius on sibling transports.
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export const MAX_AUDIO_SECONDS = 120;

function failure(status, message) { return Object.assign(new Error(message), { status }); }

export async function decodePcmAudio(file, signal, sampleRate) {
  if (file.size > MAX_AUDIO_BYTES) throw failure(413, "Audio exceeds size limit");
  signal?.throwIfAborted();
  const maxPcmBytes = MAX_AUDIO_SECONDS * sampleRate * 2;
  const directory = await mkdtemp(join(tmpdir(), "9router-gemini-live-"));
  try {
    const input = join(directory, "input");
    await writeFile(input, Buffer.from(await file.arrayBuffer()), { mode: 0o600 });
    return await new Promise((resolve, reject) => {
      const child = spawn("ffmpeg", [
        "-nostdin", "-hide_banner", "-loglevel", "error", "-threads", "1",
        "-protocol_whitelist", "file,pipe", "-format_whitelist", "wav,mp3,mov,matroska,webm,ogg,flac,aac",
        "-i", input, "-map", "0:a:0", "-vn", "-t", String(MAX_AUDIO_SECONDS + 0.01),
        "-threads", "1", "-ac", "1", "-ar", String(sampleRate), "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1",
      ], { stdio: ["ignore", "pipe", "ignore"], signal, timeout: 15000, killSignal: "SIGKILL" });
      const chunks = [];
      let size = 0;
      let tooLong = false;
      child.stdout.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxPcmBytes) { tooLong = true; child.kill("SIGKILL"); }
        else chunks.push(chunk);
      });
      child.on("error", (error) => reject(failure(error.code === "ENOENT" ? 503 : 504, error.code === "ENOENT" ? "ffmpeg is required for transcription" : "Audio conversion timed out")));
      child.on("close", (code) => {
        if (tooLong) reject(failure(400, `Audio duration exceeds ${MAX_AUDIO_SECONDS} seconds`));
        else if (code !== 0 || size === 0) reject(failure(400, "Invalid or unsupported audio"));
        else resolve(Buffer.concat(chunks, size));
      });
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
