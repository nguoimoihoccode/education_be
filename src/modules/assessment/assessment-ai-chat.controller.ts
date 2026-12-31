import {
  Body,
  Controller,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { SCHOOL_ADMIN_ROLES, UserRole } from '../../common/enums/roles.enum';
import type { RequestWithUser } from '../../common/types/auth.types';
import { requireUserId } from '../school/school-http.util';
import { AssessmentService } from './assessment.service';
import * as D from './dto/assessment.dto';

/**
 * Teacher "Hỏi AI" grading chat (D2). Thin route only: access checks, pilot
 * gate, grounding data and the LiteLLM call live in AssessmentAiChatService.
 */
@Controller('assessments')
@UseGuards(RolesGuard)
export class AssessmentAiChatController {
  constructor(private readonly service: AssessmentService) {}

  @Post(':assessmentId/submissions/:submissionId/ai-chat')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  aiChat(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('submissionId', ParseUUIDPipe) submissionId: string,
    @Body() dto: D.AiChatDto,
  ) {
    return this.service.aiChat(
      requireUserId(req),
      assessmentId,
      submissionId,
      dto.question,
    );
  }
}
