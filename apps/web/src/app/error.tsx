"use client";

export default function ErrorBoundary({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main className="wrap" style={{ paddingTop: 48 }}>
      <div className="panel">
        <h2>Something went wrong</h2>
        <p className="dim mono">{error?.message || "Unexpected rendering error."}</p>
        <button onClick={() => reset()} style={{ marginTop: 12 }}>
          Try again
        </button>
      </div>
    </main>
  );
}
