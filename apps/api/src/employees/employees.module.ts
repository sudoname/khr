import { Module } from '@nestjs/common';
import { BonusController } from './bonus.controller';
import { BonusService } from './bonus.service';
import { EmployeesController } from './employees.controller';
import { EmployeesService } from './employees.service';
import { OnboardingController } from './onboarding.controller';
import { OnboardingService } from './onboarding.service';

@Module({
  controllers: [EmployeesController, OnboardingController, BonusController],
  providers: [EmployeesService, OnboardingService, BonusService],
  exports: [EmployeesService],
})
export class EmployeesModule {}
