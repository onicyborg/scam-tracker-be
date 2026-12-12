import { ReportError } from '../reports/service';

const unsafeMarkup = /<\s*[/!?a-z]|javascript\s*:|vbscript\s*:|data\s*:\s*(?:text\/html|image\/svg)/i;
const identityAbuse = /(?:\b(?:alamat rumah|alamat lengkap|nik|nomor ktp|no\.? ktp|nomor paspor)\s*[:=-]\s*\S|\b(?:sebar(?:kan)?|doxx(?:ing)?)\b.{0,36}\b(?:alamat|nomor|identitas)\b)/i;
const riskyWording = /\b(?:penipu(?:an)?|menipu|scam(?:mer)?|fraud|tersangka|maling|pencuri|kriminal|buronan|bunuh|ancam|tolol|goblok|hajar|saldo|rekening|whatsapp|nomor hp|transfer ke)\b/i;
const sensitivePattern = /(?:\+?\d[ .()\-]*){8,}|[\w.+-]+@[\w.-]+\.[a-z]{2,}|https?:\/\//i;

export function inspectPost(title: string, body: string) {
  const normalized = [title, body].map(value => value.normalize('NFKC')
    .replace(/[\p{Cf}\p{Cc}]/gu, char => /[\n\t]/.test(char) ? char : '')
    .replace(/&(?:lt|#0*60|#x0*3c);?/gi, '<')
    .trim());
  const combined = normalized.join('\n');
  if (!normalized[1] || unsafeMarkup.test(combined)) throw new ReportError(422, 'FORUM_MARKUP_REJECTED');
  if (identityAbuse.test(combined)) throw new ReportError(422, 'FORUM_PRIVATE_DATA_REJECTED');
  return { title: normalized[0], body: normalized[1], pending: riskyWording.test(combined) || sensitivePattern.test(combined) };
}
