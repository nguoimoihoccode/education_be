import {
  Body,
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Query,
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

/** Submissions, uploads, pages, processing and external-text release. */
@Controller('assessments')
@UseGuards(RolesGuard)
export class AssessmentSubmissionController {
  constructor(private readonly service: AssessmentService) {}
  @Post(':assessmentId/submissions')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  createSubmission(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Body() dto: D.SubmissionCreateDto,
  ) {
    const actor = requireUserId(req);
    return this.service.createSubmission(actor, assessmentId, dto);
  }
  @Get(':assessmentId/submissions')
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  submissions(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Query() query: Record<string, string>,
  ) {
    const actor = requireUserId(req);
    return this.service.submissions(actor, assessmentId, query);
  }
  @Get(':assessmentId/submissions/:submissionId')
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  submissionDetail(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('submissionId', ParseUUIDPipe) submissionId: string,
  ) {
    const actor = requireUserId(req);
    return this.service.submissionDetail(actor, assessmentId, submissionId);
  }
  @Patch(':assessmentId/submissions/:submissionId/identity')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  identity(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('submissionId', ParseUUIDPipe) submissionId: string,
    @Body() dto: D.IdentityDto,
  ) {
    const actor = requireUserId(req);
    return this.service.identity(actor, assessmentId, submissionId, dto);
  }
  @Post(':assessmentId/uploads')
  @Throttle({ default: { limit: 240, ttl: 60000 } })
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  upload(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Body() dto: D.UploadDto,
  ) {
    const actor = requireUserId(req);
    return this.service.upload(actor, assessmentId, dto);
  }
  @Post(':assessmentId/assets/:assetId/complete')
  @Throttle({ default: { limit: 240, ttl: 60000 } })
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  @HttpCode(202)
  complete(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('assetId', ParseUUIDPipe) assetId: string,
    @Headers('idempotency-key') key: string,
  ) {
    const actor = requireUserId(req);
    return this.service.complete(actor, assessmentId, assetId, key);
  }
  @Get(':assessmentId/assets/:assetId/content')
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Header('Cache-Control', 'private, no-store')
  @Header('Pragma', 'no-cache')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Content-Security-Policy', "default-src 'none'; sandbox")
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  async assetContent(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) id: string,
    @Param('assetId', ParseUUIDPipe) assetId: string,
  ) {
    const content = await this.service.assetContent(
      requireUserId(req),
      id,
      assetId,
    );
    return new StreamableFile(content.bytes, {
      type: content.mime,
      disposition: content.disposition,
      length: content.bytes.length,
    });
  }
  @Get(':assessmentId/assets/:assetId/access')
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  assetAccess(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('assetId', ParseUUIDPipe) assetId: string,
  ) {
    const actor = requireUserId(req);
    return this.service.assetAccess(actor, assessmentId, assetId);
  }
  @Post(':assessmentId/submissions/:submissionId/manual-only')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  @HttpCode(200)
  selectManualOnly(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) id: string,
    @Param('submissionId', ParseUUIDPipe) submissionId: string,
    @Body() dto: D.ExternalTextRevokeDto,
    @Headers('idempotency-key') key: string,
  ) {
    return this.service.selectManualOnly(
      requireUserId(req),
      id,
      submissionId,
      dto,
      key,
    );
  }
  @Get(':assessmentId/submissions/:submissionId/external-text')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  externalTextPreview(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) id: string,
    @Param('submissionId', ParseUUIDPipe) submissionId: string,
  ) {
    return this.service.externalTextPreview(
      requireUserId(req),
      id,
      submissionId,
    );
  }
  @Post(':assessmentId/submissions/:submissionId/external-text')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  @HttpCode(202)
  releaseExternalText(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) id: string,
    @Param('submissionId', ParseUUIDPipe) submissionId: string,
    @Body() dto: D.ExternalTextReleaseDto,
    @Headers('idempotency-key') key: string,
  ) {
    return this.service.releaseExternalText(
      requireUserId(req),
      id,
      submissionId,
      dto,
      key,
    );
  }
  @Post(':assessmentId/submissions/:submissionId/external-text/revoke')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  @HttpCode(200)
  revokeExternalText(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) id: string,
    @Param('submissionId', ParseUUIDPipe) submissionId: string,
    @Body() dto: D.ExternalTextRevokeDto,
    @Headers('idempotency-key') key: string,
  ) {
    return this.service.revokeExternalText(
      requireUserId(req),
      id,
      submissionId,
      dto,
      key,
    );
  }
  @Get(':assessmentId/pages/:pageId/content')
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Header('Cache-Control', 'private, no-store')
  @Header('Pragma', 'no-cache')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Content-Security-Policy', "default-src 'none'; sandbox")
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  async pageContent(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) id: string,
    @Param('pageId', ParseUUIDPipe) pageId: string,
    @Query('source') source?: string,
  ) {
    const content = await this.service.pageContent(
      requireUserId(req),
      id,
      pageId,
      source === 'original',
    );
    return new StreamableFile(content.bytes, {
      type: content.mime,
      disposition: content.disposition,
      length: content.bytes.length,
    });
  }
  @Get(':assessmentId/pages/:pageId/access')
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  pageAccess(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('pageId', ParseUUIDPipe) pageId: string,
    @Query('source') source?: string,
  ) {
    return this.service.pageAccess(
      requireUserId(req),
      assessmentId,
      pageId,
      source === 'original',
    );
  }
  @Patch(':assessmentId/pages/:pageId/selection')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  @HttpCode(202)
  selection(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('pageId', ParseUUIDPipe) pageId: string,
    @Body() dto: D.PageSelectionDto,
  ) {
    const actor = requireUserId(req);
    return this.service.selection(actor, assessmentId, pageId, dto);
  }
  @Post(':assessmentId/process')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  @HttpCode(202)
  process(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Body() dto: D.ProcessDto,
    @Headers('idempotency-key') key: string,
  ) {
    const actor = requireUserId(req);
    return this.service.process(actor, assessmentId, dto, key);
  }
  @Get(':assessmentId/progress')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  progress(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
  ) {
    const actor = requireUserId(req);
    return this.service.progress(actor, assessmentId);
  }
  @Get(':assessmentId/assets/:assetId/status')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  assetStatus(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('assetId', ParseUUIDPipe) assetId: string,
  ) {
    return this.service.assetStatus(requireUserId(req), assessmentId, assetId);
  }
  @Post(':assessmentId/jobs/:jobId/retry')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  @HttpCode(202)
  retry(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Param('jobId', ParseUUIDPipe) jobId: string,
    @Headers('idempotency-key') key: string,
  ) {
    const actor = requireUserId(req);
    return this.service.retry(actor, assessmentId, jobId, key);
  }
}
