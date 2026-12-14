import { createPrismaClient } from './client';
import { demoCredentials } from './demo-users';
import { loadFixtures } from './fixtures';

// Separate from the destructive developer/test seed. Explicit, transactional,
// serialized, and recorded once; restarts never reset passwords or sessions.
async function main() {
  const prisma = createPrismaClient();
  try {
    const credentials = await demoCredentials();
    const fixtures = loadFixtures();
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(120012)`;
        const done = await tx.$queryRaw<
          { name: string }[]
        >`SELECT name FROM app_initializations WHERE name = 'demo-v1'`;
        if (done.length) return;
        const users: { id: number }[] = [];
        for (const credential of credentials) {
          const user = await tx.user.upsert({
            where: { login: credential.login },
            create: credential,
            update: {},
          });
          // The ownership migration creates this deliberately unusable placeholder.
          await tx.user.updateMany({
            where: {
              id: user.id,
              passwordHash:
                '$argon2id$v=19$m=65536,t=3,p=4$DbG0zK3OMZ3aeQbc/Ck82w$qbsqleDDqh38G/QJR30RdXlnibY+QvGJMTzaV+qGrHU',
            },
            data: { passwordHash: credential.passwordHash },
          });
          users.push(user);
        }
        // Import a snapshot only into an empty business database.
        if (
          (await tx.order.count()) === 0 &&
          (await tx.instrument.count()) === 0 &&
          (await tx.contractType.count()) === 0
        ) {
          await tx.contractType.createMany({ data: fixtures.contracts });
          await tx.instrument.createMany({ data: fixtures.instruments });
          await tx.order.createMany({
            data: fixtures.orders.map((order) => ({ ...order, userId: users[0].id })),
          });
          await tx.$queryRaw`SELECT setval('public.orders_id_seq', GREATEST((SELECT MAX(id) FROM orders), (SELECT last_value FROM orders_id_seq)), true)::text`;
        }
        await tx.$executeRaw`INSERT INTO app_initializations(name) VALUES ('demo-v1')`;
      },
      { timeout: 15_000 },
    );
    console.log(
      'Initialization complete; existing credentials, sessions and business records retained.',
    );
  } finally {
    await prisma.$disconnect();
  }
}
void main().catch(() => {
  console.error('Initialization failed. Check migrations and demo password configuration.');
  process.exitCode = 1;
});
