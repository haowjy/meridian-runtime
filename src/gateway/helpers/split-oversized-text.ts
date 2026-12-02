export function splitOversizedText(text: string, fits: (piece: string) => boolean): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (start < text.length) {
    let lo = 1;
    let hi = text.length - start;
    let best = 0;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (fits(text.slice(start, start + mid))) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best === 0) {
      pieces.push(text.slice(start));
      break;
    }
    let end = start + best;
    if (end < text.length) {
      // Never split between a UTF-16 high and low surrogate.
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff && end - start > 1) end--;
      const floor = start + Math.floor((end - start) * 0.8);
      const newline = text.lastIndexOf("\n", end - 1);
      if (newline >= floor) end = newline + 1;
    }
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces;
}
