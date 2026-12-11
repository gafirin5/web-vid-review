import type { NextRequest } from "next/server";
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

  const limited = limitByIp(request, "web-version", 120, 10 * 60_000);
  if (!limited.ok) {
    return jsonError(
      `Terlalu banyak permintaan konversi — coba lagi dalam ${limited.retryAfterSeconds} detik`,
      429
    );
  }

  try {
    const result = await ensureWebVersion(id);
    // WAJIB relatif: di balik tunnel/proxy, request.url berisi host internal
    // (mis. http://localhost:3000) sehingga redirect absolut akan mengirim
    // browser pengguna ke localhost miliknya sendiri.
    const location = `/api/files/${result.previewPath}`;
    return new Response(null, {
      status: 302,
      headers: {
        location,
        "x-web-version": result.generated
          ? "generated"
          : result.transcoded
            ? "cached"
            : "original",
      },
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const status = message === "Media tidak ditemukan" ? 404 : 422;
    return jsonError(`Gagal menyiapkan versi web: ${message}`, status);
  }
}
