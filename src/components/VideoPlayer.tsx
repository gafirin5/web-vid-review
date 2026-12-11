"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type RefObject,
  type SyntheticEvent,
} from "react";
import { Download, ExternalLink, FileWarning } from "lucide-react";

/**
 * Player video dengan fallback bila browser tidak bisa men-decode codec
 * (paling sering HEVC/H.265 di Chrome/Firefox). `canPlayType()` saja tidak
 * cukup karena beberapa platform menjawab "maybe" lalu tetap gagal decode.
 *
 * Dua jalur deteksi, karena `onError` saja tidak memadai:
 *  1. `onError` untuk kegagalan yang terjadi setelah React terpasang.
 *  2. Pemeriksaan langsung pada elemen setelah mount, sebab video mulai
 *     dimuat saat SSR dan kegagalan codec sering terjadi SEBELUM hidrasi
 *     selesai — pada kasus itu event `error` sudah lewat dan handler belum ada.
 */
export interface VideoPlayerProps {
  src: string;
  /**
   * URL versi web (H.264/MP4). Cadangan bila HLS tidak tersedia/gagal.
   */
  webVersionSrc?: string;
  /**
   * URL playlist HLS multi-kualitas (master.m3u8). Bila ada, player memakai
   * HLS seperti YouTube: kualitas menyesuaikan perangkat & jaringan.
   */
  hlsSrc?: string;
  poster?: string | null;
  /** Class untuk elemen <video> (ukuran/rounded, dsb). */
  videoClassName?: string;
  /** Class untuk panel fallback. */
  fallbackClassName?: string;
  muted?: boolean;
  playsInline?: boolean;
  /**
   * Ref ke elemen <video>. Dipakai halaman A/B yang butuh sinkronisasi
   * lewat dua elemen video sekaligus.
   */
  videoRef?: RefObject<HTMLVideoElement | null>;
  onTimeUpdate?: ComponentProps<"video">["onTimeUpdate"];
  /** Dipanggil saat player gagal memutar (true) atau pulih (false). */
  onUnsupportedChange?: (unsupported: boolean) => void;
  /** Tampilan ringkas untuk grid A/B. */
  compact?: boolean;
  /** Nama file untuk atribut download. */
  fileName?: string;
}

function errorMessage(code: number): string {
  if (code === 6) {
    return "File ini tidak memiliki track video yang bisa dibaca browser ini. Kemungkinan codec-nya tidak dikenali (mis. MPEG-4 Part 2, AV1 versi lama, atau H.264 dengan profil tak lazim), padahal biasanya tersedia track audio — itu sebabnya player seolah berjalan tanpa gambar.";
  }
  if (code === 5) {
    return "Video berjalan tetapi gambar tidak muncul — decoder browser gagal menampilkan frame.";
  }
  if (code === 3) {
    return "Browser gagal men-decode video ini — codec-nya tidak didukung (kemungkinan HEVC/H.265).";
  }
  if (code === 4) {
    return "Browser tidak mendukung format atau codec video ini (kemungkinan HEVC/H.265).";
  }
  return "Video ini tidak bisa diputar di browser ini (kemungkinan codec HEVC/H.265).";
}

export default function VideoPlayer({
  src,
  webVersionSrc,
  hlsSrc,
  poster,
  videoClassName,
  fallbackClassName,
  muted,
  playsInline,
  videoRef,
  onTimeUpdate,
  onUnsupportedChange,
  compact = false,
  fileName,
}: VideoPlayerProps) {
  const [errorCode, setErrorCode] = useState<number | null>(null);
  const [diag, setDiag] = useState<string | null>(null);
  // Sumber utama = versi web (H.264) bila tersedia. Server yang menjamin
  // kompatibilitas, jadi hasilnya sama di semua perangkat tanpa bergantung
  // pada deteksi codec di browser.
  const [stage, setStage] = useState<"hls" | "mp4" | "original">(
    hlsSrc ? "hls" : webVersionSrc ? "mp4" : "original"
  );
  const innerRef = useRef<HTMLVideoElement | null>(null);
  const attempts = useRef(0);
  const [slowLoad, setSlowLoad] = useState(false);
  const currentSrc =
    stage === "mp4" && webVersionSrc ? webVersionSrc : stage === "original" || !webVersionSrc ? src : undefined;

  /** Ringkasan keadaan teknis saat gagal — untuk dilaporkan ke admin. */
  const describe = useCallback((el: HTMLVideoElement | null) => {
    if (!el) return "elemen video tidak ada";
    const probe = document.createElement("video");
    const canAvc = probe.canPlayType('video/mp4; codecs="avc1.42E01E"') || "(kosong)";
    const canHevc =
      probe.canPlayType('video/mp4; codecs="hvc1"') ||
      probe.canPlayType('video/mp4; codecs="hev1"') ||
      "(kosong)";
    return [
      `error=${el.error?.code ?? "-"}${el.error?.message ? ` (${el.error.message})` : ""}`,
      `readyState=${el.readyState}`,
      `networkState=${el.networkState}`,
      `videoWidth=${el.videoWidth}`,
      `duration=${Number.isFinite(el.duration) ? el.duration.toFixed(1) : "-"}`,
      `canPlayType(avc1)=${canAvc}`,
      `canPlayType(hevc)=${canHevc}`,
      `jenis=${el.currentSrc.startsWith(location.origin) ? "same-origin" : "remote"}`,
      `ua=${navigator.userAgent.slice(0, 120)}`,
    ].join(" · ");
  }, []);

  const setElement = useCallback(
    (el: HTMLVideoElement | null) => {
      innerRef.current = el;
      if (videoRef) videoRef.current = el;
    },
    [videoRef]
  );

  const fail = useCallback(
    (code: number) => {
      // Satu kali percobaan cadangan: kalau versi web gagal, coba berkas asli
      // (dan sebaliknya). Setelah keduanya gagal, tampilkan panel fallback.
      if (stage === "hls" && attempts.current === 0) {
        attempts.current = 1;
        setStage(webVersionSrc ? "mp4" : "original");
        return;
      }
      if (stage === "mp4" && webVersionSrc) {
        setStage("original");
        return;
      }
      setErrorCode((prev) => prev ?? code);
      setDiag((prev) => prev ?? describe(innerRef.current));
      onUnsupportedChange?.(true);
    },
    [describe, onUnsupportedChange, stage, webVersionSrc]
  );

  // Lampirkan HLS (multi-kualitas) bila stage = "hls".
  useEffect(() => {
    if (stage !== "hls" || !hlsSrc) return;
    const el = innerRef.current;
    if (!el) return;

    let cancelled = false;
    let instance: { destroy: () => void } | null = null;

    void (async () => {
      const mod = await import("hls.js");
      const Hls = mod.default;
      if (cancelled) return;

      if (Hls.isSupported()) {
        const hls = new Hls({ enableWorker: true });
        instance = hls;
        hls.on(Hls.Events.ERROR, (_event: unknown, data: { fatal?: boolean }) => {
          if (data?.fatal) fail(5);
        });
        hls.loadSource(hlsSrc);
        hls.attachMedia(el);
      } else if (el.canPlayType("application/vnd.apple.mpegurl")) {
        // Safari/iOS: HLS diputar native.
        el.src = hlsSrc;
      } else {
        fail(5);
      }
    })();

    return () => {
      cancelled = true;
      instance?.destroy();
    };
  }, [stage, hlsSrc, fail]);

  // Notifikasi hanya muncul bila pemuatan memang lambat (mis. transcode
  // pertama kali di server), bukan sebagai banner permanen.
  useEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    setSlowLoad(false);
    const stop = setTimeout(() => {
      if (el.readyState < 2) setSlowLoad(true);
    }, 3000);
    const clear = () => setSlowLoad(false);
    el.addEventListener("loadeddata", clear);
    el.addEventListener("canplay", clear);
    return () => {
      clearTimeout(stop);
      el.removeEventListener("loadeddata", clear);
      el.removeEventListener("canplay", clear);
    };
  }, [currentSrc]);

  // Tangkap kegagalan yang sudah terjadi sebelum hidrasi (race paling umum
  // untuk HEVC: elemen video sudah errorCode 4 saat React baru terpasang).
  // Sekaligus deteksi kasus paling licik: browser TIDAK melaporkan error,
  // durasi terbaca, readyState penuh, tetapi videoWidth tetap 0 — artinya
  // tidak ada track video yang berhasil diurai (codec tak dikenali).
  useEffect(() => {
    const el = innerRef.current;
    if (!el) return;

    const check = () => {
      const error = el.error;
      if (error) {
        fail(error.code || 4);
        return true;
      }
      const metadataReady = el.readyState >= 1;
      const hasDuration = Number.isFinite(el.duration) && el.duration > 0;
      if (metadataReady && hasDuration && el.videoWidth === 0) {
        fail(6);
        return true;
      }
      return false;
    };

    if (check()) return;

    const timer = setInterval(() => {
      if (check()) clearInterval(timer);
    }, 250);
    const stop = setTimeout(() => clearInterval(timer), 10_000);

    return () => {
      clearInterval(timer);
      clearTimeout(stop);
    };
  }, [fail, currentSrc]);

  const handleError = useCallback(
    (event: SyntheticEvent<HTMLVideoElement>) => {
      fail(event.currentTarget.error?.code ?? 4);
    },
    [fail]
  );

  /**
   * Kasus "diklik play tapi tidak terjadi apa-apa": sebagian browser tidak
   * memicu `error` maupun memutar frame. Setelah gestur pengguna, tunggu
   * beberapa detik lalu nilai: sudah main tapi tidak ada kemajuan/frame?
   */
  const gestureTimer = useRef<number>(-1);
  useEffect(() => () => window.clearTimeout(gestureTimer.current), []);

  const handleGesture = useCallback(() => {
    window.clearTimeout(gestureTimer.current);
    gestureTimer.current = window.setTimeout(() => {
      const el = innerRef.current;
      if (!el) return;
      if (el.error) {
        fail(el.error.code || 4);
        return;
      }
      const playing = !el.paused;
      const noProgress = el.currentTime < 0.15 && el.readyState < 3;
      const noFrames = el.videoWidth === 0;
      if (playing && (noProgress || noFrames)) fail(5);
    }, 8000);
  }, [fail]);

  /**
   * Penjaga "frame macet": sebagian decoder melaporkan sukses (tanpa error)
   * tetapi tidak pernah menampilkan gambar — waktu berjalan, layar tetap
   * poster/abu-abu. Deteksi: currentTime maju tapi tidak ada frame baru
   * selama beberapa detik.
   */
  useEffect(() => {
    const el = innerRef.current;
    if (!el) return;

    let playing = false;
    let lastFrameAt = Date.now();
    let lastTime = -1;
    let raf = 0;

    const mark = () => {
      lastFrameAt = Date.now();
    };

    const supportsRvfc = typeof el.requestVideoFrameCallback === "function";
    const tick = () => {
      mark();
      if (supportsRvfc) raf = el.requestVideoFrameCallback(tick);
    };
    if (supportsRvfc) raf = el.requestVideoFrameCallback(tick);

    const onPlay = () => {
      playing = true;
      lastFrameAt = Date.now();
      lastTime = el.currentTime;
    };
    const onPause = () => {
      playing = false;
    };
    const onSeeking = () => {
      lastFrameAt = Date.now();
    };

    el.addEventListener("play", onPlay);
    el.addEventListener("pause", onPause);
    el.addEventListener("seeking", onSeeking);

    const timer = setInterval(() => {
      if (!playing) {
        lastFrameAt = Date.now();
        return;
      }
      // Jangan salah tuduh saat tab tidak terlihat (frame callback berhenti).
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        lastFrameAt = Date.now();
        return;
      }
      const advanced = el.currentTime > lastTime + 0.2;
      lastTime = el.currentTime;
      // Masih buffering: waktu tidak maju, bukan frame macet.
      if (!advanced) {
        lastFrameAt = Date.now();
        return;
      }
      if (Date.now() - lastFrameAt > 4000) fail(5);
    }, 1000);

    return () => {
      clearInterval(timer);
      el.removeEventListener("play", onPlay);
      el.removeEventListener("pause", onPause);
      el.removeEventListener("seeking", onSeeking);
      if (supportsRvfc && el.cancelVideoFrameCallback) {
        try {
          el.cancelVideoFrameCallback(raf);
        } catch {
          /* noop */
        }
      }
    };
  }, [fail, currentSrc]);

  if (errorCode !== null) {
    return (
      <div
        className={
          fallbackClassName ??
          "flex flex-col items-center justify-center gap-3 bg-zinc-950 p-6 text-center"
        }
      >
        {poster ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={poster}
            alt=""
            className={
              compact
                ? "max-h-[45vh] w-full object-contain opacity-60"
                : "max-h-[50vh] w-full object-contain opacity-60"
            }
          />
        ) : (
          <FileWarning className={compact ? "size-6 text-amber-400" : "size-9 text-amber-400"} />
        )}
        <p className={compact ? "text-xs text-zinc-400" : "max-w-md text-sm text-zinc-400"}>
          {errorMessage(errorCode)}
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <a
            href={src}
            download={fileName}
            className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-violet-500"
          >
            <Download className="size-3.5" /> Unduh video
          </a>
          <a
            href={src}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 px-3 py-1.5 text-xs font-medium text-zinc-300 transition-colors hover:bg-zinc-800"
          >
            <ExternalLink className="size-3.5" /> Buka di tab baru
          </a>
        </div>
        {!compact && (
          <p className="text-xs text-zinc-600">
            Safari (macOS/iOS) atau VLC biasanya bisa memutar HEVC.
          </p>
        )}
        {diag && (
          <details className="mt-1 w-full max-w-xl text-left">
            <summary className="cursor-pointer text-center text-[11px] text-zinc-500">
              Detail teknis (untuk laporan)
            </summary>
            <pre className="mt-2 w-full select-all overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900 p-2 text-[10px] leading-relaxed text-zinc-400">
              {diag}
            </pre>
          </details>
        )}
      </div>
    );
  }

  return (
    <>
      <video
        ref={setElement}
        controls={!compact}
        preload="metadata"
        className={videoClassName}
        src={currentSrc}
        poster={poster ?? undefined}
        muted={muted}
        playsInline={playsInline}
        onTimeUpdate={onTimeUpdate}
        onError={handleError}
        onClick={handleGesture}
        onPlay={handleGesture}
      />
      {slowLoad && (
        <p className="bg-zinc-900 px-3 py-2 text-center text-[11px] text-amber-300">
          Menyiapkan versi kompatibel dari server — pemutaran pertama bisa memakan waktu.
        </p>
      )}
    </>
  );
}
