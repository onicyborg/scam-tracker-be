import type { AuthMail } from './auth';

export function resendAuthMail(apiKey: string, from: string) {
  return async ({ to, kind, url, deliveryId, expiresOn }: AuthMail) => {
    const content = {
      verify: ['Verifikasi email ScamTracker', 'Verifikasi alamat email kamu melalui tautan berikut.'],
      reset: ['Atur ulang kata sandi ScamTracker', 'Atur ulang kata sandi kamu melalui tautan berikut.'],
      change: ['Konfirmasi email baru ScamTracker', 'Konfirmasi penggantian email melalui tautan berikut.'],
      dispute: ['Akses sanggahan ScamTracker', 'Buka tautan ini untuk melanjutkan sanggahan. Tautan berlaku 15 menit dan hanya bisa dipakai sekali.'],
      notice: ['Pemberitahuan ScamTracker', 'Masuk untuk membaca pemberitahuan baru.'],
      'draft-expiring': ['Pengingat draft ScamTracker', 'Draft yang tidak diperbarui akan kedaluwarsa pada ' + (expiresOn ?? 'tanggal yang tercantum di akun') + '. Masuk untuk melihat atau memperbarui draft.'],
      changed: ['Email ScamTracker telah diganti', 'Jika kamu tidak meminta perubahan ini, hubungi dukungan.'],
    }[kind];
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + apiKey,
        'Content-Type': 'application/json',
        ...(deliveryId ? { 'Idempotency-Key': deliveryId } : {}),
      },
      body: JSON.stringify({
        from,
        to: [to],
        subject: content[0],
        text: content[1] + '\n\n' + url,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error('Email delivery unavailable');
  };
}
