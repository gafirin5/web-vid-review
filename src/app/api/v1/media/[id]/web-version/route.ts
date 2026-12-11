import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { jsonError } from "@/lib/http";
import { limitByIp } from "@/lib/rate-limit";
import { ensureWebVersion } from "@/services/transcode";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

/**
 * GET /api/v1/media/:id/web-version
 *
 * Mengarahkan ke versi MP4/H.264 yang bisa diputar semua browser.
 * Kalau berkas aslinya memakai codec yang tidak didukung browser (mis. HEVC),
 * file ditranscode sekali, hasilnya di-cache di `previews/` dan disimpan pada
 * `previewPath`. Permintaan berikutnya langsung dialihkan tanpa transcode.
 */
export async function GET(
  request: NextRequest,
  ctx: RouteContext<"/api/v1/media/[id]/web-version">
) {
  const { id } = await ctx.params;

  const limited = limitByIp(request, "web-version", 6, 10 * 60_000);
  if (!limited.ok) {
    return jsonError(
      `Terlalu banyak permintaan konversi — coba lagi dalam ${limited.retryAfterSeconds} detik`,
      429
    );
  }

  try {
    const result = await ensureWebVersion(id);
    const url = `/api/files/${result.previewPath}`;
    if (result.previewPath.endsWith(".mp4") && result.transcoded) {
      return NextResponse.redirect(new URL(url, request.url), {
        status: 302,
        headers: { "x-web-version": result.generated ? "generated" : "cached" },
      });
    }
    return NextResponse.redirect(new URL(url, request.url), { status: 302 });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const status = message === "Media tidak ditemukan" ? 404 : 422;
    return jsonError(`Gagal menyiapkan versi web: ${message}`, status);
  }
}
