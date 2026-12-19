import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import PDFDocument from 'pdfkit';

export type ExportItem = {
  id: string; parentId: string | null; kind: string; kindLabel: string; label: string; provider: string | null;
  relation: string | null; note: string | null; status: string; author: string; createdAt: Date; decidedAt: Date | null;
  details?: { ownerName?: string; city?: string } | null; point?: { lat: number; lng: number } | null;
  /** JPEG of the linked image (QRIS picture, evidence photo), already re-encoded for the PDF. */
  image?: Buffer | null;
};
export type ExportData = {
  code: string; title: string; category: string; story: string; incidentDate: string | null; lossAmount: number | null;
  district: string | null; author: string; publishedAt: Date; generatedAt: Date; requester: string; url: string;
  items: ExportItem[]; evidence: { name: string; sha256: string | null; size: number; mime?: string; image?: Buffer | null }[];
  /** Set for a public-source room: where the information was found. There is no reporter, story or loss. */
  source?: { label: string; postedMonth: string; url: string } | null;
};

export const exportDisclaimer = 'Dokumen ini disusun dari laporan dan kontribusi pengguna ScamTracker. Isinya belum diverifikasi aparat ' +
  'dan bukan putusan hukum. Informasi berlabel "Usulan" belum disetujui pelapor atau moderator.';
export const sourceDisclaimer = 'Dokumen ini disusun dari unggahan publik yang dicatat tim ScamTracker beserta tambahan informasi dari pengguna. ' +
  'Ini bukan laporan langsung dari korban di ScamTracker, belum diverifikasi aparat, dan bukan putusan hukum. ' +
  'Setiap tambahan informasi menjadi tanggung jawab pengguna yang menambahkannya.';
const monthName = (month: string) => new Date(month + '-01T00:00:00Z').toLocaleDateString('id-ID', { timeZone: 'UTC', month: 'long', year: 'numeric' });

// Brand colours from BRAND_IDENTITY.md.
const C = { navy: '#0B1F2A', teal: '#0F766E', tealBright: '#0EA5A4', soft: '#D1F3F1', amber: '#F59E0B', slate: '#475569', border: '#E2E8F0',
  surface: '#F8FAFC', warnText: '#92400E', warnSurface: '#FFFBEB', danger: '#B91C1C' };
const kindColor: Record<string, string> = { BANK: '#1D4ED8', WALLET: '#7C3AED', QRIS: '#0F766E', PHONE: '#15803D', WEBSITE: '#B45309',
  SOCIAL: '#BE185D', PERSON: '#475569', LOCATION: '#0369A1', EVIDENCE: '#4338CA', NOTE: '#475569' };
const rupiah = (value: number) => 'Rp' + value.toLocaleString('id-ID');
const date = (value: Date) => value.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', dateStyle: 'long', timeStyle: 'short' }) + ' WIB';
const day = (value: string) => new Date(value + 'T00:00:00Z').toLocaleDateString('id-ID', { timeZone: 'UTC', dateStyle: 'long' });
/** Helvetica only covers Latin-1; anything else (emoji, other scripts) would print as garbage. */
const latin = (text: string) => text.replace(/[^\u0009\u000A\u000D -~ -ÿ–—‘’“”•…]/g, '');

const assets = join(__dirname, '../../../assets/brand');
let logos: { wide: Buffer; mark: Buffer } | undefined;
const brand = () => logos ??= { wide: readFileSync(join(assets, 'logo-horizontal.png')), mark: readFileSync(join(assets, 'logo-mark.png')) };

export function renderReportPdf(data: ExportData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const M = 48, TOP = 84, BOTTOM = 64;
    const pdf = new PDFDocument({ size: 'A4', margins: { top: TOP, bottom: BOTTOM, left: M, right: M }, bufferPages: true, autoFirstPage: false, info: {
      Title: `ScamTracker ${data.code} - ${latin(data.title)}`, Author: 'ScamTracker', Subject: data.source ? sourceDisclaimer : exportDisclaimer,
      CreationDate: data.generatedAt, ModDate: data.generatedAt,
    } });
    const chunks: Buffer[] = [];
    pdf.on('data', chunk => chunks.push(Buffer.from(chunk)));
    pdf.on('error', reject);
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    const { wide, mark } = brand();
    const W = 595.28 - M * 2;
    const H = 841.89;
    const bottom = () => H - BOTTOM;

    // Watermark and running header go on every page before its content, so content always sits on top.
    pdf.on('pageAdded', () => {
      const { x, y } = pdf;
      pdf.save().opacity(0.05).image(mark, (595.28 - 300) / 2, (H - 314) / 2, { width: 300 }).restore();
      pdf.image(wide, M, 30, { height: 22 });
      pdf.font('Helvetica').fontSize(7.5).fillColor(C.slate)
        .text(data.source ? 'DOKUMEN INFO SUMBER PUBLIK' : 'DOKUMEN INFORMASI LAPORAN', M, 31, { width: W, align: 'right', characterSpacing: 0.8, lineBreak: false })
        .font('Helvetica-Bold').fontSize(9).fillColor(C.navy).text(data.code, M, 42, { width: W, align: 'right', lineBreak: false });
      pdf.moveTo(M, 62).lineTo(M + W, 62).lineWidth(1.2).strokeColor(C.tealBright).stroke();
      pdf.x = x; pdf.y = y;
    });
    pdf.addPage();
    pdf.x = M; pdf.y = TOP;

    const ensure = (height: number) => { if (pdf.y + height > bottom()) { pdf.addPage(); pdf.x = M; pdf.y = TOP; } };
    const text = (value: string, options: PDFKit.Mixins.TextOptions & { x?: number; size?: number; color?: string; bold?: boolean; mono?: boolean } = {}) => {
      const { x = M, size = 10, color = C.navy, bold, mono, ...rest } = options;
      pdf.font(mono ? 'Courier' : bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(color).text(latin(value), x, pdf.y, { width: W - (x - M), ...rest });
    };
    let sectionNo = 0;
    const section = (title: string, hint?: string) => {
      ensure(70);
      pdf.y += 14;
      sectionNo++;
      const top = pdf.y;
      pdf.roundedRect(M, top, 20, 20, 4).fill(C.teal);
      pdf.font('Helvetica-Bold').fontSize(10).fillColor('#FFFFFF').text(String(sectionNo), M, top + 5.5, { width: 20, align: 'center', lineBreak: false });
      pdf.font('Helvetica-Bold').fontSize(13).fillColor(C.navy).text(title, M + 30, top + 3, { width: W - 30, lineBreak: false });
      pdf.y = top + 26;
      if (hint) { text(hint, { size: 8.5, color: C.slate }); pdf.y += 4; }
      pdf.y += 4;
    };
    const badge = (label: string, x: number, y: number, color: string) => {
      pdf.font('Helvetica-Bold').fontSize(7);
      const w = pdf.widthOfString(label) + 10;
      pdf.roundedRect(x, y, w, 13, 6.5).fill(color);
      pdf.fillColor('#FFFFFF').text(label, x + 5, y + 3.2, { lineBreak: false });
      return w;
    };

    // Title block.
    const source = data.source;
    text(source ? 'INFO DARI SUMBER PUBLIK' : 'LAPORAN DUGAAN PENIPUAN', { size: 8, color: C.teal, bold: true, characterSpacing: 1.2 });
    pdf.y += 4;
    text(data.title, { size: 20, bold: true, lineGap: 1 });
    pdf.y += 4;
    text(source ? `Dicatat tim ScamTracker dari unggahan publik pada ${date(data.publishedAt)}` : `Diterbitkan ${date(data.publishedAt)} oleh ${data.author}`, { size: 9, color: C.slate });
    pdf.y += 12;

    // Key facts as a row of cards.
    const facts: [string, string][] = source
      ? [['Kode', data.code], ['Sumber', source.label], ['Bulan unggahan', monthName(source.postedMonth)], ['Status', 'Info publik']]
      : [['Kode laporan', data.code], ['Kategori', data.category],
        ['Tanggal kejadian', data.incidentDate ? day(data.incidentDate) : 'Tidak dicantumkan'],
        ['Perkiraan kerugian', data.lossAmount !== null ? rupiah(data.lossAmount) : 'Tidak dicantumkan']];
    const cardW = (W - 3 * 8) / 4;
    const cardTop = pdf.y;
    facts.forEach(([label, value], i) => {
      const x = M + i * (cardW + 8);
      pdf.roundedRect(x, cardTop, cardW, 50, 6).fillAndStroke(C.surface, C.border);
      pdf.rect(x, cardTop + 8, 2.5, 34).fill(i === 3 ? C.amber : C.tealBright);
      pdf.font('Helvetica').fontSize(7.5).fillColor(C.slate).text(label.toUpperCase(), x + 10, cardTop + 10, { width: cardW - 16, characterSpacing: 0.5, lineBreak: false });
      pdf.font('Helvetica-Bold').fontSize(10).fillColor(C.navy).text(latin(value), x + 10, cardTop + 24, { width: cardW - 16, height: 22, ellipsis: true });
    });
    pdf.y = cardTop + 58;
    if (data.district) { text('Lokasi kejadian: ', { size: 9, color: C.slate, continued: true }); pdf.font('Helvetica-Bold').fillColor(C.navy).text(latin(data.district)); }
    text(source ? 'Tautan halaman: ' : 'Tautan laporan: ', { size: 9, color: C.slate, continued: true });
    pdf.font('Helvetica').fillColor(C.teal).text(data.url, { link: data.url, underline: true });
    if (source) {
      text('Tautan unggahan sumber: ', { size: 9, color: C.slate, continued: true });
      pdf.font('Helvetica').fillColor(C.teal).text(latin(source.url), { link: source.url, underline: true });
    }
    pdf.y += 10;

    // Disclaimer.
    const disclaimer = source ? sourceDisclaimer : exportDisclaimer;
    pdf.font('Helvetica').fontSize(8.5);
    const noteH = pdf.heightOfString(disclaimer, { width: W - 34 }) + 18;
    const noteTop = pdf.y;
    pdf.roundedRect(M, noteTop, W, noteH, 6).fillAndStroke(C.warnSurface, '#FCD34D');
    pdf.font('Helvetica-Bold').fontSize(11).fillColor(C.amber).text('!', M + 11, noteTop + 8, { lineBreak: false });
    pdf.font('Helvetica').fontSize(8.5).fillColor(C.warnText).text(disclaimer, M + 24, noteTop + 9, { width: W - 34 });
    pdf.y = noteTop + noteH;

    section(source ? 'Modus' : 'Kronologi kejadian', source ? 'Ringkasan tim ScamTracker dari unggahan sumber.' : 'Ditulis oleh pelapor, dicantumkan apa adanya.');
    text(data.story, { size: 10, lineGap: 2.5, align: 'justify' });

    // Payment targets and contacts: the root's direct children with an identifier, as a table.
    const root = data.items.find(i => i.kind === 'REPORT');
    // For a public-source room the table lists only the numbers from the post; users' additions stay in the canvas section.
    const targets = data.items.filter(i => i.parentId === root?.id && i.kind !== 'LOCATION' && i.kind !== 'EVIDENCE' && i.kind !== 'NOTE' && i.kind !== 'PERSON'
      && (!source || i.author === data.author));
    if (targets.length) {
      section('Tujuan pembayaran dan kontak pelaku', 'Nomor dan nama dicantumkan lengkap karena dokumen ini hanya untuk pengguna terverifikasi.');
      const cols = [{ label: 'Jenis', w: 96 }, { label: 'Penyedia', w: 88 }, { label: 'Nomor / alamat', w: 170 }, { label: 'Nama penerima / merchant', w: W - 354 }];
      const head = () => {
        const top = pdf.y;
        pdf.rect(M, top, W, 18).fill(C.navy);
        let x = M;
        for (const c of cols) { pdf.font('Helvetica-Bold').fontSize(7.5).fillColor('#FFFFFF').text(c.label.toUpperCase(), x + 6, top + 6, { width: c.w - 12, lineBreak: false }); x += c.w; }
        pdf.y = top + 18;
      };
      ensure(40); head();
      targets.forEach((item, index) => {
        const owner = item.details?.ownerName ? item.details.ownerName + (item.details.city ? ', ' + item.details.city : '') : '-';
        const cells = [item.kindLabel, item.provider ?? '-', item.label, owner];
        pdf.font('Helvetica').fontSize(9);
        const h = Math.max(...cells.map((c, i) => pdf.heightOfString(latin(c), { width: cols[i].w - 12 }))) + 12;
        if (pdf.y + h > bottom()) { pdf.addPage(); pdf.y = TOP; head(); }
        const top = pdf.y;
        if (index % 2) pdf.rect(M, top, W, h).fill(C.surface);
        let x = M;
        cells.forEach((cell, i) => {
          pdf.font(i === 2 ? 'Courier-Bold' : i === 0 ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).fillColor(i === 0 ? kindColor[item.kind] ?? C.navy : C.navy)
            .text(latin(cell), x + 6, top + 6, { width: cols[i].w - 12 });
          x += cols[i].w;
        });
        pdf.moveTo(M, top + h).lineTo(M + W, top + h).lineWidth(0.5).strokeColor(C.border).stroke();
        pdf.y = top + h;
      });
      if (targets.some(t => t.details?.ownerName && t.kind !== 'QRIS')) {
        pdf.y += 4; text('Nama penerima rekening dan dompet digital ditulis pelapor sesuai bukti transfer, belum dicocokkan dengan bank atau penyedia.', { size: 7.5, color: C.slate });
      }
    }

    // The canvas as an indented tree of cards.
    section('Peta informasi (canvas)', 'Setiap informasi terhubung ke informasi induknya; garis di kiri menunjukkan tingkat hubungan.');
    const children = new Map<string | null, ExportItem[]>();
    for (const item of data.items) children.set(item.parentId, [...(children.get(item.parentId) ?? []), item]);
    let number = 0;
    const walk = (parentId: string | null, depth: number) => {
      for (const item of children.get(parentId) ?? []) {
        if (item.kind !== 'REPORT') {
          number++;
          const x = M + Math.min(depth - 1, 5) * 18;
          const w = W - (x - M);
          const lines = [
            item.relation ? 'Hubungan: ' + item.relation : '',
            item.details?.ownerName ? (item.kind === 'QRIS' ? 'Merchant: ' : 'Nama penerima: ') + item.details.ownerName + (item.details.city ? ' (' + item.details.city + ')' : '') : '',
            item.point ? `Titik perkiraan: ${item.point.lat.toFixed(3)}, ${item.point.lng.toFixed(3)} (sekitar 100 m)` : '',
            item.note ? 'Catatan: ' + item.note : '',
          ].filter(Boolean).map(latin);
          pdf.font('Helvetica').fontSize(8.5);
          const bodyH = lines.reduce((sum, line) => sum + pdf.heightOfString(line, { width: w - 20 }) + 1, 0);
          const h = 40 + bodyH;
          ensure(h + 6);
          const top = pdf.y;
          const color = kindColor[item.kind] ?? C.slate;
          if (depth > 1) pdf.moveTo(x - 10, top - 4).lineTo(x - 10, top + 14).lineTo(x - 2, top + 14).lineWidth(0.8).strokeColor('#94A3B8').stroke();
          pdf.roundedRect(x, top, w, h, 5).lineWidth(0.6).fillAndStroke(item.status === 'PROPOSED' ? C.warnSurface : '#FFFFFF', item.status === 'PROPOSED' ? '#FCD34D' : C.border);
          pdf.rect(x, top + 5, 3, h - 10).fill(color);
          const bw = badge(item.kindLabel.toUpperCase(), x + 10, top + 7, color);
          if (item.status === 'PROPOSED') badge('USULAN', x + 14 + bw, top + 7, C.amber);
          pdf.font('Helvetica').fontSize(7.5).fillColor(C.slate).text(`#${number} · ${item.author} · ${date(item.createdAt)}`, x + 10, top + 10, { width: w - 20, align: 'right', lineBreak: false });
          pdf.font('Helvetica-Bold').fontSize(10.5).fillColor(C.navy).text(latin(item.label + (item.provider ? ' · ' + item.provider : '')), x + 10, top + 24, { width: w - 20, lineBreak: false, ellipsis: true });
          pdf.y = top + 38;
          for (const line of lines) pdf.font('Helvetica').fontSize(8.5).fillColor(C.slate).text(line, x + 10, pdf.y, { width: w - 20 });
          pdf.y = top + h + 6;
        }
        walk(item.id, depth + 1);
      }
    };
    walk(null, 0);
    if (!number) text('Belum ada informasi tambahan.', { color: C.slate });

    // Pictures: QRIS images and other images linked to information, then evidence photos.
    const pictures = [
      ...data.items.filter(i => i.image).map(i => ({ image: i.image!, title: i.kindLabel + ': ' + i.label, sub: i.kind === 'QRIS' && i.details?.ownerName ? 'Merchant ' + i.details.ownerName : (i.relation ?? '') })),
      ...data.evidence.filter(e => e.image).map((e, n) => ({ image: e.image!, title: `Bukti ${n + 1}: ${e.name}`, sub: e.sha256 ? 'SHA-256 ' + e.sha256.slice(0, 16) + '…' : '' })),
    ];
    if (pictures.length) {
      section('Lampiran gambar', 'QRIS dan bukti berupa gambar. Metadata foto (termasuk lokasi GPS) sudah dihapus saat diunggah.');
      const gw = (W - 14) / 2, ih = 230, gh = ih + 40;
      for (let i = 0; i < pictures.length; i += 2) {
        ensure(gh + 10);
        const top = pdf.y;
        pictures.slice(i, i + 2).forEach((pic, j) => {
          const x = M + j * (gw + 14);
          pdf.roundedRect(x, top, gw, gh, 6).lineWidth(0.6).fillAndStroke(C.surface, C.border);
          try { pdf.image(pic.image, x + 8, top + 8, { fit: [gw - 16, ih - 8], align: 'center', valign: 'center' }); }
          catch { pdf.font('Helvetica').fontSize(8).fillColor(C.slate).text('Gambar tidak dapat ditampilkan.', x + 8, top + ih / 2, { width: gw - 16, align: 'center' }); }
          pdf.font('Helvetica-Bold').fontSize(8.5).fillColor(C.navy).text(latin(pic.title), x + 8, top + ih + 6, { width: gw - 16, lineBreak: false, ellipsis: true });
          if (pic.sub) pdf.font('Helvetica').fontSize(7.5).fillColor(C.slate).text(latin(pic.sub), x + 8, top + ih + 20, { width: gw - 16, lineBreak: false, ellipsis: true });
        });
        pdf.y = top + gh + 12;
      }
    }

    section('Daftar bukti dan sidik jari berkas', 'Nilai SHA-256 dapat dipakai untuk memastikan berkas bukti tidak berubah sejak diunggah.');
    data.evidence.forEach((file, index) => {
      ensure(34);
      const top = pdf.y;
      pdf.font('Helvetica-Bold').fontSize(9).fillColor(C.navy).text(`${index + 1}.`, M, top, { width: 18, lineBreak: false });
      pdf.font('Helvetica-Bold').fontSize(9).text(latin(file.name), M + 18, top, { width: W - 90, lineBreak: false, ellipsis: true });
      pdf.font('Helvetica').fontSize(8).fillColor(C.slate).text(Math.ceil(file.size / 1024) + ' KB', M, top, { width: W, align: 'right', lineBreak: false });
      pdf.font('Courier').fontSize(7.5).fillColor(C.slate).text(file.sha256 ?? '-', M + 18, top + 13, { width: W - 18, lineBreak: false });
      pdf.y = top + 26;
      pdf.moveTo(M, pdf.y - 4).lineTo(M + W, pdf.y - 4).lineWidth(0.4).strokeColor(C.border).stroke();
    });
    if (!data.evidence.length) text('Tidak ada bukti yang dapat dicantumkan.', { color: C.slate });

    // Closing note on how to verify the document.
    ensure(60);
    pdf.y += 14;
    const endTop = pdf.y;
    pdf.roundedRect(M, endTop, W, 46, 6).fill(C.soft);
    pdf.font('Helvetica-Bold').fontSize(9).fillColor(C.teal).text('Memeriksa keaslian dokumen', M + 12, endTop + 9, { width: W - 24 });
    pdf.font('Helvetica').fontSize(8.5).fillColor(C.navy).text(`Buka ${data.url} untuk melihat versi terbaru ${data.source ? 'info' : 'laporan'} ini. Dokumen dibuat ${date(data.generatedAt)} atas permintaan ${data.requester}.`,
      M + 12, endTop + 22, { width: W - 24 });

    // Footer with page numbers on every page.
    const range = pdf.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      pdf.switchToPage(i);
      pdf.page.margins.bottom = 0;
      pdf.moveTo(M, H - 46).lineTo(M + W, H - 46).lineWidth(0.5).strokeColor(C.border).stroke();
      pdf.font('Helvetica').fontSize(7).fillColor(C.slate)
        .text(`ScamTracker · ${data.code} · dibuat ${date(data.generatedAt)} untuk ${data.requester} · bukan putusan hukum`, M, H - 38, { width: W - 70, lineBreak: false, ellipsis: true })
        .font('Helvetica-Bold').text(`Halaman ${i + 1} dari ${range.count}`, M, H - 38, { width: W, align: 'right', lineBreak: false });
    }
    pdf.end();
  });
}
