export type ReservationStatus = 'active' | 'confirmed' | 'expired' | 'cancelled' | 'failed';

export interface ReservationRow {
  id: string;
  seat_id: string;
  user_id: string;
  status: ReservationStatus;
  expires_at: Date;
  idempotency_key: string;
  created_at: Date;
}

export const RESERVATION_COLUMNS = `id, seat_id, user_id, status, expires_at, idempotency_key, created_at`;

export interface ReservationResponse {
  reservationId: string;
  seatId: string;
  status: ReservationStatus;
  expiresAt: string;
}

export function toReservationResponse(row: ReservationRow): ReservationResponse {
  return {
    reservationId: row.id,
    seatId: row.seat_id,
    status: row.status,
    expiresAt: row.expires_at.toISOString(),
  };
}
