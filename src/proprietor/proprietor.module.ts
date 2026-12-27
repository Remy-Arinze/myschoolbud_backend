import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { BursaryModule } from '../bursary/bursary.module';
import { ProprietorController } from './proprietor.controller';
import { ProprietorService } from './proprietor.service';

@Module({
  imports: [DatabaseModule, BursaryModule],
  controllers: [ProprietorController],
  providers: [ProprietorService],
})
export class ProprietorModule {}
