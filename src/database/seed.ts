import { Pool } from 'pg';
import { loadConfig } from '../config/app-config';
import {
  SEED_JAMEYA_ID,
  SEED_SEAT_COUNT,
  SEED_USERS,
  seedSeatJoiningFee,
  seedSeatMaxRiskTier,
} from './seed-data';

/**
 * Command line entry point: npm run seed
 * Inserts one Jameya with 12 seats and a few users with different eligibility.
 * Safe to run more than once.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  if (!config.databaseUrl) {
    throw new Error('DATABASE_URL is not set');
  }
  const pool = new Pool({ connectionString: config.databaseUrl });
  try {
    await pool.query(
      `INSERT INTO jameyas (id, name, monthly_amount, duration_months, is_featured, status)
       VALUES ($1, 'Demo Jameya, 12 months', 1000.00, $2, true, 'open')
       ON CONFLICT (id) DO NOTHING`,
      [SEED_JAMEYA_ID, SEED_SEAT_COUNT],
    );

    for (let seatNumber = 1; seatNumber <= SEED_SEAT_COUNT; seatNumber++) {
      await pool.query(
        `INSERT INTO seats (jameya_id, seat_number, payout_month, joining_fee, max_risk_tier)
         VALUES ($1, $2, (date_trunc('month', now()) + make_interval(months => $2))::date, $3, $4)
         ON CONFLICT (jameya_id, seat_number) DO NOTHING`,
        [
          SEED_JAMEYA_ID,
          seatNumber,
          seedSeatJoiningFee(seatNumber),
          seedSeatMaxRiskTier(seatNumber),
        ],
      );
    }

    for (const user of SEED_USERS) {
      await pool.query(
        `INSERT INTO users (id, name, kyc_status, risk_tier, eligibility_checked_at)
         VALUES ($1, $2, $3, $4, NULL)
         ON CONFLICT (id) DO NOTHING`,
        [user.id, user.name, user.kycStatus, user.riskTier],
      );
    }

    console.log(`Seeded Jameya ${SEED_JAMEYA_ID} with ${SEED_SEAT_COUNT} seats`);
    for (const user of SEED_USERS) {
      console.log(`  user ${user.id}  ${user.name}`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
