import { Controller, Get, Param } from '@nestjs/common';
import { ErrorCode } from '../common/errors/error-codes';
import { uuidParam } from '../common/pipes/uuid-param.pipe';
import { SeatsService } from './seats.service';

@Controller('jameyas/:jameyaId/seats')
export class SeatsController {
  constructor(private readonly seatsService: SeatsService) {}

  /** Seat map for a Jameya. Public: it shows no personal data. */
  @Get()
  listSeats(@Param('jameyaId', uuidParam(ErrorCode.JAMEYA_NOT_FOUND)) jameyaId: string) {
    return this.seatsService.listSeats(jameyaId);
  }
}
