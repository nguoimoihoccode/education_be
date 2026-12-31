import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ASSESSMENT_ENTITIES } from './entities/assessment.entities';
import { AssessmentController } from './assessment.controller';
import { AssessmentSubmissionController } from './assessment-submission.controller';
import { AssessmentExamController } from './assessment-exam.controller';
import { AssessmentReviewController } from './assessment-review.controller';
import { AssessmentAiChatController } from './assessment-ai-chat.controller';
import { AssessmentService } from './assessment.service';
import { AssessmentRetentionService } from './services/assessment-retention.service';
import { AssessmentRuntimeModule } from './runtime/assessment-runtime.module';
import { SchoolModule } from '../school/school.module';
import { UsersModule } from '../users/users.module';
import { RolesGuard } from '../../common/guards/roles.guard';
@Module({
  imports: [
    SchoolModule,
    // RolesGuard injects UsersService, so the module that provides the guard
    // must be able to resolve it. Without this Nest fails at bootstrap.
    UsersModule,
    AssessmentRuntimeModule,
    TypeOrmModule.forFeature(ASSESSMENT_ENTITIES),
  ],
  // AssessmentController is first on purpose: its static routes (published,
  // cost-summary, pilot-scopes, local-uploads) must be registered before the
  // :assessmentId parameter routes declared by the other controllers.
  controllers: [
    AssessmentController,
    AssessmentSubmissionController,
    AssessmentExamController,
    AssessmentReviewController,
    AssessmentAiChatController,
  ],
  providers: [AssessmentService, AssessmentRetentionService, RolesGuard],
  exports: [AssessmentService],
})
export class AssessmentModule {}
