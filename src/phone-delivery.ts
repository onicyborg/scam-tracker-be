import { z } from 'zod';

export type PhoneDelivery = { status: 'active'; messageId: string } | { status: 'failed' | 'uncertain' };
export type SendPhoneCode = (phone: string, code: string) => Promise<PhoneDelivery>;

const accepted = z.object({ code: z.literal('SUCCESS'), results: z.object({ message_id: z.string().min(1).max(200) }) });

export function gowaDelivery(settings: { url: string; username: string; password: string; deviceId: string }): SendPhoneCode {
  return async (phone, code) => {
    try {
      const response = await fetch(new URL('/send/message', settings.url), {
        method: 'POST',
        headers: {
          Authorization: 'Basic ' + Buffer.from(settings.username + ':' + settings.password).toString('base64'),
          'X-Device-Id': settings.deviceId,
          'Content-Type': 'application/json',
        },
        redirect: 'error',
        body: JSON.stringify({
          phone: phone.slice(1),
          message: 'Kode verifikasi ScamTracker: ' + code + '. Berlaku 5 menit. Jangan bagikan kode ini.',
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) return { status: 'failed' };
      const result = accepted.safeParse(await response.json());
      return result.success ? { status: 'active', messageId: result.data.results.message_id } : { status: 'uncertain' };
    } catch {
      return { status: 'uncertain' };
    }
  };
}
