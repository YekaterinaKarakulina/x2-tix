// A paid order's e-tickets as a PDF the buyer downloads: one A6 page a seat, with the event, its
// date and venue, the seat, its category and price, and the QR code of the check's address.
//
// The browser makes the file, from the order the front gave it, so the order's claim goes
// nowhere new.  The text is DejaVu Sans, cut to Latin and Cyrillic (public/fonts), since the
// PDF's standard fonts hold no Cyrillic.  The page loads jsPDF and the fonts only when the
// buyer asks for the file.

import type { Event } from './model'
import type { Order } from './service'
import { WhenText } from './home'
import { CheckUrl, QrModules } from './qr'

const W = 105 // A6, in mm
const M = 8 // the margin
const ACCENT: [number, number, number] = [2, 132, 199] // the site's sky blue, darker for paper
const GOLD: [number, number, number] = [150, 100, 0] // the buyer's seat, as the site's gold
const GREY: [number, number, number] = [90, 90, 100]

// The font file at PATH, as base64; a failed fetch rejects with its status.
async function Font(path: string): Promise<string> {
  const res = await fetch(path)
  if (!res.ok) throw new Error(`the PDF's font ${path} did not load: ${res.status}`)
  const bytes = new Uint8Array(await res.arrayBuffer())
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

// The file name of order O's tickets: tickets-<event>-<six characters of the order>.pdf.
export function PdfName(o: Order): string {
  return `tickets-${o.event}-${o.order.slice(1, 7)}.pdf`
}

// Make the PDF of paid order O of event EV, with CATEGORY naming each seat's category, and
// hand it to the browser as a download.
export async function DownloadTickets(o: Order, ev: Event | undefined, category: (id: string) => string): Promise<void> {
  const tickets = o.seats.filter((x) => x.code)
  if (o.state !== 'confirmed' || !tickets.length) throw new Error('the order has no tickets')
  const [{ jsPDF }, regular, bold] = await Promise.all([import('jspdf'), Font('fonts/DejaVuSans-ticket.ttf'), Font('fonts/DejaVuSans-Bold-ticket.ttf')])
  const doc = new jsPDF({ unit: 'mm', format: 'a6', orientation: 'portrait' })
  doc.addFileToVFS('DejaVuSans.ttf', regular)
  doc.addFont('DejaVuSans.ttf', 'DejaVu', 'normal')
  doc.addFileToVFS('DejaVuSans-Bold.ttf', bold)
  doc.addFont('DejaVuSans-Bold.ttf', 'DejaVu', 'bold')
  const title = ev?.title ?? o.event
  doc.setProperties({ title: `Tickets: ${title}`, creator: 'x2-tix' })
  tickets.forEach((x, i) => {
    if (i) doc.addPage()
    // the band
    doc.setFillColor(...ACCENT)
    doc.rect(0, 0, W, 13, 'F')
    doc.setTextColor(255, 255, 255)
    doc.setFont('DejaVu', 'bold')
    doc.setFontSize(11)
    doc.text('x2-tix · TICKET', M, 8.5)
    doc.setFont('DejaVu', 'normal')
    doc.setFontSize(9)
    doc.text(`${i + 1} / ${tickets.length}`, W - M, 8.5, { align: 'right' })
    // the event
    let y = 23
    doc.setTextColor(0, 0, 0)
    doc.setFont('DejaVu', 'bold')
    doc.setFontSize(15)
    const lines: string[] = doc.splitTextToSize(title, W - 2 * M).slice(0, 2)
    doc.text(lines, M, y)
    y += lines.length * 6.5
    doc.setFont('DejaVu', 'normal')
    doc.setFontSize(10)
    doc.setTextColor(...GREY)
    if (ev) {
      doc.text(WhenText(ev), M, y)
      y += 5
      doc.text(doc.splitTextToSize(ev.venue, W - 2 * M).slice(0, 1), M, y)
      y += 8
    }
    // the seat
    doc.setTextColor(...GOLD)
    doc.setFont('DejaVu', 'bold')
    doc.setFontSize(14)
    doc.text(x.label, M, y)
    y += 5.5
    doc.setTextColor(...GREY)
    doc.setFont('DejaVu', 'normal')
    doc.setFontSize(10)
    doc.text(`${category(x.category)} · ${x.price} ${o.currency}`, M, y)
    // the QR code, 58 mm wide, centred
    const m = QrModules(CheckUrl(x.code!))
    const size = 58
    const cell = size / m.length
    const qx = (W - size) / 2
    const qy = Math.max(y + 5, 74)
    doc.setFillColor(0, 0, 0)
    m.forEach((row, r) => row.forEach((dark, c) => {
      if (dark) doc.rect(qx + c * cell, qy + r * cell, cell + 0.01, cell + 0.01, 'F')
    }))
    // the code, and how to use the ticket
    doc.setFontSize(6.5)
    doc.text(x.code!, W / 2, qy + size + 4.5, { align: 'center', maxWidth: W - 2 * M })
    doc.setFontSize(8)
    doc.setTextColor(0, 0, 0)
    doc.text('Show this code at the entrance; it admits one person.', W / 2, qy + size + 10, { align: 'center', maxWidth: W - 2 * M })
  })
  doc.save(PdfName(o))
}
