import {
  Body,
  Controller,
  Get,
  Post,
  Param,
  Req,
  UseGuards,
  ParseUUIDPipe,
  Headers,
  Header,
  HttpCode,
  StreamableFile,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { SCHOOL_ADMIN_ROLES, UserRole } from '../../common/enums/roles.enum';
import type { RequestWithUser } from '../../common/types/auth.types';
import { requireUserId } from '../school/school-http.util';
import { AssessmentService } from './assessment.service';
import * as D from './dto/assessment.dto';

/** Teacher review, finalization/publication, exports and cost reports. */
@Controller('assessments')
@UseGuards(RolesGuard)
export class AssessmentReviewController {
  constructor(private readonly service: AssessmentService) {}
  @Get(':assessmentId/ai-agreement')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  aiAgreement(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
  ) {
    return this.service.aiAgreement(requireUserId(req), assessmentId);
  }
  @Get(':assessmentId/costs')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  costReport(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
  ) {
    return this.service.costReport(requireUserId(req), assessmentId);
  }
  @Post(':assessmentId/submissions/:submissionId/reviews')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  review(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('submissionId', ParseUUIDPipe) submissionId: string,
    @Body() dto: D.ReviewDto,
  ) {
    const actor = requireUserId(req);
    return this.service.review(actor, assessmentId, submissionId, dto);
  }
  @Post(':assessmentId/submissions/:submissionId/manual-review')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  manualReview(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('submissionId', ParseUUIDPipe) submissionId: string,
    @Body() dto: D.ManualReviewDto,
  ) {
    return this.service.manualReview(
      requireUserId(req),
      assessmentId,
      submissionId,
      dto,
    );
  }
  @Post(':assessmentId/submissions/:submissionId/review-approval')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  approveReview(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('submissionId', ParseUUIDPipe) submissionId: string,
    @Body() dto: D.ApproveReviewDto,
  ) {
    return this.service.approveReview(
      requireUserId(req),
      assessmentId,
      submissionId,
      dto,
    );
  }
  @Post(':assessmentId/finalizations')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  @HttpCode(200)
  finalize(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Body() dto: D.FinalizationsDto,
    @Headers('idempotency-key') key: string,
  ) {
    const actor = requireUserId(req);
    return this.service.finalize(actor, assessmentId, dto, key);
  }
  @Post(':assessmentId/publications/:publicationId/withdraw')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  @HttpCode(200)
  withdraw(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('publicationId', ParseUUIDPipe) publicationId: string,
    @Body() dto: D.WithdrawDto,
    @Headers('idempotency-key') key: string,
  ) {
    const actor = requireUserId(req);
    return this.service.withdraw(actor, assessmentId, publicationId, dto, key);
  }
  @Post(':assessmentId/exports')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  @HttpCode(202)
  export(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Body() dto: D.ExportDto,
    @Headers('idempotency-key') key: string,
  ) {
    const actor = requireUserId(req);
    return this.service.export(actor, assessmentId, dto, key);
  }
  @Get(':assessmentId/exports/:exportId')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  exportDetail(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('exportId', ParseUUIDPipe) exportId: string,
  ) {
    const actor = requireUserId(req);
    return this.service.exportDetail(actor, assessmentId, exportId);
  }
  @Get(':assessmentId/exports/:exportId/content')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @Header('Cache-Control', 'private, no-store')
  @Header('Pragma', 'no-cache')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Content-Security-Policy', "default-src 'none'; sandbox")
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  async exportContent(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) id: string,
    @Param('exportId', ParseUUIDPipe) exportId: string,
  ) {
    const content = await this.service.exportContent(
      requireUserId(req),
      id,
      exportId,
    );
    return new StreamableFile(content.bytes, {
      type: content.mime,
      disposition: content.disposition,
      length: content.bytes.length,
    });
  }
  @Get(':assessmentId/exports/:exportId/access')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  exportAccess(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('exportId', ParseUUIDPipe) exportId: string,
  ) {
    const actor = requireUserId(req);
    return this.service.exportAccess(actor, assessmentId, exportId);
  }
}
