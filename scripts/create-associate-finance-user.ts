/**
 * One-off: seed an Associate Finance user.
 *
 * Run with: `npx ts-node scripts/create-associate-finance-user.ts`
 *
 * Skips if a user with the same email already exists (idempotent).
 */
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { BCRYPT_ROUNDS } from '../src/common/config/thresholds';

const NAME = 'Associate Finance';
const EMAIL = 'associate.finance@example.com';
const PASSWORD = 'password123'; // matches the seed-default password convention

async function main() {
  const prisma = new PrismaClient();
  const existing = await prisma.user.findFirst({ where: { email: EMAIL, deletedAt: null } });
  if (existing) {
    console.log(`✓ Already exists: ${existing.email} (role: ${existing.role})`);
    await prisma.$disconnect();
    return;
  }
  const hash = await bcrypt.hash(PASSWORD, BCRYPT_ROUNDS);
  const user = await prisma.user.create({
    data: {
      name: NAME,
      email: EMAIL,
      password: hash,
      role: 'ASSOCIATE_FINANCE',
      // Cross-dept role — no specific department, matches the FINANCE pattern.
      departmentId: null,
    },
  });
  console.log(`✓ Created user`);
  console.log(`  id:       ${user.id}`);
  console.log(`  name:     ${user.name}`);
  console.log(`  email:    ${user.email}`);
  console.log(`  role:     ${user.role}`);
  console.log(`  password: ${PASSWORD}  (tell them to change after first login)`);
  await prisma.$disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
