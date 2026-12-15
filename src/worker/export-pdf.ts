import PDFDocument from 'pdfkit';

export type ExportItem = {
  id: string; parentId: string | null; kind: string; kindLabel: string; label: string; provider: string | null;
  relation: string | null; note: string | null; status: string; author: string; createdAt: Date; decidedAt: Date | null;
};
export type ExportData = {
  code: string; title: string; category: string; story: string; incidentDate: string | null; lossAmount: number | null;
  district: string | null; author: string; publishedAt: Date; generatedAt: Date; requester: string; url: string;
  items: ExportItem[]; evidence: { name: string; sha256: string | null; size: number }[];
};

export const exportDisclaimer = 'Dokumen ini disusun dari laporan dan kontribusi pengguna ScamTracker. Isinya belum diverifikasi aparat ' +
  'dan bukan putusan hukum. Informasi berlabel "Usulan" belum disetujui pelapor atau moderator.';

const statusLabel: Record<string, string> = { APPROVED: 'Disetujui', PROPOSED: 'Usulan' };
const rupiah = (value: number) => 'Rp' + value.toLocaleString('id-ID');
const date = (value: Date) => value.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', dateStyle: 'long', timeStyle: 'short' }) + ' WIB';

export function renderReportPdf(data: ExportData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({ size: 'A4', margin: 48, bufferPages: true, info: {
      Title: `ScamTracker ${data.code} — ${data.title}`, Author: 'ScamTracker', Subject: exportDisclaimer,
      CreationDate: data.generatedAt, ModDate: data.generatedAt,
    } });
    const chunks: Buffer[] = [];
    pdf.on('data', chunk => chunks.push(Buffer.from(chunk)));
    pdf.on('error', reject);
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    const ink = '#0b1f2a', muted = '#475569', accent = '#0f766e';
    const width = pdf.page.width - 96;

    pdf.rect(0, 0, pdf.page.width, 92).fill('#050D13');
    pdf.fillColor('#2DD4BF').fontSize(10).text('SCAMTRACKER · DOKUMEN INFORMASI LAPORAN', 48, 30, { characterSpacing: 1.2 });
    pdf.fillColor('#ffffff').fontSize(20).text(data.code, 48, 48);
    pdf.fillColor(ink).fontSize(18).text(data.title, 48, 116, { width });
    pdf.moveDown(0.4).fontSize(9).fillColor(muted)
      .text(`Diterbitkan ${date(data.publishedAt)} oleh ${data.author} · Dokumen dibuat ${date(data.generatedAt)} untuk ${data.requester}`, 48, pdf.y, { width });
    pdf.fontSize(8.5);
    const boxTop = pdf.y + 10;
    const boxHeight = pdf.heightOfString(exportDisclaimer, { width: width - 20 }) + 16;
    pdf.rect(48, boxTop, width, boxHeight).fill('#FEF3C7');
    pdf.fillColor('#78350F').text(exportDisclaimer, 58, boxTop + 8, { width: width - 20 });
    pdf.y = boxTop + boxHeight + 6;

    const section = (title: string) => {
      if (pdf.y > pdf.page.height - 140) pdf.addPage();
      pdf.moveDown(0.6).fillColor(accent).fontSize(12).text(title.toUpperCase(), 48, pdf.y, { characterSpacing: 0.8 });
      pdf.moveTo(48, pdf.y + 2).lineTo(48 + width, pdf.y + 2).lineWidth(0.6).strokeColor('#99F6E4').stroke();
      pdf.moveDown(0.6).fillColor(ink);
    };
    const field = (label: string, value: string) => {
      const top = pdf.y;
      pdf.fontSize(9).fillColor(muted).text(label, 48, top, { width: 120 });
      const after = pdf.y;
      pdf.fillColor(ink).text(value, 172, top, { width: width - 124 });
      pdf.y = Math.max(after, pdf.y) + 2;
    };

    section('Ringkasan laporan');
    field('Kategori', data.category);
    if (data.incidentDate) field('Tanggal kejadian', data.incidentDate);
    if (data.lossAmount !== null) field('Perkiraan kerugian', rupiah(data.lossAmount));
    if (data.district) field('Lokasi', data.district);
    field('Tautan', data.url);
    pdf.moveDown(0.5).fontSize(10).fillColor(ink).text(data.story, 48, pdf.y, { width, align: 'left', lineGap: 2 });

    section('Informasi terkait pelaku');
    pdf.fontSize(8.5).fillColor(muted).text('Setiap informasi terhubung ke informasi induknya. Indentasi menunjukkan hubungan tersebut.', { width });
    pdf.moveDown(0.4);
    const children = new Map<string | null, ExportItem[]>();
    for (const item of data.items) children.set(item.parentId, [...(children.get(item.parentId) ?? []), item]);
    let number = 0;
    const walk = (parentId: string | null, depth: number) => {
      for (const item of children.get(parentId) ?? []) {
        if (item.kind !== 'REPORT') {
          number++;
          if (pdf.y > pdf.page.height - 110) pdf.addPage();
          const x = 48 + Math.min(depth - 1, 6) * 16;
          const w = width - (x - 48);
          pdf.fontSize(10).fillColor(ink).text(`${number}. ${item.kindLabel}: ${item.label}${item.provider ? ' (' + item.provider + ')' : ''}`, x, pdf.y, { width: w });
          pdf.fontSize(8.5).fillColor(item.status === 'PROPOSED' ? '#B45309' : muted)
            .text(`${statusLabel[item.status] ?? item.status} · ${item.relation ?? ''} · ditambahkan ${item.author}, ${date(item.createdAt)}`, x, pdf.y, { width: w });
          if (item.note) pdf.fillColor(muted).text('Catatan: ' + item.note, x, pdf.y, { width: w });
          pdf.moveDown(0.35);
        }
        walk(item.id, depth + 1);
      }
    };
    walk(null, 0);
    if (!number) pdf.fontSize(10).fillColor(muted).text('Belum ada informasi tambahan.');

    section('Daftar bukti dan sidik jari berkas');
    pdf.fontSize(8.5).fillColor(muted).text('Nilai SHA-256 dapat dipakai untuk memastikan berkas bukti tidak berubah sejak diunggah.', { width });
    pdf.moveDown(0.4);
    data.evidence.forEach((file, index) => {
      pdf.fontSize(9.5).fillColor(ink).text(`${index + 1}. ${file.name} (${Math.ceil(file.size / 1024)} KB)`, 48, pdf.y, { width });
      pdf.font('Courier').fontSize(7.5).fillColor(muted).text('SHA-256 ' + (file.sha256 ?? '-'), { width }).font('Helvetica');
      pdf.moveDown(0.3);
    });
    if (!data.evidence.length) pdf.fontSize(10).fillColor(muted).text('Tidak ada bukti yang dapat dicantumkan.');

    const range = pdf.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      pdf.switchToPage(i);
      pdf.fontSize(7.5).fillColor(muted).text(`ScamTracker ${data.code} · halaman ${i + 1} dari ${range.count}`, 48, pdf.page.height - 34,
        { width, align: 'center', lineBreak: false });
    }
    pdf.end();
  });
}
