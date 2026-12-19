// server/scripts/backfillSchedules.js
'use strict';
require('dotenv').config();

const prisma = require('../src/config/prismaClient');
const { backfillSchedules } = require('../src/services/backfillService');

async function main() {
  const args = process.argv.slice(2);
  const execute = args.includes('--execute');
  const dryRun = !execute;

  const admin = await prisma.user.findFirst({
    where: { role: 'ADMIN', isActive: true },
    select: { id: true, email: true },
  });

  console.log(`Running schedule backfill (dryRun=${dryRun}, admin=${admin ? admin.email : 'none'})...`);
  const summary = await backfillSchedules({
    dryRun,
    userId: admin ? admin.id : null,
  });

  console.log('Backfill Summary:', JSON.stringify({
    ...summary,
    backfilledLoanIds: `${summary.backfilledLoanIds.length} loan(s)`,
  }, null, 2));
}

main()
  .catch((err) => {
    console.error('Backfill script failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
