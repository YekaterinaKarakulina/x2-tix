// A ticket's QR code: the address it holds, its modules, and its drawing as an SVG.  The
// e-tickets page (orders.ts) and the PDF (ticketpdf.ts) draw the same modules.

import qrcode from 'qrcode-generator'

// The address a ticket's QR code holds: this site's check page of CODE.
export function CheckUrl(code: string): string {
  return `${location.origin}${location.pathname}?check=${encodeURIComponent(code)}`
}

// The modules of a QR code of TEXT, at error correction M: row by row, true for a dark one.
export function QrModules(text: string): boolean[][] {
  const q = qrcode(0, 'M')
  q.addData(text)
  q.make()
  const n = q.getModuleCount()
  return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => q.isDark(r, c)))
}

// A QR code of TEXT as an SVG, black on white with a four-module margin.
export function QrSvg(text: string): SVGSVGElement {
  const m = QrModules(text)
  const size = m.length + 8
  let d = ''
  m.forEach((row, r) => row.forEach((dark, c) => {
    if (dark) d += `M${c + 4} ${r + 4}h1v1h-1z`
  }))
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`)
  svg.setAttribute('class', 'qr')
  svg.setAttribute('shape-rendering', 'crispEdges')
  svg.innerHTML = `<rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000"/>`
  return svg
}
