import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../common/decorators';
import { BonusService } from './bonus.service';

@ApiTags('bonuses')
@Controller('bonuses')
export class BonusController {
  constructor(private readonly bonuses: BonusService) {}

  @RequirePermission('employee.read.self')
  @Get('me')
  mine() {
    return this.bonuses.myAwards();
  }

  @RequirePermission('compensation.read')
  @Get()
  all() {
    return this.bonuses.allAwards();
  }
}
