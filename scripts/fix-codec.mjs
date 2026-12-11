#!/usr/bin/env node
/**
 * Perbaiki video yang tidak bisa diputar browser (mis. HEVC/H.265).
 *
 * Chrome/Firefox di desktop tidak punya decoder HEVC dan sering TIDAK
 * melaporkan error — hasilnya player seolah jalan tanpa gambar
 * (readyState=4, videoWidth=0). Script ini men-transcode berkas seperti itu
 * ke H.264 sehingga bisa diputar semua browser, termasuk oleh build lama
 * aplikasi yang hanya memutar `storagePath`.
 *
 * Pemakaian (dari root proyek):
 *   node scripts/fix-codec.mjs                 # lihat saja (dry-run)
 *   node scripts/fix-codec.mjs --apply         # transcode & ganti berkas
 *   node scripts/fix-codec.mjs --apply --all   # semua video, bukan hanya non-H.264
 *
 * Yang dilakukan saat --apply:
 *  1. Berkas asli dipindah ke backups/original-codec/<path> (tidak dihapus).
 *  2. Versi H.264 (max 1080p, faststart) menggantikan posisi berkas asli.
 *  3. Bila database SQLite ditemukan, sizeBytes/fileHash diperbarui.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";

const execFileAsync = promisify(execFile);

const ROOT = process.cwd();
const UPLOADS = path.join(ROOT, "uploads");
const BACKUP_DIR = path.join(ROOT, "backups", "original-codec");

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const FORCE_ALL = args.includes("--all");

/** Lokasi ffmpeg: pakai ffmpeg-static bila ada, kalau tidak dari PATH. */
async function ffmpegBinary() {
  try {
    const mod = await import("ffmpeg-static");
    const p = mod.default;
    if (p) {
      await fs.access(p);
      return p;
    }
  } catch {
    /* lanjut ke PATH */
  }
  return "ffmpeg";
}

async function listVideos(dir) {
  const out = [];
  async function walk(current) {
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(abs);
      else if (/\.(mp4|mov|m4v|webm|mkv)$/i.test(entry.name)) out.push(abs);
    }
  }
  await walk(dir);
  return out.sort();
}

async function detectCodec(ffmpeg, abs) {
  const run = (p) =>
    execFileAsync(p, ["-hide_banner", "-i", abs], {
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
    }).catch((err) => ({ stderr: err?.stderr ?? "" }));
  const { stderr } = await run(ffmpeg);
  const line = String(stderr)
    .split("\n")
    .find((l) => l.includes("Video:"));
  if (!line) return null;
  const m = line.match(/Video:\s*([a-z0-9]+)/i);
  return m ? m[1].toLowerCase() : null;
}

async function sha256(file) {
  const hash = crypto.createHash("sha256");
  const handle = await fs.open(file, "r");
  try {
    const stream = handle.createReadStream();
    for await (const chunk of stream) hash.update(chunk);
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

async function updateDb(abs, newSize, newHash) {
  // Cari database SQLite yang dipakai Prisma (file:./dev.db dsb).
  let envRaw = "";
  try {
    envRaw = await fs.readFile(path.join(ROOT, ".env"), "utf8");
  } catch {
    return "env-tidak-ada";
  }
  const m = envRaw.match(/DATABASE_URL\s*=\s*"?file:([^"\n]+)"?/);
  if (!m) return "bukan-sqlite";
  const dbFile = path.resolve(ROOT, m[1].trim());
  let rel = path.relative(UPLOADS, abs).split(path.sep).join("/");
  try {
    const { createRequire } = await import("node:module");
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(dbFile);
    const row = db
      .prepare("SELECT id FROM Media WHERE storagePath = ?")
      .get(rel) ?? null;
    if (!row) {
      db.close();
      return `tidak-ada-baris(${rel})`;
    }
    db.prepare("UPDATE Media SET sizeBytes = ?, fileHash = ? WHERE id = ?").run(
      newSize,
      newHash,
      row.id
    );
    db.close();
    return "diperbarui";
  } catch (err) {
    return `db-gagal: ${err.message}`;
  }
}

async function main() {
  const ffmpeg = await ffmpegBinary();
  const videos = await listVideos(UPLOADS);
  if (videos.length === 0) {
    console.log(`Tidak ada berkas video di ${UPLOADS}`);
    return;
  }

  console.log(`Memeriksa ${videos.length} berkas…\n`);
  const todo = [];
  for (const abs of videos) {
    const codec = await detectCodec(ffmpeg, abs);
    const rel = path.relative(ROOT, abs);
    if (!codec) {
      console.log(`  ?  ${rel} — codec tidak terbaca`);
      continue;
    }
    const needsFix = FORCE_ALL || codec !== "h264";
    if (needsFix) {
      todo.push({ abs, rel, codec });
      console.log(`  !  ${rel} — ${codec.toUpperCase()} (perlu transcode)`);
    } else {
      console.log(`  ok ${rel} — h264`);
    }
  }

  if (todo.length === 0) {
    console.log("\nSemua video sudah H.264. Tidak ada yang perlu diperbaiki.");
    return;
  }

  console.log(
    `\n${todo.length} berkas perlu ditranscode ke H.264.` +
      (APPLY ? "" : " Jalankan ulang dengan --apply untuk benar-benar mengubah.")
  );
  if (!APPLY) return;

  let done = 0;
  for (const item of todo) {
    const started = Date.now();
    const tmp = path.join(os.tmpdir(), `fix-${crypto.randomUUID()}.mp4`);
    process.stdout.write(`\n→ ${item.rel} (${item.codec})\n`);
    try {
      await execFileAsync(
        ffmpeg,
        [
          "-y", "-hide_banner", "-loglevel", "error",
          "-i", item.abs,
          "-vf", "scale='min(1920,iw)':-2",
          "-c:v", "libx264", "-profile:v", "high", "-level", "4.1",
          "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
          "-movflags", "+faststart",
          "-c:a", "aac", "-b:a", "128k",
          tmp,
        ],
        { timeout: 60 * 60_000, maxBuffer: 8 * 1024 * 1024 }
      );

      const outStat = await fs.stat(tmp);
      if (outStat.size < 1024) throw new Error("hasil transcode tidak valid");

      // Simpan berkas asli (tidak dihapus).
      const backup = path.join(BACKUP_DIR, path.relative(UPLOADS, item.abs));
      await fs.mkdir(path.dirname(backup), { recursive: true });
      await fs.copyFile(item.abs, backup);

      await fs.copyFile(tmp, item.abs);
      await fs.unlink(tmp).catch(() => {});

      const hash = await sha256(item.abs);
      const dbNote = await updateDb(item.abs, outStat.size, hash);
      done += 1;
      console.log(
        `   selesai dalam ${((Date.now() - started) / 1000).toFixed(0)} detik · ` +
          `${(outStat.size / 1024 / 1024).toFixed(1)} MB · db: ${dbNote}`
      );
    } catch (err) {
      console.log(`   GAGAL: ${err.message}`);
      await fs.unlink(tmp).catch(() => {});
    }
  }

  console.log(
    `\nSelesai: ${done}/${todo.length} berkas diperbaiki.` +
      `\nBerkas asli tersimpan di ${path.relative(ROOT, BACKUP_DIR)}/`
  );
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
