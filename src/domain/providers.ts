export const banks = [
  { code: 'bca', label: 'BCA' },
  { code: 'bri', label: 'BRI' },
  { code: 'bni', label: 'BNI' },
  { code: 'mandiri', label: 'Mandiri' },
  { code: 'bsi', label: 'BSI' },
  { code: 'cimb-niaga', label: 'CIMB Niaga' },
  { code: 'jenius', label: 'Jenius (Bank SMBC Indonesia)' },
  { code: 'seabank', label: 'SeaBank' },
  { code: 'jago', label: 'Bank Jago' },
  { code: 'bca-syariah', label: 'BCA Syariah' },
  { code: 'sampoerna', label: 'Bank Sahabat Sampoerna' },
  { code: 'superbank', label: 'Superbank' },
  { code: 'mnc', label: 'Bank MNC' },
  { code: 'ocbc', label: 'OCBC Indonesia (OCBC NISP)' },
];

export const wallets = [
  { code: 'gopay', label: 'GoPay' },
  { code: 'ovo', label: 'OVO' },
  { code: 'dana', label: 'DANA' },
  { code: 'shopeepay', label: 'ShopeePay' },
  { code: 'linkaja', label: 'LinkAja' },
];

export function normalizeAccount(type: 'BANK' | 'WALLET', provider: string, value: string) {
  const catalog = type === 'BANK' ? banks : wallets;
  if (!catalog.some(entry => entry.code === provider)) return;
  const input = value.trim().replace(/[ -]/g, '');
  if (type === 'BANK') return /^[0-9]{8,20}$/.test(input) ? input : undefined;
  const local = input.replace(/^\+?62(?=8)/, '0');
  return /^08[0-9]{8,11}$/.test(local) ? local : undefined;
}
