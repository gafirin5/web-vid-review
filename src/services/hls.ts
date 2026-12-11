import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import ffmpegPath from "ffmpeg-static";
import { db } from "@/db/client";
import { resolveStoredPath, UPLOADS_ROOT } from "@/lib/paths";

const execFileAsync = promisify(execFile);

/** Folder HLS di dalam uploads/ agar dilayani /api/files. */
const HLS_REL_ROOT = "hls";

export interface HlsResult {
  /** Path relatif playlist master terhadap UPLOADS_ROOT. */
  masterPath: string;
  generated: boolean;
  renditions: Array<{ name: string; height: number; bandwidth: number }>;
}

const inFlight = new Map<string, Promise<HlsResult["renditions"]>>();

async function probeHeight(abs: string): Promise<number> {
  if (!ffmpegPath) return 0;
  const { stderr } = await execFileAsync(ffmpegPath, ["-hide_banner", "-i", abs], {
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
  }).catch((err: { stderr?: string }) => ({ stderr: err?.stderr ?? "" }));
  const line = String(stderr)
    .split("\n")
    .find((l) => l.includes("Video:"));
  const m = line?.match(/,\s*(\d{2,5})x(\d{2,5})/);
  if (!m) return 0;
  const w = Number(m[1]);
  const h = Number(m[2]);
  // Video bisa landscape; pakai sisi pendek sebagai acuan tinggi render.
  return Math.min(w, h) === w ? h : h;
}

async function probeFps(abs: string): Promise<number> {
  if (!ffmpegPath) return 30;
  const { stderr } = await execFileAsync(ffmpegPath, ["-hide_banner", "-i", abs], {
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
  }).catch((err: { stderr?: string }) => ({ stderr: err?.stderr ?? "" }));
  const line = String(stderr)
    .split("\n")
    .find((l) => l.includes("Video:"));
  const m = line?.match(/([\d.]+)\s*fps/);
  const fps = m ? Number(m[1]) : 30;
  return Number.isFinite(fps) && fps > 0 ? Math.min(Math.round(fps), 60) : 30;
}

function chooseRenditions(sourceHeight: number): number[] {
  const ladder = [1080, 720, 480, 360];
  const usable = ladder.filter((h) => h <= Math.max(sourceHeight, 360));
  if (usable.length === 0) return [360];
  // Maksimal 3 varian agar biaya transcode tetap wajar.
  return usable.slice(0, 3);
}

/**
 * Siapkan HLS multi-kualitas (seperti YouTube): beberapa varian resolusi +
 * playlist master, sehingga player memilih kualitas sesuai perangkat/jaringan.
 * Hasil di-cache di uploads/hls/<mediaId>/.
 */
export async function ensureHls(mediaId: string): Promise<HlsResult> {
  const media = await db.prisma.media.findUnique({ where: { id: mediaId } });
  if (!media) throw new Error("Media tidak ditemukan");
  if (media.mediaType !== "VIDEO") throw new Error("Bukan media video");

  const dirRel = `${HLS_REL_ROOT}/${media.id}`;
  const dirAbs = path.join(UPLOADS_ROOT, dirRel);
  const masterRel = `${dirRel}/master.m3u8`;
  const masterAbs = path.join(UPLOADS_ROOT, masterRel);

  const cached = await fs
    .readFile(masterAbs, "utf8")
    .then((s) => (s.includes("#EXT-X-STREAM-INF") ? s : null))
    .catch(() => null);
  if (cached) {
    return { masterPath: masterRel, generated: false, renditions: parseMaster(cached) };
  }

  // Sumber: pakai versi H.264 bila sudah ada (lebih cepat), jika tidak berkas asli.
  const candidates = [media.previewPath, media.storagePath].filter(Boolean) as string[];
  let source: string | null = null;
  for (const rel of candidates) {
    const abs = resolveStoredPath(rel);
    const ok = await fs
      .stat(abs)
      .then((s) => s.isFile() && s.size > 1024)
      .catch(() => false);
    if (ok) {
      source = abs;
      break;
    }
  }
  if (!source) throw new Error("Berkas sumber tidak ada");

  const pending = inFlight.get(mediaId);
  if (pending) {
    const renditions = await pending;
    return { masterPath: masterRel, generated: false, renditions };
  }

  const job = (async () => {
    if (!ffmpegPath) throw new Error("ffmpeg tidak tersedia");
    await fs.rm(dirAbs, { recursive: true, force: true });
    await fs.mkdir(dirAbs, { recursive: true });

    const height = await probeHeight(source);
    const fps = await probeFps(source);
    const targets = chooseRenditions(height || 480);
    const gop = Math.max(24, Math.round(fps * 4));

    // Durasi sumber (untuk menghitung bitrate nyata playlist).
    const probe = await execFileAsync(ffmpegPath, ["-hide_banner", "-i", source], {
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
    }).catch((err: { stderr?: string }) => ({ stderr: err?.stderr ?? "" }));
    const dm = String(probe.stderr).match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
    const seconds = dm ? Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]) : 0;

    const renditions: Array<{ name: string; height: number; bandwidth: number }> = [];
    for (const targetHeight of targets) {
      const name = `v${targetHeight}`;
      await execFileAsync(
        ffmpegPath,
        [
          "-y", "-hide_banner", "-loglevel", "error",
          "-i", source,
          "-vf", `scale=-2:${targetHeight}`,
          "-c:v", "libx264", "-preset", "veryfast", "-crf", "22",
          "-profile:v", "main", "-level", "4.0", "-pix_fmt", "yuv420p",
          "-g", String(gop), "-keyint_min", String(gop), "-sc_threshold", "0",
          "-c:a", "aac", "-b:a", "96k", "-ac", "2",
          "-f", "hls", "-hls_time", "4", "-hls_playlist_type", "vod",
          "-hls_flags", "independent_segments",
          "-hls_segment_filename", path.join(dirAbs, `${name}_%03d.ts`),
          path.join(dirAbs, `${name}.m3u8`),
        ],
        { timeout: 60 * 60_000, maxBuffer: 8 * 1024 * 1024 }
      );

      const files = await fs.readdir(dirAbs);
      let bytes = 0;
      for (const f of files) {
        if (f.startsWith(`${name}_`) && f.endsWith(".ts")) {
          bytes += (await fs.stat(path.join(dirAbs, f))).size;
        }
      }
      const bandwidth = seconds > 0 ? Math.round((bytes * 8) / seconds) : 500_000;
      renditions.push({ name, height: targetHeight, bandwidth });
    }

    const lines = ["#EXTM3U", "#EXT-X-VERSION:3"];
    for (const r of renditions) {
      const width = Math.round(((r.height * 16) / 9) / 2) * 2;
      lines.push(
        `#EXT-X-STREAM-INF:BANDWIDTH=${r.bandwidth},RESOLUTION=${width}x${r.height},CODECS="avc1.4d401f,mp4a.40.2"`
      );
      lines.push(`${r.name}.m3u8`);
    }
    await fs.writeFile(masterAbs, lines.join("\n") + "\n", "utf8");

    return renditions;
  })();

  inFlight.set(mediaId, job);
  try {
    const renditions = await job;
    return { masterPath: masterRel, generated: true, renditions };
  } finally {
    inFlight.delete(mediaId);
  }
}

function parseMaster(content: string): Array<{ name: string; height: number; bandwidth: number }> {
  const out: Array<{ name: string; height: number; bandwidth: number }> = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith("#EXT-X-STREAM-INF")) continue;
    const bw = Number(line.match(/BANDWIDTH=(\d+)/)?.[1] ?? 0);
    const res = line.match(/RESOLUTION=(\d+)x(\d+)/);
    const height = res ? Number(res[2]) : 0;
    const next = (lines[i + 1] ?? "").trim();
    if (next) out.push({ name: next.replace(/\.m3u8$/, ""), height, bandwidth: bw });
  }
  return out;
}
