import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import ffmpegPath from "ffmpeg-static";
import { db } from "@/db/client";
import { resolveStoredPath, UPLOADS_ROOT } from "@/lib/paths";

const execFileAsync = promisify(execFile);

/** Folder turunan hasil transcode (di dalam uploads/ agar dilayani /api/files). */
const PREVIEWS_REL = "previews";

export interface WebVersionResult {
  /** Path relatif terhadap UPLOADS_ROOT, siap dipakai /api/files/<path>. */
  previewPath: string;
  /** true bila baru saja ditranscode pada permintaan ini. */
  generated: boolean;
  /** true bila berkas sumber memang tidak bisa diputar di browser (HEVC dsb). */
  transcoded: boolean;
}

/** Kunci proses agar satu media tidak ditranscode berkali-kali bersamaan. */
const inFlight = new Map<string, Promise<string>>();

/** Deteksi codec video lewat ffmpeg -i (tanpa ffprobe). */
export async function detectVideoCodec(absPath: string): Promise<string | null> {
  if (!ffmpegPath) return null;
  try {
    const { stderr } = await execFileAsync(ffmpegPath, ["-hide_banner", "-i", absPath], {
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const line = stderr.split("\n").find((l) => l.includes("Video:"));
    if (!line) return null;
    const m = line.match(/Video:\s*([a-z0-9]+)/i);
    return m ? m[1].toLowerCase() : null;
  } catch (err) {
    // ffmpeg keluar dengan kode non-zero saat hanya membaca metadata.
    const stderr = (err as { stderr?: string }).stderr ?? "";
    const line = stderr.split("\n").find((l) => l.includes("Video:"));
    const m = line?.match(/Video:\s*([a-z0-9]+)/i);
    return m ? m[1].toLowerCase() : null;
  }
}

/** Codec yang aman untuk semua browser modern. */
const WEB_SAFE_CODECS = new Set(["h264"]);

/**
 * Pastikan tersedia versi MP4/H.264 yang bisa diputar browser.
 * Video HEVC (atau codec lain yang tak didukung) ditranscode sekali lalu
 * hasilnya di-cache dan disimpan di `previewPath`.
 */
export async function ensureWebVersion(mediaId: string): Promise<WebVersionResult> {
  const media = await db.prisma.media.findUnique({ where: { id: mediaId } });
  if (!media) throw new Error("Media tidak ditemukan");
  if (media.mediaType !== "VIDEO") throw new Error("Bukan media video");

  // Sudah ada versi web yang valid.
  if (media.previewPath) {
    const existing = resolveStoredPath(media.previewPath);
    const ok = await fs
      .stat(existing)
      .then((s) => s.isFile() && s.size > 1024)
      .catch(() => false);
    if (ok) {
      return { previewPath: media.previewPath, generated: false, transcoded: true };
    }
  }

  const source = resolveStoredPath(media.storagePath);
  const srcStat = await fs.stat(source).catch(() => null);
  if (!srcStat?.isFile()) throw new Error("Berkas sumber tidak ada");

  const codec = await detectVideoCodec(source);
  // Codec sudah aman: pakai berkas aslinya, tanpa transcode.
  if (codec && WEB_SAFE_CODECS.has(codec)) {
    return { previewPath: media.storagePath, generated: false, transcoded: false };
  }

  const pending = inFlight.get(mediaId);
  if (pending) {
    const rel = await pending;
    return { previewPath: rel, generated: false, transcoded: true };
  }

  const job = (async () => {
    if (!ffmpegPath) throw new Error("ffmpeg tidak tersedia");
    const dir = path.join(UPLOADS_ROOT, PREVIEWS_REL);
    await fs.mkdir(dir, { recursive: true });
    const rel = `${PREVIEWS_REL}/${media.id}.mp4`;
    const abs = path.join(UPLOADS_ROOT, rel);

    await execFileAsync(
      ffmpegPath,
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        source,
        // Batasi tinggi ke 1080 (jaga ukuran & waktu transcode).
        "-vf",
        "scale='min(1920,iw)':-2",
        "-c:v",
        "libx264",
        "-profile:v",
        "high",
        "-level",
        "4.1",
        "-preset",
        "veryfast",
        "-crf",
        "23",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        abs,
      ],
      { timeout: 15 * 60_000, maxBuffer: 8 * 1024 * 1024 }
    );

    const out = await fs.stat(abs);
    if (out.size < 1024) throw new Error("Hasil transcode tidak valid");

    await db.prisma.media.update({
      where: { id: media.id },
      data: { previewPath: rel },
    });

    return rel;
  })();

  inFlight.set(mediaId, job);
  try {
    const rel = await job;
    return { previewPath: rel, generated: true, transcoded: true };
  } finally {
    inFlight.delete(mediaId);
  }
}
