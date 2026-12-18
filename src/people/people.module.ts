import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { PeopleController } from './people.controller';
import { PersonCardService } from './person-card.service';

@Module({
  imports: [DatabaseModule],
  controllers: [PeopleController],
  providers: [PersonCardService],
})
export class PeopleModule {}
