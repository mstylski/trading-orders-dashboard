import { createPrismaClient } from './client';
import { demoCredentials, provisionDemoUsers } from './demo-users';

async function main() {
  const credentials = await demoCredentials();
  const prisma = createPrismaClient();
  try {
    await prisma.$transaction((tx) => provisionDemoUsers(tx, credentials));
    console.log('Configured demo-a and demo-b.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch(() => {
  console.error(
    'Could not configure demo users. Check database migrations and demo password settings.',
  );
  process.exitCode = 1;
});
