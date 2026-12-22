/** A quiet inline trend line. Gaps stay gaps: hours without an answer are not drawn. */
export function MiniSparkline({ data, width = 80, height = 28 }: { data: (number | null)[]; width?: number; height?: number }) {
  const known = data.filter((v): v is number => v !== null);
  if (known.length < 2) return <span className="text-xs text-muted-foreground">No data yet</span>;
  const low = Math.min(...known);
  const span = Math.max(Math.max(...known) - low, low * 0.2, 1);
  let pen = 'M';
  const path = data
    .map((value, i) => {
      if (value === null) {
        pen = 'M';
        return '';
      }
      const point = `${pen}${((i / (data.length - 1)) * width).toFixed(1)},${(height - 3 - ((value - low) / span) * (height - 6)).toFixed(1)}`;
      pen = 'L';
      return point;
    })
    .join('');
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <path d={path} fill="none" stroke="var(--foreground)" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}
