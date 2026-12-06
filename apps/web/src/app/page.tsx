import { CORE_VERSION } from "@transmitracker/core";

export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center px-6 py-16">
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-8 shadow-lg">
        <p className="text-xs font-medium uppercase tracking-widest text-emerald-400">
          Plane 1 - Web PWA
        </p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight text-zinc-50">
          TransMiTracker
        </h1>
        <p className="mt-3 text-sm leading-relaxed text-zinc-400">
          Personal, deterministic, self-hosted departure alert system for TransMilenio and SITP in
          Bogota, Colombia.
        </p>
        <div className="mt-6 flex items-center justify-between border-t border-zinc-800 pt-4 text-xs text-zinc-500">
          <span>Core v{CORE_VERSION}</span>
          <a
            href="/api/health"
            className="font-mono text-zinc-300 underline decoration-zinc-700 underline-offset-4 hover:text-emerald-400"
          >
            /api/health
          </a>
        </div>
      </div>
    </main>
  );
}
