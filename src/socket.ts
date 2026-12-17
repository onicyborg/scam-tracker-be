import type { IncomingHttpHeaders, Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { codeSchema } from './domain/reports';

/**
 * One room per report. Events carry only a scope and clients refetch over REST, but joining still follows report
 * visibility (published, or the author and staff), so the acknowledgement cannot reveal unpublished codes.
 */
export function attachSocket(server: HttpServer, origin: string, visible: (code: string, headers: IncomingHttpHeaders) => Promise<boolean>) {
  const io = new Server(server, { cors: { origin, credentials: true }, serveClient: false, maxHttpBufferSize: 2048 });
  io.on('connection', socket => {
    socket.on('join', async (value: unknown, ack?: (ok: boolean) => void) => {
      const code = codeSchema.safeParse(value);
      const ok = code.success && socket.rooms.size < 6 && await visible(code.data, socket.request.headers).catch(() => false);
      if (ok) await socket.join('report:' + code.data);
      if (typeof ack === 'function') ack(ok);
    });
    socket.on('leave', (value: unknown) => {
      const code = codeSchema.safeParse(value);
      if (code.success) void socket.leave('report:' + code.data);
    });
  });
  return {
    emit(code: string, scope: string) { io.to('report:' + code).emit('changed', { scope }); },
    close() { io.close(); },
  };
}
