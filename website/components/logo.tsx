/** A table of rows with one tenant's row in reach. */
export function Logo({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <path d="M7 3h18v5H7zM7 24h18v5H7z" fill="currentColor" opacity=".3" />
      <path d="M7 13.5h18v5H7z" fill="var(--own)" />
      <path d="M6 11H2v10h4M26 11h4v10h-4" fill="none" stroke="currentColor" strokeWidth="2.5" />
    </svg>
  );
}
