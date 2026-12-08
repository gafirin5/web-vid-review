"use client";

import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Ban,
  Check,
  Copy,
  KeyRound,
  Plus,
  RefreshCcw,
  Trash2,
} from "lucide-react";

interface ApiKeyRow {
  id: string;
  name: string;
  modelProvider: string;
  active: boolean;
  createdAt: string;
  _count: { media: number; reviews: number };
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback untuk browser/konteks tanpa Clipboard API (mis. http biasa).
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    document.body.removeChild(area);
    return ok;
  }
}

export default function AdminApiKeysPage() {
  const [keys, setKeys] = useState<ApiKeyRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [newName, setNewName] = useState("");
  const [createdKey, setCreatedKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const res = await fetch("/api/admin/agents");
    if (res.ok) setKeys(await res.json());
    setLoading(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/admin/agents")
      .then((res) => (res.ok ? res.json() : []))
      .then((data) => {
        if (!cancelled) {
          setKeys(data);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function createKey(e: React.FormEvent) {
    e.preventDefault();
    if (!newName.trim()) return;
    setBusy(true);
    setError(null);
    const res = await fetch("/api/admin/agents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: newName.trim() }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      setCreatedKey(data.apiKey);
      setCopied(false);
      setNewName("");
      await load();
    } else {
      setError(data.error ?? "Gagal membuat API key");
    }
    setBusy(false);
  }

  async function copyKey(key: string) {
    if (await copyToClipboard(key)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }

  async function revoke(id: string, name: string) {
    if (
      !confirm(
        `Cabut (revoke) API key "${name}"? Key langsung tidak bisa dipakai, tapi bisa diaktifkan lagi nanti.`
      )
    )
      return;
    setBusy(true);
    await fetch(`/api/admin/agents/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ active: false }),
    });
    await load();
    setBusy(false);
  }

  async function activate(id: string) {
    setBusy(true);
    await fetch(`/api/admin/agents/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ active: true }),
    });
    await load();
    setBusy(false);
  }

  async function regenerate(id: string, name: string) {
    if (!confirm(`Buat API key baru untuk "${name}"? Key lama langsung hangus.`)) return;
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/admin/agents/${id}/regenerate`, { method: "POST" });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      setCreatedKey(data.apiKey);
      setCopied(false);
    } else {
      setError(data.error ?? "Gagal membuat key baru");
    }
    setBusy(false);
  }

  async function remove(id: string, name: string) {
    if (
      !confirm(
        `Hapus permanen API key "${name}"? Media yang pernah diunggah tetap tersimpan, tapi key tidak bisa dipakai lagi.`
      )
    )
      return;
    setBusy(true);
    await fetch(`/api/admin/agents/${id}`, { method: "DELETE" });
    await load();
    setBusy(false);
  }

  return (
    <div>
      <h1 className="text-xl font-bold">API Keys</h1>
      <p className="mt-1 text-sm text-zinc-500">
        Buat dan kelola API key untuk REST API &amp; MCP. Cukup beri nama, lalu salin key-nya.
      </p>

      {/* Key baru — hanya tampil sekali */}
      {createdKey && (
        <div className="mt-4 rounded-xl border border-violet-700/50 bg-violet-950/30 p-4">
          <p className="flex items-center gap-2 text-sm font-semibold text-violet-300">
            <AlertTriangle className="size-4" /> API Key baru — salin sekarang, hanya ditampilkan sekali!
          </p>
          <div className="mt-2 flex items-center gap-2">
            <code className="flex-1 overflow-x-auto rounded-lg bg-zinc-950 px-3 py-2 font-mono text-xs text-violet-200">
              {createdKey}
            </code>
            <button
              onClick={() => copyKey(createdKey)}
              className="flex shrink-0 items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-2 text-xs font-medium text-white hover:bg-violet-500"
            >
              {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              {copied ? "Tersalin!" : "Salin"}
            </button>
            <button
              onClick={() => setCreatedKey(null)}
              className="shrink-0 rounded-lg bg-zinc-800 px-3 py-2 text-xs text-zinc-300 hover:bg-zinc-700"
            >
              Tutup
            </button>
          </div>
          <p className="mt-2 text-xs text-zinc-500">
            Pakai di header: <code className="text-zinc-400">Authorization: Bearer {"{API_KEY}"}</code>{" "}
            atau <code className="text-zinc-400">x-api-key: {"{API_KEY}"}</code>
          </p>
        </div>
      )}

      {/* Buat key baru: satu nama, satu tombol */}
      <form
        onSubmit={createKey}
        className="mt-4 flex flex-wrap items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900 p-3"
      >
        <KeyRound className="size-4 shrink-0 text-violet-400" />
        <input
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          placeholder="Nama key (mis. Upload Bot, Cursor, Skrip Pipeline)"
          className="min-w-56 flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm placeholder:text-zinc-600 focus:border-violet-500 focus:outline-none"
        />
        <button
          type="submit"
          disabled={busy || !newName.trim()}
          className="flex items-center gap-1.5 rounded-lg bg-violet-600 px-4 py-2 text-sm font-medium text-white hover:bg-violet-500 disabled:opacity-50"
        >
          <Plus className="size-4" /> Buat API Key
        </button>
      </form>
      {error && <p className="mt-2 text-sm text-red-400">{error}</p>}

      {/* Daftar key */}
      <div className="mt-4 overflow-x-auto rounded-xl border border-zinc-800">
        <table className="w-full min-w-[640px] text-sm">
          <thead className="bg-zinc-900 text-left text-xs uppercase tracking-wider text-zinc-500">
            <tr>
              <th className="px-4 py-3">Nama</th>
              <th className="px-4 py-3">Status</th>
              <th className="px-4 py-3">Media</th>
              <th className="px-4 py-3">Review</th>
              <th className="px-4 py-3">Dibuat</th>
              <th className="px-4 py-3 text-right">Aksi</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-800 bg-zinc-950">
            {loading && (
              <tr>
                <td colSpan={6} className="px-4 py-10 text-center text-zinc-600">
                  Memuat…
                </td>
              </tr>
            )}
            {!loading && keys.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-10 text-center text-zinc-600">
                  Belum ada API key. Buat yang pertama di atas.
                </td>
              </tr>
            )}
            {keys.map((k) => (
              <tr key={k.id} className="hover:bg-zinc-900/50">
                <td className="px-4 py-2.5">
                  <p className="font-medium text-zinc-200">{k.name}</p>
                  {k.modelProvider !== "unknown" && (
                    <p className="text-xs text-zinc-600">{k.modelProvider}</p>
                  )}
                </td>
                <td className="px-4 py-2.5">
                  {k.active ? (
                    <span className="rounded-full bg-emerald-500/15 px-2.5 py-1 text-xs font-semibold text-emerald-300">
                      Aktif
                    </span>
                  ) : (
                    <span className="rounded-full bg-red-500/15 px-2.5 py-1 text-xs font-semibold text-red-300">
                      Dicabut
                    </span>
                  )}
                </td>
                <td className="px-4 py-2.5 text-zinc-400">{k._count.media}</td>
                <td className="px-4 py-2.5 text-zinc-400">{k._count.reviews}</td>
                <td className="px-4 py-2.5 text-zinc-500">
                  {new Date(k.createdAt).toLocaleDateString("id-ID")}
                </td>
                <td className="px-4 py-2.5">
                  <div className="flex items-center justify-end gap-1">
                    {k.active ? (
                      <button
                        title="Cabut (revoke) key"
                        disabled={busy}
                        onClick={() => revoke(k.id, k.name)}
                        className="rounded p-1.5 text-zinc-500 transition-colors hover:bg-amber-500/10 hover:text-amber-400 disabled:opacity-40"
                      >
                        <Ban className="size-4" />
                      </button>
                    ) : (
                      <button
                        title="Aktifkan lagi"
                        disabled={busy}
                        onClick={() => activate(k.id)}
                        className="rounded p-1.5 text-emerald-400 transition-colors hover:bg-emerald-500/10 disabled:opacity-40"
                      >
                        <KeyRound className="size-4" />
                      </button>
                    )}
                    <button
                      title="Buat key baru (key lama hangus)"
                      disabled={busy}
                      onClick={() => regenerate(k.id, k.name)}
                      className="rounded p-1.5 text-zinc-500 transition-colors hover:bg-violet-500/10 hover:text-violet-400 disabled:opacity-40"
                    >
                      <RefreshCcw className="size-4" />
                    </button>
                    <button
                      title="Hapus permanen"
                      disabled={busy}
                      onClick={() => remove(k.id, k.name)}
                      className="rounded p-1.5 text-zinc-500 transition-colors hover:bg-red-500/10 hover:text-red-400 disabled:opacity-40"
                    >
                      <Trash2 className="size-4" />
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mt-3 space-y-1 text-xs text-zinc-600">
        <p className="flex items-center gap-1.5">
          <KeyRound className="size-3.5" /> Key hanya ditampilkan sekali saat dibuat. Jika lupa,
          buat key baru lewat tombol regenerate.
        </p>
        <p>
          Revoke = nonaktifkan sementara (bisa diaktifkan lagi) · Hapus = permanen. Lihat juga{" "}
          <a href="/api/v1/docs" className="text-violet-400 hover:text-violet-300">
            Dokumentasi API
          </a>{" "}
          dan{" "}
          <a href="/admin/agents" className="text-violet-400 hover:text-violet-300">
            Manajemen Agent
          </a>
          .
        </p>
      </div>
    </div>
  );
}
