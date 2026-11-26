import { createPrismaClient } from './client';
import { demoCredentials, provisionDemoUsers } from './demo-users';
import { loadFixtures } from './fixtures';

async function main() {
  const credentials = await demoCredentials();
  const fixtures = loadFixtures();
  const prisma = createPrismaClient();
  try {
    // Development snapshot: replace all three tables atomically. Delete children
    // first, then insert parents first so that RESTRICT foreign keys stay valid.
    await prisma.$transaction(async (tx) => {
      const userId = await provisionDemoUsers(tx, credentials);
      await tx.order.deleteMany();
      await tx.instrument.deleteMany();
      await tx.contractType.deleteMany();
      await tx.contractType.createMany({ data: fixtures.contracts });
      await tx.instrument.createMany({ data: fixtures.instruments });
      await tx.order.createMany({ data: fixtures.orders.map((order) => ({ ...order, userId })) });
      // Explicit fixture IDs do not advance PostgreSQL's sequence. Keep its
      // high-water mark when reseeding so future POSTs cannot reuse issued IDs.
      await tx.$queryRaw`
        SELECT setval('public.orders_id_seq',
          GREATEST((SELECT MAX(id) FROM public.orders),
                   (SELECT last_value FROM public.orders_id_seq)), true)::text
      `;
    });
    console.log('Seeded development snapshot: 6 contract types, 108 instruments, 213 orders.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch(() => {
  console.error('Seed failed. Check migrations, DATABASE_URL and both demo password settings.');
  process.exitCode = 1;
});
