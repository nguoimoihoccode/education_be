import {
  Body,
  Controller,
  Get,
  Post,
  Patch,
  Put,
  Param,
  Query,
  Req,
  UseGuards,
  ParseUUIDPipe,
  Headers,
  Header,
  HttpCode,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { memoryStorage } from 'multer';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { SCHOOL_ADMIN_ROLES, UserRole } from '../../common/enums/roles.enum';
import type { RequestWithUser } from '../../common/types/auth.types';
import { requireUserId } from '../school/school-http.util';
import { AssessmentService } from './assessment.service';
import * as D from './dto/assessment.dto';

/**
 * Assessment runs and setup (context, pilot scopes, local uploads, roster).
 *
 * Registered before the submission/exam/review controllers so the static
 * routes (`published/:publicationId`, `cost-summary`, `pilot-scopes`,
 * `local-uploads`) match before the `:assessmentId` parameter routes.
 */
@Controller('assessments')
@UseGuards(RolesGuard)
export class AssessmentController {
  constructor(private readonly service: AssessmentService) {}
  @Get('context')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  context(@Req() req: RequestWithUser) {
    const actor = requireUserId(req);
    return this.service.context(actor);
  }
  @Get('context/roster')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  roster(
    @Req() req: RequestWithUser,
    @Query('classId', ParseUUIDPipe) classId: string,
    @Query('subjectId', ParseUUIDPipe) subjectId: string,
  ) {
    const actor = requireUserId(req);
    return this.service.roster(actor, classId, subjectId);
  }
  @Get('published/:publicationId')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Header('Cache-Control', 'private, no-store')
  published(
    @Req() req: RequestWithUser,
    @Param('publicationId', ParseUUIDPipe) publicationId: string,
  ) {
    const actor = requireUserId(req);
    return this.service.published(actor, publicationId);
  }
  /** School-wide model spend per local day and per assessment. */
  @Get('cost-summary')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Header('Cache-Control', 'private, no-store')
  @Roles(...SCHOOL_ADMIN_ROLES)
  costSummary(
    @Req() req: RequestWithUser,
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    return this.service.schoolCostSummary(requireUserId(req), from, to);
  }
  /** Operations only: which class × subject scopes are open, paused or closed. */
  @Get('pilot-scopes')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.ADMIN)
  pilotScopes(
    @Query('schoolId', new ParseUUIDPipe({ optional: true }))
    schoolId?: string,
  ) {
    return this.service.pilotScopes(schoolId);
  }
  @Put('pilot-scopes')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.ADMIN)
  setPilotScope(@Req() req: RequestWithUser, @Body() dto: D.PilotScopeDto) {
    const actor = requireUserId(req);
    return this.service.setPilotScope(actor, dto);
  }
  @Post('local-uploads')
  @Public()
  @Throttle({ default: { limit: 300, ttl: 60000 } })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 55 * 1024 * 1024, files: 1 },
    }),
  )
  @Header('Cache-Control', 'private, no-store')
  localUpload(
    @Body() body: Record<string, string>,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.service.acceptLocalUpload(body ?? {}, file);
  }
  @Post('')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  create(
    @Req() req: RequestWithUser,
    @Body() dto: D.AssessmentCreateDto,
    @Headers('idempotency-key') key: string,
  ) {
    const actor = requireUserId(req);
    return this.service.create(actor, dto, key);
  }
  @Get('')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  list(@Req() req: RequestWithUser, @Query() query: Record<string, string>) {
    const actor = requireUserId(req);
    return this.service.list(actor, query);
  }
  @Get(':assessmentId')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  detail(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
  ) {
    const actor = requireUserId(req);
    return this.service.detail(actor, assessmentId);
  }
  @Patch(':assessmentId')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  patch(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Body() dto: D.AssessmentPatchDto,
  ) {
    const actor = requireUserId(req);
    return this.service.patch(actor, assessmentId, dto);
  }
  @Post(':assessmentId/roster')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  addRoster(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
    @Body() dto: D.RosterDto,
  ) {
    const actor = requireUserId(req);
    return this.service.addRoster(actor, assessmentId, dto);
  }
  @Post(':assessmentId/archive')
  @Header('Cache-Control', 'private, no-store')
  @Roles(UserRole.TEACHER, ...SCHOOL_ADMIN_ROLES)
  @HttpCode(200)
  archive(
    @Req() req: RequestWithUser,
    @Param('assessmentId', ParseUUIDPipe) assessmentId: string,
  ) {
    const actor = requireUserId(req);
    return this.service.archive(actor, assessmentId);
  }
}
