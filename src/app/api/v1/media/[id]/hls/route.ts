import type { NextRequest } from "next/server";
import { jsonError } from "@/lib/http";
import { limitByIp } from "@/lib/rate-limit";
import { ensureHls } from "@/services/hls";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

/**
 * GET /api/v1/media/:id/hls
 * Arahkan ke playlist master HLS multi-kualitas (seperti YouTube): server
 * menyiapkan beberapa varian resolusi sekali, lalu player memilih yang cocok
 * dengan perangkat dan kecepatan jaringan.
 */
export async function GET(
  request: NextRequest,
  ctx: RouteContext<"/api/v1/media/[id]/hls">
) {
  const { id } = await ctx.params;

  const limited = limitByIp(request, "hls", 60, 10 * 60_000);
  if (!limited.ok) {
    return jsonError(
      `Terlalu banyak permintaan HLS — coba lagi dalam ${limited.retryAfterSeconds} detik`,
      429
    );
  }

  try {
    const result = await ensureHls(id);
    // Relatif: di balik tunnel/proxy request.url memuat host internal.
    return new Response(null, {
      status: 302,
      headers: {
        location: `/api/files/${result.masterPath}`,
        "x-hls": result.generated ? "generated" : "cached",
        "x-hls-renditions": result.renditions.map((r) => r.height).join(","),
      },
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return jsonError(`Gagal menyiapkan HLS: ${message}`, 422);
  }
}
