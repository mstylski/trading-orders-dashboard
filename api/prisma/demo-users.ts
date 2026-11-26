import { argon2id, hash } from 'argon2';
import { Prisma } from './generated/client';

export async function demoCredentials() {
  return Promise.all(
    ['a', 'b'].map(async (account) => {
      const name = 'DEMO_' + account.toUpperCase() + '_PASSWORD';
      const password = process.env[name];
      if (!password || password.length > 256)
        throw new Error('Set ' + name + ' (1–256 characters).');
      return { login: 'demo-' + account, passwordHash: await hash(password, { type: argon2id }) };
    }),
  );
}

export async function provisionDemoUsers(
  tx: Prisma.TransactionClient,
  credentials: Awaited<ReturnType<typeof demoCredentials>>,
) {
  const users = [];
  for (const { login, passwordHash } of credentials) {
    users.push(
      await tx.user.upsert({
        where: { login },
        create: { login, passwordHash },
        update: { passwordHash },
        select: { id: true },
      }),
    );
  }
  await tx.session.deleteMany({ where: { userId: { in: users.map(({ id }) => id) } } });
  return users[0].id;
}
