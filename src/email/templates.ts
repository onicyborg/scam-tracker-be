import type { AuthMail } from '../auth';

export type RenderedEmail = { subject: string; preheader: string; html: string; text: string };

/** Link lifetimes shown to the user; they must match the token expiry configured in auth.ts and email-change.ts. */
export const emailLinkMinutes = { verify: 60, reset: 60, change: 30 } as const;

type Content = {
  subject: string;
  preheader: string;
  heading: string;
  intro: string[];
  action: { label: string; url: string } | null;
  expiry: string | null;
  ignore: string;
};

const escapeHtml = (value: string) => value
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function safeUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Email link must use http(s)');
  return url;
}

function content(mail: AuthMail): Content {
  const url = safeUrl(mail.url);
  switch (mail.kind) {
    case 'verify': return {
      subject: 'Verifikasi email akun ScamTracker kamu',
      preheader: `Satu langkah lagi untuk mengaktifkan akunmu. Tautan berlaku ${emailLinkMinutes.verify} menit.`,
      heading: 'Verifikasi alamat email',
      intro: [
        'Terima kasih sudah bergabung dengan ScamTracker, komunitas yang saling menjaga dari penipuan digital.',
        'Buka tautan di bawah untuk memastikan alamat email ini milikmu. Setelah itu kamu bisa masuk, ikut berdiskusi, dan melengkapi verifikasi untuk membuat laporan.',
      ],
      action: { label: 'Verifikasi email', url: url.toString() },
      expiry: `Tautan berlaku ${emailLinkMinutes.verify} menit dan hanya bisa dipakai sekali.`,
      ignore: 'Jika kamu tidak mendaftar di ScamTracker, abaikan email ini. Akun tidak akan aktif tanpa verifikasi.',
    };
    case 'reset': return {
      subject: 'Atur ulang kata sandi ScamTracker',
      preheader: `Kami menerima permintaan atur ulang kata sandi. Tautan berlaku ${emailLinkMinutes.reset} menit.`,
      heading: 'Atur ulang kata sandi',
      intro: [
        'Kami menerima permintaan untuk mengatur ulang kata sandi akun ScamTracker yang memakai alamat email ini.',
        'Setelah kata sandi diganti, semua sesi lain akan keluar otomatis demi keamanan akunmu.',
      ],
      action: { label: 'Atur ulang kata sandi', url: url.toString() },
      expiry: `Tautan berlaku ${emailLinkMinutes.reset} menit dan hanya bisa dipakai sekali.`,
      ignore: 'Jika kamu tidak meminta ini, abaikan email ini. Kata sandimu tetap sama dan tidak ada yang berubah.',
    };
    case 'change': return {
      subject: 'Konfirmasi email baru untuk akun ScamTracker',
      preheader: `Konfirmasi alamat ini sebagai email akunmu. Tautan berlaku ${emailLinkMinutes.change} menit.`,
      heading: 'Konfirmasi email baru',
      intro: [
        'Seseorang meminta alamat ini dijadikan email akun ScamTracker.',
        'Email lama tetap dipakai sampai kamu membuka tautan konfirmasi di bawah. Setelah dikonfirmasi, sesi di perangkat lain akan keluar otomatis.',
      ],
      action: { label: 'Konfirmasi email baru', url: url.toString() },
      expiry: `Tautan berlaku ${emailLinkMinutes.change} menit dan hanya bisa dipakai sekali.`,
      ignore: 'Jika kamu tidak meminta perubahan ini, abaikan email ini. Alamat ini tidak akan terhubung ke akun mana pun.',
    };
    case 'changed': {
      const recover = new URL('/lupa-password', url.origin);
      return {
        subject: 'Email akun ScamTracker kamu telah diganti',
        preheader: 'Alamat email akunmu baru saja diganti. Periksa jika ini bukan kamu.',
        heading: 'Email akun telah diganti',
        intro: [
          'Alamat email akun ScamTracker yang sebelumnya memakai email ini baru saja diganti ke alamat lain, dan sesi di perangkat lain telah dikeluarkan.',
          'Jika kamu yang melakukannya, tidak ada yang perlu dilakukan.',
        ],
        action: { label: 'Bukan saya, amankan akun', url: recover.toString() },
        expiry: null,
        ignore: 'Jika bukan kamu yang mengganti email, segera atur ulang kata sandi melalui tautan di atas dan hubungi tim ScamTracker.',
      };
    }
  }
}

const font = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif";
const colors = { page: '#EEF3F5', card: '#FFFFFF', ink: '#0B1F2A', muted: '#475569', line: '#E2E8F0', brand: '#0F766E', header: '#050D13', accent: '#2DD4BF' };

export function renderEmail(mail: AuthMail, options: { supportEmail?: string } = {}): RenderedEmail {
  const c = content(mail);
  const site = new URL(mail.url).origin;
  const host = new URL(site).host;
  const year = new Date().getFullYear();
  const security = 'ScamTracker tidak pernah meminta kata sandi, kode OTP, atau kode autentikator lewat email, WhatsApp, maupun telepon.';
  const why = `Email ini dikirim otomatis oleh ScamTracker (${host}) karena ada aktivitas pada akun yang memakai alamat ini.`;
  const support = options.supportEmail ? `Butuh bantuan? Hubungi ${options.supportEmail}.` : '';

  const paragraphs = c.intro.map(p =>
    `<p style="margin:0 0 16px;font-family:${font};font-size:16px;line-height:24px;color:${colors.ink};">${escapeHtml(p)}</p>`).join('');
  const button = c.action ? `
              <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:8px 0 24px;">
                <tr>
                  <td align="center" bgcolor="${colors.brand}" style="border-radius:8px;">
                    <a href="${escapeHtml(c.action.url)}" target="_blank" rel="noopener" style="display:inline-block;padding:14px 28px;font-family:${font};font-size:16px;font-weight:600;line-height:20px;color:#FFFFFF;text-decoration:none;border-radius:8px;">${escapeHtml(c.action.label)}</a>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 8px;font-family:${font};font-size:13px;line-height:20px;color:${colors.muted};">Tombol tidak berfungsi? Salin dan buka tautan ini di browser:</p>
              <p style="margin:0 0 24px;font-family:${font};font-size:13px;line-height:20px;word-break:break-all;"><a href="${escapeHtml(c.action.url)}" target="_blank" rel="noopener" style="color:${colors.brand};text-decoration:underline;">${escapeHtml(c.action.url)}</a></p>` : '';
  const expiry = c.expiry ? `<p style="margin:0 0 12px;font-family:${font};font-size:14px;line-height:22px;color:${colors.ink};"><strong>${escapeHtml(c.expiry)}</strong></p>` : '';

  const html = `<!DOCTYPE html>
<html lang="id" dir="ltr" xmlns="http://www.w3.org/1999/xhtml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <meta name="x-apple-disable-message-reformatting">
  <meta name="format-detection" content="telephone=no,address=no,email=no,date=no,url=no">
  <meta name="color-scheme" content="light">
  <meta name="supported-color-schemes" content="light">
  <title>${escapeHtml(c.subject)}</title>
  <!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]-->
  <style>
    :root { color-scheme: light; supported-color-schemes: light; }
    body { margin:0; padding:0; width:100% !important; -webkit-text-size-adjust:100%; -ms-text-size-adjust:100%; }
    table, td { mso-table-lspace:0pt; mso-table-rspace:0pt; border-collapse:collapse; }
    a { text-decoration-skip-ink:auto; }
    @media screen and (max-width:620px) { .st-card { padding:28px 20px !important; } .st-shell { width:100% !important; } }
  </style>
</head>
<body style="margin:0;padding:0;background-color:${colors.page};">
  <div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${colors.page};opacity:0;">${escapeHtml(c.preheader)}${'&#847;&zwnj;&nbsp;'.repeat(40)}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${colors.page}" style="background-color:${colors.page};">
    <tr>
      <td align="center" style="padding:32px 12px;">
        <!--[if mso]><table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" align="center"><tr><td><![endif]-->
        <table role="presentation" class="st-shell" width="600" cellspacing="0" cellpadding="0" border="0" style="width:600px;max-width:600px;">
          <tr>
            <td bgcolor="${colors.header}" style="background-color:${colors.header};padding:20px 32px;border-radius:12px 12px 0 0;font-family:${font};font-size:20px;font-weight:700;line-height:24px;color:#FFFFFF;">
              Scam<span style="color:${colors.accent};">Tracker</span>
            </td>
          </tr>
          <tr>
            <td class="st-card" bgcolor="${colors.card}" style="background-color:${colors.card};padding:36px 32px;border-radius:0 0 12px 12px;border:1px solid ${colors.line};border-top:0;">
              <h1 style="margin:0 0 20px;font-family:${font};font-size:24px;font-weight:700;line-height:32px;color:${colors.ink};">${escapeHtml(c.heading)}</h1>
              ${paragraphs}${button}${expiry}
              <p style="margin:0;font-family:${font};font-size:14px;line-height:22px;color:${colors.muted};">${escapeHtml(c.ignore)}</p>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-top:28px;">
                <tr><td style="border-top:1px solid ${colors.line};padding-top:20px;font-family:${font};font-size:13px;line-height:20px;color:${colors.muted};">
                  <strong style="color:${colors.ink};">Tips keamanan:</strong> ${escapeHtml(security)}
                </td></tr>
              </table>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:24px 16px 0;font-family:${font};font-size:12px;line-height:18px;color:${colors.muted};">
              ${escapeHtml(why)}${support ? '<br>' + escapeHtml(support) : ''}<br>
              &copy; ${year} ScamTracker &middot; <a href="${escapeHtml(site)}" target="_blank" rel="noopener" style="color:${colors.muted};text-decoration:underline;">${escapeHtml(host)}</a>
            </td>
          </tr>
        </table>
        <!--[if mso]></td></tr></table><![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = [
    'ScamTracker',
    '',
    c.heading,
    '='.repeat(c.heading.length),
    '',
    ...c.intro.flatMap(p => [p, '']),
    ...(c.action ? [c.action.label + ':', c.action.url, ''] : []),
    ...(c.expiry ? [c.expiry, ''] : []),
    c.ignore,
    '',
    '---',
    'Tips keamanan: ' + security,
    why,
    ...(support ? [support] : []),
    site,
  ].join('\n');

  return { subject: c.subject, preheader: c.preheader, html, text };
}
