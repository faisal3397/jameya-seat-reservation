import {
  Controller,
  Delete,
  Get,
  Headers,
  HttpStatus,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Response } from 'express';
import { CurrentUserId } from '../common/auth/current-user-id.decorator';
import { UserIdGuard } from '../common/auth/user-id.guard';
import { ErrorCode } from '../common/errors/error-codes';
import { uuidParam } from '../common/pipes/uuid-param.pipe';
import { IDEMPOTENCY_KEY_HEADER, requireIdempotencyKey } from './idempotency-key';
import { ReservationPaymentsService } from './reservation-payments.service';
import { ReservationsService } from './reservations.service';

@Controller()
@UseGuards(UserIdGuard)
export class ReservationsController {
  constructor(
    private readonly reservations: ReservationsService,
    private readonly reservationPayments: ReservationPaymentsService,
  ) {}

  /** 201 for a new hold; 200 when a request with the same Idempotency-Key is replayed. */
  @Post('seats/:seatId/reservations')
  async reserve(
    @CurrentUserId() userId: string,
    @Param('seatId', uuidParam(ErrorCode.SEAT_NOT_FOUND)) seatId: string,
    @Headers(IDEMPOTENCY_KEY_HEADER) idempotencyKeyHeader: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const idempotencyKey = requireIdempotencyKey(idempotencyKeyHeader);
    const result = await this.reservations.reserve(userId, seatId, idempotencyKey);
    response.status(result.created ? HttpStatus.CREATED : HttpStatus.OK);
    return result.reservation;
  }

  @Get('reservations/:reservationId')
  getReservation(
    @CurrentUserId() userId: string,
    @Param('reservationId', uuidParam(ErrorCode.RESERVATION_NOT_FOUND)) reservationId: string,
  ) {
    return this.reservations.getForOwner(userId, reservationId);
  }

  @Delete('reservations/:reservationId')
  cancelReservation(
    @CurrentUserId() userId: string,
    @Param('reservationId', uuidParam(ErrorCode.RESERVATION_NOT_FOUND)) reservationId: string,
  ) {
    return this.reservations.cancel(userId, reservationId);
  }

  /** 201 for a new payment; 200 when a pending payment already exists for the reservation. */
  @Post('reservations/:reservationId/payments')
  async startPayment(
    @CurrentUserId() userId: string,
    @Param('reservationId', uuidParam(ErrorCode.RESERVATION_NOT_FOUND)) reservationId: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.reservationPayments.startPayment(userId, reservationId);
    response.status(result.created ? HttpStatus.CREATED : HttpStatus.OK);
    return result.payment;
  }
}
