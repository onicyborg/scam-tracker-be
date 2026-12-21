import districtList from '../../contracts/districts.json';
import { parseQris, qrisMerchant } from '../../contracts/qris-v1';
import { AppError } from '../core/errors';
import { banks, wallets } from './providers';

export const categories = [
  { code: 'JUAL_BELI', label: 'Jual beli online' },
  { code: 'INVESTASI', label: 'Investasi' },
  { code: 'PINJAMAN', label: 'Pinjaman' },
  { code: 'LOWONGAN', label: 'Lowongan kerja' },
  { code: 'PENYAMARAN', label: 'Penyamaran identitas' },
  { code: 'LAINNYA', label: 'Lainnya' },
] as const;

/** Every kind a piece of information on the canvas may have. `REPORT` is reserved for the root. */
export const intelKinds = [
  { code: 'BANK', label: 'Rekening bank', hint: 'Nomor rekening yang dipakai menerima uang.', identifier: true },
  { code: 'WALLET', label: 'Dompet digital', hint: 'Nomor GoPay, OVO, DANA, ShopeePay, atau LinkAja.', identifier: true },
  { code: 'QRIS', label: 'QRIS', hint: 'Kode QRIS yang dipakai untuk menerima pembayaran.', identifier: true },
  { code: 'PHONE', label: 'Nomor HP / WhatsApp', hint: 'Nomor yang dipakai pelaku untuk menghubungi.', identifier: true },
  { code: 'WEBSITE', label: 'Situs web', hint: 'Alamat situs, toko online, atau tautan yang dibagikan.', identifier: true },
  { code: 'SOCIAL', label: 'Akun media sosial', hint: 'Akun Instagram, Facebook, TikTok, Telegram, dan sejenisnya.', identifier: true },
  { code: 'PERSON', label: 'Nama yang dipakai', hint: 'Nama atau julukan yang dipakai pelaku. Bukan bukti identitas asli.', identifier: false },
  { code: 'LOCATION', label: 'Lokasi', hint: 'Kota/kabupaten terkait kejadian. Muncul otomatis di peta.', identifier: false },
  { code: 'EVIDENCE', label: 'Bukti', hint: 'Foto atau dokumen pendukung, misalnya tangkapan layar.', identifier: false },
  { code: 'NOTE', label: 'Catatan', hint: 'Temuan lain yang tidak masuk jenis di atas.', identifier: false },
] as const;
export type IntelKind = typeof intelKinds[number]['code'] | 'REPORT';
export const socialPlatforms = [
  { code: 'instagram', label: 'Instagram' }, { code: 'facebook', label: 'Facebook' }, { code: 'tiktok', label: 'TikTok' },
  { code: 'telegram', label: 'Telegram' }, { code: 'x', label: 'X (Twitter)' }, { code: 'lainnya', label: 'Platform lain' },
];

export const districts = districtList as { code: string; name: string; province: string }[];
const districtIndex = new Map(districts.map(d => [d.code, d]));
export const district = (code: string | null | undefined) => (code ? districtIndex.get(code) : undefined) ?? null;

const providerIndex = new Map<string, string>([
  ...banks.map(b => ['BANK:' + b.code, b.label] as const),
  ...wallets.map(w => ['WALLET:' + w.code, w.label] as const),
  ...socialPlatforms.map(s => ['SOCIAL:' + s.code, s.label] as const),
]);
export const providerLabel = (kind: string, provider: string | null) => provider ? providerIndex.get(kind + ':' + provider) ?? null : null;

export type Normalized = { provider: string | null; identifier: string | null; label: string; details?: { ownerName?: string; city?: string } };

const invalid = (field: string, message: string) => new AppError(422, 'INVALID_REQUEST', { fieldErrors: { [field]: message } });

export function normalizePhoneNumber(value: string) {
  const compact = value.trim().replace(/[ ()-]/g, '');
  const phone = compact.startsWith('0') ? '+62' + compact.slice(1) : compact.startsWith('62') ? '+' + compact : compact;
  return /^\+628[1-9][0-9]{6,10}$/.test(phone) ? phone : undefined;
}

/**
 * Turns user input into the scoped identifier the checker matches exactly.
 * Bank numbers keep leading zeros; the same number at two banks stays two identifiers.
 */
export function normalizeIdentifier(kind: string, provider: string | null | undefined, value: string): Normalized {
  const text = value.trim();
  switch (kind) {
    case 'BANK': {
      if (!banks.some(b => b.code === provider)) throw invalid('provider', 'Pilih bank.');
      const number = text.replace(/[ .-]/g, '');
      if (!/^[0-9]{8,20}$/.test(number)) throw invalid('value', 'Nomor rekening berisi 8–20 angka.');
      return { provider: provider!, identifier: number, label: number };
    }
    case 'WALLET': {
      if (!wallets.some(w => w.code === provider)) throw invalid('provider', 'Pilih dompet digital.');
      const local = text.replace(/[ .-]/g, '').replace(/^\+?62(?=8)/, '0');
      if (!/^08[0-9]{8,11}$/.test(local)) throw invalid('value', 'Nomor dompet digital diawali 08 dan berisi 10–13 angka.');
      return { provider: provider!, identifier: local, label: local };
    }
    case 'PHONE': {
      const phone = normalizePhoneNumber(text);
      if (!phone) throw invalid('value', 'Nomor HP Indonesia diawali 08 atau +628.');
      return { provider: null, identifier: phone, label: phone };
    }
    case 'QRIS': {
      const parsed = parseQris(text);
      if (parsed.status !== 'VALID') throw invalid('value', 'Kode QRIS tidak terbaca atau tidak memuat NMID.');
      const merchant = qrisMerchant(text);
      return { provider: null, identifier: parsed.nmid, label: 'QRIS ' + parsed.nmid, details: merchant ? { ownerName: merchant.name, city: merchant.city } : undefined };
    }
    case 'WEBSITE': {
      const candidate = /^https?:\/\//i.test(text) ? text : 'https://' + text;
      if (!URL.canParse(candidate)) throw invalid('value', 'Alamat situs tidak valid.');
      const url = new URL(candidate);
      const host = url.hostname.toLowerCase().replace(/^www\./, '');
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) throw invalid('value', 'Alamat situs tidak valid.');
      const path = url.pathname.replace(/\/+$/, '');
      return { provider: null, identifier: host + path.toLowerCase(), label: host + path };
    }
    case 'SOCIAL': {
      if (!socialPlatforms.some(s => s.code === provider)) throw invalid('provider', 'Pilih platform.');
      const handle = text.replace(/^https?:\/\/[^/]+\//i, '').replace(/^@/, '').replace(/\/+$/, '');
      if (!/^[A-Za-z0-9._-]{2,60}$/.test(handle)) throw invalid('value', 'Nama akun berisi huruf, angka, titik, atau garis bawah.');
      return { provider: provider!, identifier: handle.toLowerCase(), label: '@' + handle };
    }
    default:
      if (!text) throw invalid('value', 'Isi informasinya.');
      if (text.length > 120) throw invalid('value', 'Maksimal 120 karakter.');
      return { provider: null, identifier: null, label: text };
  }
}

export function mask(kind: string, identifier: string | null, label: string) {
  if (!identifier) return label;
  if (kind === 'BANK' || kind === 'WALLET') return identifier.slice(0, 2) + '•'.repeat(Math.max(3, identifier.length - 6)) + identifier.slice(-4);
  if (kind === 'PHONE') return identifier.slice(0, 5) + '•••••' + identifier.slice(-3);
  if (kind === 'QRIS') return 'QRIS ID••••' + identifier.slice(-4);
  return label;
}

/** "Budi Santoso" -> "B••• S•••": enough to compare with a receipt, not enough to read the name. */
export const maskName = (name: string) => name.split(/\s+/).filter(Boolean).map(word => word[0] + '•'.repeat(Math.min(4, Math.max(2, word.length - 1)))).join(' ');

export function reference() {
  return {
    banks, wallets, socialPlatforms, categories,
    intelKinds: intelKinds.map(({ code, label, hint }) => ({ code, label, hint })),
    sourcePlatforms: Object.entries(sourcePlatforms).map(([code, { label }]) => ({ code, label })),
    agreementVersion: AGREEMENT_VERSION,
  };
}

export const AGREEMENT_VERSION = '2026-12-20';

/** Where a case was found. WEB covers any other public page, such as a news article or a complaint forum. */
export const sourcePlatforms = {
  FACEBOOK_GROUP: { label: 'grup Facebook', hosts: /^(?:[a-z0-9-]+\.)*(?:facebook\.com|fb\.com|fb\.watch)$/i },
  X: { label: 'X (Twitter)', hosts: /^(?:[a-z0-9-]+\.)*(?:x\.com|twitter\.com)$/i },
  INSTAGRAM: { label: 'Instagram', hosts: /^(?:[a-z0-9-]+\.)*instagram\.com$/i },
  TIKTOK: { label: 'TikTok', hosts: /^(?:[a-z0-9-]+\.)*tiktok\.com$/i },
  THREADS: { label: 'Threads', hosts: /^(?:[a-z0-9-]+\.)*threads\.(?:net|com)$/i },
  WEB: { label: 'situs web', hosts: null },
} as const;
export type SourcePlatform = keyof typeof sourcePlatforms;
export const sourceLabel = (source: string) => sourcePlatforms[source as SourcePlatform]?.label ?? 'sumber publik';
