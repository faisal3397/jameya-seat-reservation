import { Injectable } from '@nestjs/common';
import { DomainError } from '../common/errors/domain-error';
import { ErrorCode } from '../common/errors/error-codes';
import { DatabaseService } from '../database/database.service';
import { SeatResponse, toSeatResponse } from './seat.response';
import { SeatsRepository } from './seats.repository';

@Injectable()
export class SeatsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly seats: SeatsRepository,
  ) {}

  async listSeats(jameyaId: string): Promise<{ jameyaId: string; seats: SeatResponse[] }> {
    const jameya = await this.db.query('SELECT id FROM jameyas WHERE id = $1', [jameyaId]);
    if (jameya.length === 0) {
      throw new DomainError(ErrorCode.JAMEYA_NOT_FOUND, 'Jameya not found');
    }
    const seats = await this.seats.listForJameya(jameyaId);
    return { jameyaId, seats: seats.map(toSeatResponse) };
  }
}
