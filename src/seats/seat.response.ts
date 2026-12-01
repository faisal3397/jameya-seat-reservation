import { SeatRow, SeatStatus } from './seats.repository';

export interface SeatResponse {
  seatId: string;
  seatNumber: number;
  payoutMonth: string;
  joiningFee: string;
  currency: 'SAR';
  maxRiskTier: string;
  status: SeatStatus;
}

export function toSeatResponse(row: SeatRow): SeatResponse {
  return {
    seatId: row.id,
    seatNumber: row.seat_number,
    payoutMonth: row.payout_month,
    joiningFee: row.joining_fee,
    currency: 'SAR',
    maxRiskTier: row.max_risk_tier,
    status: row.status,
  };
}
