import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { SeatsController } from './seats.controller';
import { SeatsLeftCache } from './seats-left.cache';
import { SeatsRepository } from './seats.repository';
import { SeatsService } from './seats.service';

@Module({
  imports: [AuditModule],
  controllers: [SeatsController],
  providers: [SeatsRepository, SeatsService, SeatsLeftCache],
  exports: [SeatsRepository, SeatsLeftCache],
})
export class SeatsModule {}
