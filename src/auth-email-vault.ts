import type { DBAdapter, DBAdapterInstance, DBTransactionAdapter, Where } from 'better-auth';
import type { createIdentityCrypto } from './identity-crypto';

export function withEmailVault(factory: DBAdapterInstance, identity: ReturnType<typeof createIdentityCrypto>): DBAdapterInstance {
  const normalize = (value: string) => value.trim().toLowerCase();
  const lookup = (email: string) => identity.lookup('email', normalize(email));

  function predicate(model: string, conditions: Where[] = []) {
    return conditions.map(condition => {
      if (model !== 'user' || condition.field !== 'email') return condition;
      if ((condition.operator && condition.operator !== 'eq') || typeof condition.value !== 'string') {
        throw new Error('Unsupported email lookup');
      }
      return { ...condition, value: lookup(condition.value) };
    });
  }

  function write<T extends object>(model: string, data: T): T {
    if (model !== 'user' || !('email' in data)) return data;
    if (typeof data.email !== 'string') throw new Error('Invalid email value');
    const email = normalize(data.email);
    const index = lookup(email);
    return { ...data, email: index, emailCiphertext: identity.seal('auth-email:' + index, email) };
  }

  function read<T>(model: string, data: T): T {
    if (model !== 'user' || !data || typeof data !== 'object' || !('email' in data)) return data;
    if (typeof data.email !== 'string' || !('emailCiphertext' in data) || typeof data.emailCiphertext !== 'string') {
      throw new Error('Encrypted email is unavailable');
    }
    const { email, emailCiphertext, ...fields } = data;
    return { ...fields, email: identity.open('auth-email:' + email, emailCiphertext) } as T;
  }

  function select(model: string, fields?: string[]) {
    return model === 'user' && fields?.includes('email') ? [...new Set([...fields, 'emailCiphertext'])] : fields;
  }

  function wrap(adapter: DBTransactionAdapter): DBTransactionAdapter {
    return {
      ...adapter,
      create: async args => read(args.model, await adapter.create({
        ...args, data: write(args.model, args.data), select: select(args.model, args.select),
      })),
      findOne: async args => read(args.model, await adapter.findOne({
        ...args, where: predicate(args.model, args.where), select: select(args.model, args.select),
      })),
      findMany: async <T>(args: Parameters<DBTransactionAdapter['findMany']>[0]) => (
        await adapter.findMany<T>({ ...args, where: predicate(args.model, args.where), select: select(args.model, args.select) })
      ).map(row => read(args.model, row)),
      count: args => adapter.count({ ...args, where: predicate(args.model, args.where) }),
      update: async args => read(args.model, await adapter.update({
        ...args, where: predicate(args.model, args.where), update: write(args.model, args.update),
      })),
      updateMany: args => adapter.updateMany({
        ...args, where: predicate(args.model, args.where), update: write(args.model, args.update),
      }),
      delete: args => adapter.delete({ ...args, where: predicate(args.model, args.where) }),
      deleteMany: args => adapter.deleteMany({ ...args, where: predicate(args.model, args.where) }),
      consumeOne: async args => read(args.model, await adapter.consumeOne({ ...args, where: predicate(args.model, args.where) })),
      incrementOne: async args => {
        if (args.model === 'user' && Object.hasOwn(args.increment, 'email')) throw new Error('Invalid email increment');
        return read(args.model, await adapter.incrementOne({
          ...args, where: predicate(args.model, args.where), set: args.set && write(args.model, args.set),
        }));
      },
    };
  }

  return options => {
    const adapter: DBAdapter = factory(options);
    return { ...wrap(adapter), transaction: callback => adapter.transaction(tx => callback(wrap(tx))) };
  };
}
