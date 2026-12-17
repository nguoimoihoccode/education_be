import { Module } from '@nestjs/common';
import { CostOverviewController } from './cost-overview.controller';
import { CostOverviewService } from './cost-overview.service';
import { UsersModule } from '../users/users.module';

@Module({
  // RolesGuard injects UsersService, so this module must be able to resolve
  // it. Without UsersModule Nest fails at bootstrap.
  imports: [UsersModule],
  controllers: [CostOverviewController],
  providers: [CostOverviewService],
})
export class CostOverviewModule {}
