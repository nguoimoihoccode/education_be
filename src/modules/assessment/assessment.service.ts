import { Inject, Injectable, Optional } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { SchoolClassSubjectAccessService } from '../school/school-class-subject-access.service';
import { SchoolService } from '../school/school.service';
import { ASSESSMENT_STORAGE } from './assessment.ports';
import type { AssessmentStoragePort } from './assessment.ports';
import * as D from './dto/assessment.dto';
import { AssessmentCore } from './services/assessment-core';
import { AssessmentSetupService } from './services/assessment-setup.service';
import { AssessmentSubmissionService } from './services/assessment-submission.service';
import { AssessmentExamService } from './services/assessment-exam.service';
import { AssessmentAnswerService } from './services/assessment-answer.service';
import { AssessmentReviewService } from './services/assessment-review.service';
import { AssessmentFinalizationService } from './services/assessment-finalization.service';
import { AssessmentCostService } from './services/assessment-cost.service';
import { AssessmentAiChatService } from './services/assessment-ai-chat.service';

/**
 * Facade for the scanned-paper assessment use cases.
 *
 * The class keeps the public API the controller and tests already depend on; the
 * implementation is split into cohesive use-case services under `./services`.
 * `AssessmentCore` (the base class) owns the shared dependencies and the tenant,
 * pilot-gate, idempotency and audit helpers so the transaction boundaries stay
 * exactly where they were in the single-class service.
 */
@Injectable()
export class AssessmentService extends AssessmentCore {
  private readonly setupService: AssessmentSetupService;
  private readonly submissionService: AssessmentSubmissionService;
  private readonly examService: AssessmentExamService;
  private readonly answerService: AssessmentAnswerService;
  private readonly reviewService: AssessmentReviewService;
  private readonly finalizationService: AssessmentFinalizationService;
  private readonly costService: AssessmentCostService;
  private readonly aiChatService: AssessmentAiChatService;

  constructor(
    db: DataSource,
    access: SchoolClassSubjectAccessService,
    schools: SchoolService,
    @Optional()
    @Inject(ASSESSMENT_STORAGE)
    storage?: AssessmentStoragePort,
  ) {
    super(db, access, schools, storage);
    this.setupService = new AssessmentSetupService(this);
    this.submissionService = new AssessmentSubmissionService(this);
    this.examService = new AssessmentExamService(this);
    this.answerService = new AssessmentAnswerService(this);
    this.reviewService = new AssessmentReviewService(this);
    this.finalizationService = new AssessmentFinalizationService(this);
    this.costService = new AssessmentCostService(this);
    this.aiChatService = new AssessmentAiChatService(this);
  }

  async context(actor: number) {
    return this.setupService.context(actor);
  }
  async pilotScopes(schoolId?: string) {
    return this.setupService.pilotScopes(schoolId);
  }
  async setPilotScope(actor: number, d: D.PilotScopeDto) {
    return this.setupService.setPilotScope(actor, d);
  }
  async roster(actor: number, classId: string, subjectId: string) {
    return this.setupService.roster(actor, classId, subjectId);
  }
  async create(actor: number, d: D.AssessmentCreateDto, key?: string) {
    return this.setupService.create(actor, d, key);
  }
  async list(actor: number, q: any) {
    return this.setupService.list(actor, q);
  }
  async detail(actor: number, id: string) {
    return this.setupService.detail(actor, id);
  }
  async patch(actor: number, id: string, d: D.AssessmentPatchDto) {
    return this.setupService.patch(actor, id, d);
  }
  async addRoster(actor: number, id: string, d: D.RosterDto) {
    return this.setupService.addRoster(actor, id, d);
  }
  async createSubmission(actor: number, id: string, d: D.SubmissionCreateDto) {
    return this.submissionService.createSubmission(actor, id, d);
  }
  async submissions(actor: number, id: string, q: any) {
    return this.submissionService.submissions(actor, id, q);
  }
  async submissionDetail(actor: number, id: string, sId: string) {
    return this.submissionService.submissionDetail(actor, id, sId);
  }
  async identity(actor: number, id: string, sId: string, d: D.IdentityDto) {
    return this.submissionService.identity(actor, id, sId, d);
  }
  async acceptLocalUpload(
    fields: Record<string, string>,
    file?: { buffer: Buffer; mimetype?: string; size?: number },
  ) {
    return this.submissionService.acceptLocalUpload(fields, file);
  }
  async upload(actor: number, id: string, d: D.UploadDto) {
    return this.submissionService.upload(actor, id, d);
  }
  async complete(actor: number, id: string, assetId: string, key?: string) {
    return this.submissionService.complete(actor, id, assetId, key);
  }
  async assetAccess(actor: number, id: string, assetId: string) {
    return this.submissionService.assetAccess(actor, id, assetId);
  }
  async assetContent(actor: number, id: string, assetId: string) {
    return this.submissionService.assetContent(actor, id, assetId);
  }
  async process(actor: number, id: string, d: D.ProcessDto, key?: string) {
    return this.submissionService.process(actor, id, d, key);
  }
  async aiChat(actor: number, id: string, sId: string, question: string) {
    return this.aiChatService.chat(actor, id, sId, question);
  }
  async aiAgreement(actor: number, id: string) {
    return this.reviewService.aiAgreement(actor, id);
  }
  async costReport(actor: number, id: string) {
    return this.costService.costReport(actor, id);
  }
  async schoolCostSummary(actor: number, from: string, to: string) {
    return this.costService.schoolCostSummary(actor, from, to);
  }
  async progress(actor: number, id: string) {
    return this.submissionService.progress(actor, id);
  }
  async assetStatus(actor: number, id: string, assetId: string) {
    return this.submissionService.assetStatus(actor, id, assetId);
  }
  async getExamImport(actor: number, id: string, jobId: string) {
    return this.examService.getExamImport(actor, id, jobId);
  }
  async importExam(
    actor: number,
    id: string,
    dto: D.ExamImportDto,
    key?: string,
  ) {
    return this.examService.importExam(actor, id, dto, key);
  }
  async assignExamVersion(
    actor: number,
    id: string,
    submissionId: string,
    dto: D.AssignExamVersionDto,
    key?: string,
  ) {
    return this.examService.assignExamVersion(
      actor,
      id,
      submissionId,
      dto,
      key,
    );
  }
  async createVersion(actor: number, id: string, d: D.ExamVersionDto) {
    return this.examService.createVersion(actor, id, d);
  }
  async version(actor: number, id: string, vId: string) {
    return this.examService.version(actor, id, vId);
  }
  async impact(actor: number, id: string, vId: string) {
    return this.examService.impact(actor, id, vId);
  }
  async approveVersion(
    actor: number,
    id: string,
    vId: string,
    d: D.ApproveVersionDto,
    key?: string,
  ) {
    return this.examService.approveVersion(actor, id, vId, d, key);
  }
  async answer(
    actor: number,
    id: string,
    sId: string,
    questionKey: string,
    d: D.AnswerDto,
  ) {
    return this.answerService.answer(actor, id, sId, questionKey, d);
  }
  async selectManualOnly(
    actor: number,
    id: string,
    sId: string,
    d: D.ExternalTextRevokeDto,
    key?: string,
  ) {
    return this.answerService.selectManualOnly(actor, id, sId, d, key);
  }
  async externalTextPreview(actor: number, id: string, sId: string) {
    return this.answerService.externalTextPreview(actor, id, sId);
  }
  async releaseExternalText(
    actor: number,
    id: string,
    sId: string,
    d: D.ExternalTextReleaseDto,
    key?: string,
  ) {
    return this.answerService.releaseExternalText(actor, id, sId, d, key);
  }
  async revokeExternalText(
    actor: number,
    id: string,
    sId: string,
    d: D.ExternalTextRevokeDto,
    key?: string,
  ) {
    return this.answerService.revokeExternalText(actor, id, sId, d, key);
  }
  async pageAccess(
    actor: number,
    id: string,
    pageId: string,
    original = false,
  ) {
    return this.answerService.pageAccess(actor, id, pageId, original);
  }
  async pageContent(
    actor: number,
    id: string,
    pageId: string,
    original = false,
  ) {
    return this.answerService.pageContent(actor, id, pageId, original);
  }
  async selection(
    actor: number,
    id: string,
    pageId: string,
    d: D.PageSelectionDto,
  ) {
    return this.answerService.selection(actor, id, pageId, d);
  }
  async review(actor: number, id: string, sId: string, d: D.ReviewDto) {
    return this.reviewService.review(actor, id, sId, d);
  }
  async manualReview(
    actor: number,
    id: string,
    sId: string,
    d: D.ManualReviewDto,
  ) {
    return this.reviewService.manualReview(actor, id, sId, d);
  }
  async approveReview(
    actor: number,
    id: string,
    sId: string,
    d: D.ApproveReviewDto,
  ) {
    return this.reviewService.approveReview(actor, id, sId, d);
  }
  async finalize(
    actor: number,
    id: string,
    d: D.FinalizationsDto,
    key?: string,
  ) {
    return this.finalizationService.finalize(actor, id, d, key);
  }
  async withdraw(
    actor: number,
    id: string,
    pubId: string,
    d: D.WithdrawDto,
    key?: string,
  ) {
    return this.finalizationService.withdraw(actor, id, pubId, d, key);
  }
  async retry(actor: number, id: string, jobId: string, key?: string) {
    return this.submissionService.retry(actor, id, jobId, key);
  }
  async export(actor: number, id: string, d: D.ExportDto, key?: string) {
    return this.finalizationService.export(actor, id, d, key);
  }
  async exportDetail(actor: number, id: string, expId: string) {
    return this.finalizationService.exportDetail(actor, id, expId);
  }
  async exportAccess(actor: number, id: string, expId: string) {
    return this.finalizationService.exportAccess(actor, id, expId);
  }
  async exportContent(actor: number, id: string, expId: string) {
    return this.finalizationService.exportContent(actor, id, expId);
  }
  async archive(actor: number, id: string) {
    return this.setupService.archive(actor, id);
  }
  async published(actor: number, pubId: string) {
    return this.finalizationService.published(actor, pubId);
  }
}
