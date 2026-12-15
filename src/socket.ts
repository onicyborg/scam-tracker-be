import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { codeSchema } from './domain/reports';

/** Public rooms per report: every report is public, so joining only needs a valid code. Clients refetch over REST. */
export function attachSocket(server: HttpServer, origin: string, exists: (code: string) => Promise<boolean>) {
  const io = new Server(server, { cors: { origin, credentials: true }, serveClient: false, maxHttpBufferSize: 2048 });
  io.on('connection', socket => {
    socket.on('join', async (value: unknown, ack?: (ok: boolean) => void) => {
      const code = codeSchema.safeParse(value);
      const ok = code.success && socket.rooms.size < 6 && await exists(code.data).catch(() => false);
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
