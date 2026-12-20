const esc = (s) => String(s).replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function toGPX(route, peakName) {
  const seg = (pts) => pts.map(([la, lo, z]) =>
    `      <trkpt lat="${la.toFixed(6)}" lon="${lo.toFixed(6)}"><ele>${z.toFixed(1)}</ele></trkpt>`).join('\n');
  const name = `${peakName} via ${route.start.name}`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Summit Route Finder" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>${esc(name)}</name></metadata>
  <wpt lat="${route.ascent.pts[0][0].toFixed(6)}" lon="${route.ascent.pts[0][1].toFixed(6)}"><name>${esc(route.start.name)}</name></wpt>
  <wpt lat="${route.descent.pts[0][0].toFixed(6)}" lon="${route.descent.pts[0][1].toFixed(6)}"><name>${esc(peakName)}</name></wpt>
  <trk><name>${esc(name)} (ascent)</name><trkseg>
${seg(route.ascent.pts)}
  </trkseg></trk>
  <trk><name>${esc(name)} (descent)</name><trkseg>
${seg(route.descent.pts)}
  </trkseg></trk>
</gpx>
`;
}

export function download(filename, text, type = 'application/gpx+xml') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
