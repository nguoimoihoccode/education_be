import {
  Body,
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Req,
  UseGuards,
  ParseUUIDPipe,
  Headers,
  Header,
  HttpCode,
} from '@nestjs/common';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { SCHOOL_ADMIN_ROLES, UserRole } from '../../common/enums/roles.enum';
import type { RequestWithUser } from '../../common/types/auth.types';
import { requireUserId } from '../school/school-http.util';
import { AssessmentService } from './assessment.service';
import * as D from './dto/assessment.dto';

/** Exam versions, Word import, answer-key approval and answer corrections. */
@Controller('assessments')
@UseGuards(RolesGuard)
export class AssessmentExamController {
  constructor(private readonly service: AssessmentService) {}
  @Post(':assessmentId/exam-imports')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  @HttpCode(202)
  importExam(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Body() dto: D.ExamImportDto,
    @Headers('idempotency-key') key: string,
  ) {
    return this.service.importExam(requireUserId(req), assessmentId, dto, key);
  }
  @Get(':assessmentId/exam-imports/:jobId')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  getExamImport(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('jobId', ParseUUIDPipe) jobId: string,
  ) {
    return this.service.getExamImport(requireUserId(req), assessmentId, jobId);
  }
  @Post(':assessmentId/submissions/:submissionId/exam-version')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  @HttpCode(202)
  assignExamVersion(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('submissionId', ParseUUIDPipe) submissionId: string,
    @Body() dto: D.AssignExamVersionDto,
    @Headers('idempotency-key') key: string,
  ) {
    return this.service.assignExamVersion(
      requireUserId(req),
      assessmentId,
      submissionId,
      dto,
      key,
    );
  }
  @Post(':assessmentId/exam-versions')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  createVersion(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Body() dto: D.ExamVersionDto,
  ) {
    const actor = requireUserId(req);
    return this.service.createVersion(actor, assessmentId, dto);
  }
  @Get(':assessmentId/exam-versions/:versionId')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  version(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
  ) {
    const actor = requireUserId(req);
    return this.service.version(actor, assessmentId, versionId);
  }
  @Get(':assessmentId/exam-versions/:versionId/impact')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  impact(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
  ) {
    const actor = requireUserId(req);
    return this.service.impact(actor, assessmentId, versionId);
  }
  @Post(':assessmentId/exam-versions/:versionId/approve')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  approveVersion(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Body() dto: D.ApproveVersionDto,
    @Headers('idempotency-key') key: string,
  ) {
    const actor = requireUserId(req);
    return this.service.approveVersion(
      actor,
      assessmentId,
      versionId,
      dto,
      key,
    );
  }
  @Patch(':assessmentId/submissions/:submissionId/answers/:questionKey')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  @HttpCode(202)
  answer(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('submissionId', ParseUUIDPipe) submissionId: string,
    @Param('questionKey') questionKey: string,
    @Body() dto: D.AnswerDto,
  ) {
    const actor = requireUserId(req);
    return this.service.answer(
      actor,
      assessmentId,
      submissionId,
      questionKey,
      dto,
    );
  }
}
