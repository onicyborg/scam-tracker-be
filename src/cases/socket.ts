import type { IncomingMessage, Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import type { CaseActor, createCases } from './service';
import { identifier } from './input';

export const caseSocketPath = '/socket.io';
type Cases = ReturnType<typeof createCases>;
type Identify = (headers: IncomingMessage['headers']) => Promise<CaseActor | null>;
type ClientEvents = { 'case:watch': (caseId: unknown, reply?: (result: { ok: boolean; version?: number }) => void) => void };
type ServerEvents = { 'case:version': (event: { caseId: string; version: number }) => void; 'case:revoked': (event: { caseId: string }) => void };

export function attachCaseSocket(server: HttpServer, origin: string, service: Cases, identify: Identify) {
  const io = new Server<ClientEvents, ServerEvents, Record<string, never>, { userId: string; watching?: string; busy?: boolean }>(server, {
    path: caseSocketPath, addTrailingSlash: false, transports: ['websocket'], maxHttpBufferSize: 1024, serveClient: false,
    allowRequest: (req, callback) => callback(null, req.headers.origin === origin && req.url?.split('?')[0] === caseSocketPath),
  });
  const room = (caseId: string) => 'case:' + caseId;

  io.use(async (socket, next) => {
    try {
      const actor = await identify(socket.request.headers);
      if (actor) {
        socket.data.userId = actor.id;
        return next();
      }
    } catch { /* An unavailable session store cannot authorize a connection. */ }
    next(new Error('AUTH_REQUIRED'));
  });

  io.on('connection', socket => {
    socket.on('case:watch', async (value, reply) => {
      const respond = typeof reply === 'function' ? reply : () => undefined;
      const id = identifier.safeParse(value);
      if (!id.success || socket.data.busy) { respond({ ok: false }); return; }
      socket.data.busy = true;
      try {
        const actor = await identify(socket.request.headers);
        if (actor?.id !== socket.data.userId) { respond({ ok: false }); socket.disconnect(); return; }
        const previous = socket.data.watching;
        if (previous) await socket.leave(room(previous));
        socket.data.watching = undefined;
        await service.withMembership(actor.id, id.data, async version => {
          await socket.join(room(id.data));
          socket.data.watching = id.data;
          respond({ ok: true, version });
        });
      } catch { respond({ ok: false }); }
      finally { socket.data.busy = false; }
    });
  });

  return {
    async publish(caseId: string) {
      const sockets = await io.in(room(caseId)).fetchSockets();
      // Each subscriber is reauthorized under the case lock immediately before delivery.
      await Promise.allSettled(sockets.map(async socket => {
        try {
          const local = io.sockets.sockets.get(socket.id);
          if (!local || (await identify(local.request.headers))?.id !== socket.data.userId) {
            socket.disconnect();
            return;
          }
          await service.withMembership(socket.data.userId, caseId, version => {
            if (socket.data.watching === caseId) socket.emit('case:version', { caseId, version });
          });
        } catch {
          await socket.leave(room(caseId));
          if (socket.data.watching === caseId) socket.emit('case:revoked', { caseId });
        }
      }));
    },
    async revoke(caseId: string, userId: string) {
      const sockets = await io.in(room(caseId)).fetchSockets();
      await Promise.all(sockets.filter(socket => socket.data.userId === userId).map(async socket => {
        await socket.leave(room(caseId));
        if (socket.data.watching === caseId) socket.emit('case:revoked', { caseId });
      }));
    },
    close: () => { io.disconnectSockets(true); },
  };
}
