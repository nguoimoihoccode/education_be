import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Consolidated assessment schema (v2).
 *
 * Replaces the four superseded migrations
 * (AddAssessmentFoundation/Processing/Publications/PilotScopes 1910000000000..1920000000000)
 * with one reset: the old assessment tables are dropped (they were empty on
 * production when this shipped) and the whole schema is recreated in one place.
 *
 * Table and column names are unchanged so the TypeScript services and the
 * Python worker keep working without edits; the reset adds the hot-query
 * indexes the old layout lacked and documents the JSONB payloads against the
 * contracts in docs/assessment/contracts.
 */
const TENANT = `school_id uuid NOT NULL REFERENCES schools(id) ON DELETE RESTRICT,
created_at timestamptz NOT NULL DEFAULT now(),
updated_at timestamptz NOT NULL DEFAULT now(),
revision integer NOT NULL DEFAULT 1 CHECK (revision > 0)`;

const TABLES = [
  `CREATE TABLE school_assessments (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  ${TENANT},
  class_id uuid NOT NULL,
  subject_id uuid NOT NULL,
  academic_year_id uuid NOT NULL,
  owner_id integer NOT NULL,
  title text NOT NULL,
  exam_date date NOT NULL,
  term integer NOT NULL,
  test_type text NOT NULL,
  coefficient integer NOT NULL,
  max_score_units integer NOT NULL,
  context_revision integer NOT NULL DEFAULT 1,
  archived_at timestamptz,
  UNIQUE(school_id,id),
  CHECK(term IN (1,2)),
  CHECK(coefficient IN (1,2)),
  CHECK(max_score_units BETWEEN 1 AND 1000000),
  CHECK(test_type IN ('oral','15min','45min','final'))
)`,
  `CREATE TABLE school_assessment_roster (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  ${TENANT},
  assessment_id uuid NOT NULL,
  student_id integer NOT NULL,
  display_name_snapshot text NOT NULL,
  student_code_snapshot text,
  membership_id uuid NOT NULL,
  added_by integer NOT NULL,
  added_at timestamptz NOT NULL,
  UNIQUE(school_id,id),
  UNIQUE(school_id,assessment_id,id),
  UNIQUE(assessment_id,student_id)
)`,
  `CREATE TABLE school_assessment_exam_versions (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  ${TENANT},
  assessment_id uuid NOT NULL,
  exam_code text NOT NULL,
  version_number integer NOT NULL,
  state text NOT NULL DEFAULT 'draft',
  document jsonb NOT NULL DEFAULT '{}'::jsonb,
  question_content_hash text NOT NULL,
  grading_spec_hash text NOT NULL,
  source_region_ids jsonb NOT NULL DEFAULT '{}'::jsonb,
  draft_source text NOT NULL DEFAULT 'teacher',
  approved_by integer,
  approved_at timestamptz,
  UNIQUE(school_id,id),
  UNIQUE(school_id,assessment_id,id),
  UNIQUE(assessment_id,exam_code,version_number),
  CHECK(state IN ('draft','approved','superseded'))
)`,
  `CREATE TABLE school_assessment_submissions (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  ${TENANT},
  assessment_id uuid NOT NULL,
  client_group_id text NOT NULL,
  student_id integer,
  identity_state text NOT NULL DEFAULT 'unresolved',
  identity_revision integer NOT NULL DEFAULT 1,
  exam_version_id uuid,
  input_revision integer NOT NULL DEFAULT 1,
  processing_state text NOT NULL DEFAULT 'idle',
  current_page_ids jsonb NOT NULL DEFAULT '{}'::jsonb,
  current_answer_revision_ids jsonb NOT NULL DEFAULT '{}'::jsonb,
  current_review_revision_id uuid,
  deleted_at timestamptz,
  artifacts_purged_at timestamptz,
  UNIQUE(school_id,id),
  UNIQUE(school_id,assessment_id,id),
  UNIQUE(assessment_id,client_group_id),
  CHECK(input_revision>0 AND identity_revision>0),
  CHECK(identity_state IN ('unresolved','proposed','confirmed','conflict'))
)`,
  `CREATE TABLE school_assessment_assets (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  ${TENANT},
  assessment_id uuid NOT NULL,
  submission_id uuid,
  purpose text NOT NULL,
  original_name text NOT NULL,
  declared_mime text NOT NULL,
  verified_mime text,
  byte_size bigint NOT NULL,
  sha256 text,
  staging_key text,
  sealed_key text,
  storage_version_id text,
  state text NOT NULL DEFAULT 'uploading',
  upload_expires_at timestamptz NOT NULL,
  sealed_at timestamptz,
  UNIQUE(school_id,id),
  UNIQUE(school_id,assessment_id,id),
  CHECK(byte_size BETWEEN 1 AND 52428800),
  CHECK(purpose IN ('student_work','marking_guide')),
  CHECK(purpose <> 'student_work' OR submission_id IS NOT NULL)
)`,
  `CREATE TABLE school_assessment_pages (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  ${TENANT},
  assessment_id uuid NOT NULL,
  submission_id uuid,
  asset_id uuid NOT NULL,
  source_page_number integer NOT NULL,
  analysis_revision integer NOT NULL,
  width_px integer NOT NULL,
  height_px integer NOT NULL,
  analysis_object_key text NOT NULL,
  page_role text NOT NULL,
  primary_polygon jsonb NOT NULL DEFAULT '{}'::jsonb,
  transform_to_original jsonb NOT NULL DEFAULT '{}'::jsonb,
  quality jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE(school_id,id),
  UNIQUE(school_id,assessment_id,id),
  UNIQUE(asset_id,source_page_number,analysis_revision)
)`,
  `CREATE TABLE school_assessment_regions (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  ${TENANT},
  assessment_id uuid NOT NULL,
  page_id uuid NOT NULL,
  region_key text NOT NULL,
  role text NOT NULL,
  polygon jsonb NOT NULL DEFAULT '{}'::jsonb,
  text text,
  structured_content jsonb NOT NULL DEFAULT '{}'::jsonb,
  source_token_refs jsonb NOT NULL DEFAULT '{}'::jsonb,
  parent_region_id uuid,
  reader_profile_hash text NOT NULL,
  UNIQUE(school_id,id),
  UNIQUE(school_id,assessment_id,id),
  UNIQUE(page_id,region_key)
)`,
  `CREATE TABLE school_assessment_answer_revisions (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  ${TENANT},
  assessment_id uuid NOT NULL,
  submission_id uuid NOT NULL,
  exam_version_id uuid NOT NULL,
  question_key text NOT NULL,
  revision_number integer NOT NULL,
  observation_state text NOT NULL,
  content jsonb NOT NULL DEFAULT '{}'::jsonb,
  source_region_ids jsonb NOT NULL DEFAULT '{}'::jsonb,
  origin text NOT NULL,
  supersedes_id uuid,
  reason text,
  content_hash text NOT NULL,
  UNIQUE(school_id,id),
  UNIQUE(school_id,assessment_id,id),
  UNIQUE(submission_id,question_key,revision_number)
)`,
  `CREATE TABLE school_assessment_grading_runs (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  ${TENANT},
  assessment_id uuid NOT NULL,
  submission_id uuid NOT NULL,
  exam_version_id uuid NOT NULL,
  input_revision integer NOT NULL,
  scope_question_keys jsonb NOT NULL DEFAULT '{}'::jsonb,
  answer_revision_manifest jsonb NOT NULL DEFAULT '{}'::jsonb,
  question_fingerprints jsonb NOT NULL DEFAULT '{}'::jsonb,
  profile_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  prompt_snapshot_key text NOT NULL,
  code_revision text NOT NULL,
  status text NOT NULL,
  output jsonb NOT NULL DEFAULT '{}'::jsonb,
  reused_from_run_ids jsonb NOT NULL DEFAULT '{}'::jsonb,
  usage_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_at timestamptz,
  finished_at timestamptz,
  UNIQUE(school_id,id),
  UNIQUE(school_id,assessment_id,id)
)`,
  `CREATE TABLE school_assessment_review_revisions (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  ${TENANT},
  assessment_id uuid NOT NULL,
  submission_id uuid NOT NULL,
  revision_number integer NOT NULL,
  exam_version_id uuid NOT NULL,
  input_manifest jsonb NOT NULL DEFAULT '{}'::jsonb,
  effective_results jsonb NOT NULL DEFAULT '{}'::jsonb,
  flags jsonb NOT NULL DEFAULT '{}'::jsonb,
  earned_units integer,
  ungraded_max_units integer NOT NULL,
  content_hash text NOT NULL,
  created_by integer,
  UNIQUE(school_id,id),
  UNIQUE(school_id,assessment_id,id),
  UNIQUE(submission_id,revision_number),
  CHECK(earned_units IS NULL OR earned_units>=0),
  CHECK(ungraded_max_units>=0)
)`,
  `CREATE TABLE school_assessment_review_events (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  ${TENANT},
  assessment_id uuid NOT NULL,
  submission_id uuid,
  actor_id integer,
  event_type text NOT NULL,
  before_ref jsonb NOT NULL DEFAULT '{}'::jsonb,
  after_ref jsonb NOT NULL DEFAULT '{}'::jsonb,
  reason text,
  request_id text NOT NULL,
  event_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE(school_id,id),
  UNIQUE(school_id,assessment_id,id)
)`,
  `CREATE TABLE school_assessment_jobs (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  ${TENANT},
  assessment_id uuid NOT NULL,
  submission_id uuid,
  stage text NOT NULL,
  scope_key text NOT NULL,
  input_hash text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  state text NOT NULL DEFAULT 'pending',
  dispatch_generation integer NOT NULL DEFAULT 0,
  lease_token uuid,
  lease_until timestamptz,
  lease_owner text,
  fencing_token integer NOT NULL DEFAULT 0,
  attempt_count integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL,
  last_error_code text,
  result_ref jsonb NOT NULL DEFAULT '{}'::jsonb,
  execution_target text NOT NULL DEFAULT 'vps_colocated',
  routing_version text NOT NULL DEFAULT '1',
  routing_policy_hash text NOT NULL,
  producer_agent text NOT NULL,
  UNIQUE(school_id,id),
  UNIQUE(school_id,assessment_id,id),
  UNIQUE(school_id,stage,scope_key,input_hash),
  CHECK(stage IN ('seal','prepare','template','extract','grade','aggregate','export','purge')),
  CHECK(state IN ('pending','dispatched','running','retry_wait','paused','succeeded','failed','cancelled','superseded')),
  CHECK(attempt_count>=0 AND fencing_token>=0)
)`,
  `CREATE TABLE school_assessment_provider_calls (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  ${TENANT},
  job_id uuid NOT NULL,
  attempt_number integer NOT NULL,
  profile_hash text NOT NULL,
  provider text NOT NULL,
  model_requested text NOT NULL,
  model_reported text,
  purpose text NOT NULL,
  request_hash text NOT NULL,
  response_object_key text,
  provider_request_id text,
  state text NOT NULL,
  input_usage jsonb NOT NULL DEFAULT '{}'::jsonb,
  output_usage jsonb NOT NULL DEFAULT '{}'::jsonb,
  reserved_cost_micros bigint NOT NULL,
  actual_cost_micros bigint,
  latency_ms integer,
  error_code text,
  UNIQUE(school_id,id),
  UNIQUE(job_id,attempt_number,request_hash)
)`,
  `CREATE TABLE school_assessment_exports (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  ${TENANT},
  assessment_id uuid NOT NULL,
  format text NOT NULL,
  snapshot_manifest jsonb NOT NULL DEFAULT '{}'::jsonb,
  state text NOT NULL DEFAULT 'queued',
  output_object_key text,
  created_by integer NOT NULL,
  expires_at timestamptz NOT NULL,
  error_code text,
  UNIQUE(school_id,id),
  UNIQUE(school_id,assessment_id,id)
)`,
  `CREATE TABLE school_assessment_idempotency (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  ${TENANT},
  actor_id integer NOT NULL,
  route_scope text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  state text NOT NULL DEFAULT 'running',
  response_status integer,
  response_body jsonb NOT NULL DEFAULT '{}'::jsonb,
  lease_until timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  UNIQUE(school_id,id),
  UNIQUE(school_id,actor_id,route_scope,idempotency_key)
)`,
  `CREATE TABLE school_assessment_publications (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  ${TENANT},
  assessment_id uuid NOT NULL,
  submission_id uuid NOT NULL,
  student_id integer NOT NULL,
  review_revision_id uuid NOT NULL,
  context_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  normalized_score_tenths integer NOT NULL,
  state text NOT NULL DEFAULT 'active',
  finalized_by integer NOT NULL,
  finalized_at timestamptz NOT NULL,
  withdrawn_by integer,
  withdrawn_at timestamptz,
  withdrawal_reason text,
  UNIQUE(school_id,id),
  UNIQUE(school_id,assessment_id,id),
  UNIQUE(submission_id),
  UNIQUE(assessment_id,student_id),
  CHECK(normalized_score_tenths BETWEEN 0 AND 100),
  CHECK(state IN ('active','withdrawn'))
)`,
  `CREATE TABLE school_assessment_pilot_scopes (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  ${TENANT},
  class_id uuid NOT NULL REFERENCES school_classes(id) ON DELETE RESTRICT,
  subject_id uuid NOT NULL REFERENCES school_subjects(id) ON DELETE RESTRICT,
  state text NOT NULL DEFAULT 'closed',
  reason text NOT NULL,
  updated_by integer NOT NULL,
  UNIQUE(school_id,id),
  UNIQUE(school_id,class_id,subject_id),
  CHECK(state IN ('closed','active','paused')),
  CHECK(length(btrim(reason)) BETWEEN 3 AND 500)
)`,
  `CREATE TABLE school_assessment_pilot_scope_events (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  ${TENANT},
  scope_id uuid NOT NULL,
  from_state text NULL,
  to_state text NOT NULL,
  scope_revision integer NOT NULL,
  actor_id integer NOT NULL,
  reason text NOT NULL,
  FOREIGN KEY(school_id,scope_id) REFERENCES school_assessment_pilot_scopes(school_id,id) ON DELETE RESTRICT
)`,
];

const TENANT_INDEXES: [string, string][] = [
  ['school_assessments_tenant', 'school_assessments(school_id,created_at)'],
  [
    'school_assessment_roster_tenant',
    'school_assessment_roster(school_id,created_at)',
  ],
  [
    'school_assessment_exam_versions_tenant',
    'school_assessment_exam_versions(school_id,created_at)',
  ],
  [
    'school_assessment_submissions_tenant',
    'school_assessment_submissions(school_id,created_at)',
  ],
  [
    'school_assessment_assets_tenant',
    'school_assessment_assets(school_id,created_at)',
  ],
  [
    'school_assessment_pages_tenant',
    'school_assessment_pages(school_id,created_at)',
  ],
  [
    'school_assessment_regions_tenant',
    'school_assessment_regions(school_id,created_at)',
  ],
  [
    'school_assessment_answer_revisions_tenant',
    'school_assessment_answer_revisions(school_id,created_at)',
  ],
  [
    'school_assessment_grading_runs_tenant',
    'school_assessment_grading_runs(school_id,created_at)',
  ],
  [
    'school_assessment_review_revisions_tenant',
    'school_assessment_review_revisions(school_id,created_at)',
  ],
  [
    'school_assessment_review_events_tenant',
    'school_assessment_review_events(school_id,created_at)',
  ],
  [
    'school_assessment_jobs_tenant',
    'school_assessment_jobs(school_id,created_at)',
  ],
  [
    'school_assessment_provider_calls_tenant',
    'school_assessment_provider_calls(school_id,created_at)',
  ],
  [
    'school_assessment_exports_tenant',
    'school_assessment_exports(school_id,created_at)',
  ],
  [
    'school_assessment_idempotency_tenant',
    'school_assessment_idempotency(school_id,created_at)',
  ],
  [
    'school_assessment_publications_tenant',
    'school_assessment_publications(school_id,created_at)',
  ],
  [
    'school_assessment_pilot_scope_events_scope',
    'school_assessment_pilot_scope_events(scope_id,created_at)',
  ],
  [
    'assessment_submission_student_unique',
    'school_assessment_submissions(assessment_id,student_id) WHERE student_id IS NOT NULL AND deleted_at IS NULL',
  ],
  [
    'assessment_job_claim',
    'school_assessment_jobs(state,next_attempt_at,lease_until)',
  ],
  // Hot-path indexes added with the reset (previously only tenant/unique keys).
  [
    'assessment_assets_submission_idx',
    'school_assessment_assets(submission_id) WHERE submission_id IS NOT NULL',
  ],
  [
    'assessment_pages_submission_idx',
    'school_assessment_pages(submission_id,analysis_revision)',
  ],
  [
    'assessment_jobs_assessment_state_idx',
    'school_assessment_jobs(school_id,assessment_id,state)',
  ],
  [
    'assessment_provider_calls_lookup_idx',
    'school_assessment_provider_calls(job_id,request_hash,state)',
  ],
  [
    'assessment_publications_assessment_state_idx',
    'school_assessment_publications(assessment_id,state)',
  ],
  [
    'assessment_review_events_submission_idx',
    'school_assessment_review_events(submission_id,created_at)',
  ],
];

const UNIQUE_INDEXES = ['assessment_submission_student_unique'];

const FOREIGN_KEYS = [
  'ALTER TABLE school_assessment_roster ADD FOREIGN KEY(school_id,assessment_id) REFERENCES school_assessments(school_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_exam_versions ADD FOREIGN KEY(school_id,assessment_id) REFERENCES school_assessments(school_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_submissions ADD FOREIGN KEY(school_id,assessment_id) REFERENCES school_assessments(school_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_submissions ADD FOREIGN KEY(school_id,assessment_id,exam_version_id) REFERENCES school_assessment_exam_versions(school_id,assessment_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_assets ADD FOREIGN KEY(school_id,assessment_id) REFERENCES school_assessments(school_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_assets ADD FOREIGN KEY(school_id,assessment_id,submission_id) REFERENCES school_assessment_submissions(school_id,assessment_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_pages ADD FOREIGN KEY(school_id,assessment_id) REFERENCES school_assessments(school_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_pages ADD FOREIGN KEY(school_id,assessment_id,submission_id) REFERENCES school_assessment_submissions(school_id,assessment_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_pages ADD FOREIGN KEY(school_id,assessment_id,asset_id) REFERENCES school_assessment_assets(school_id,assessment_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_regions ADD FOREIGN KEY(school_id,assessment_id) REFERENCES school_assessments(school_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_regions ADD FOREIGN KEY(school_id,assessment_id,page_id) REFERENCES school_assessment_pages(school_id,assessment_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_answer_revisions ADD FOREIGN KEY(school_id,assessment_id) REFERENCES school_assessments(school_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_answer_revisions ADD FOREIGN KEY(school_id,assessment_id,submission_id) REFERENCES school_assessment_submissions(school_id,assessment_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_answer_revisions ADD FOREIGN KEY(school_id,assessment_id,exam_version_id) REFERENCES school_assessment_exam_versions(school_id,assessment_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessments ADD FOREIGN KEY(school_id,class_id) REFERENCES school_classes(school_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessments ADD FOREIGN KEY(school_id,subject_id) REFERENCES school_subjects(school_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessments ADD FOREIGN KEY(school_id,academic_year_id) REFERENCES school_academic_years(school_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_roster ADD FOREIGN KEY(student_id) REFERENCES users(id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_submissions ADD FOREIGN KEY(assessment_id,student_id) REFERENCES school_assessment_roster(assessment_id,student_id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_grading_runs ADD FOREIGN KEY(school_id,assessment_id) REFERENCES school_assessments(school_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_grading_runs ADD FOREIGN KEY(school_id,assessment_id,submission_id) REFERENCES school_assessment_submissions(school_id,assessment_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_grading_runs ADD FOREIGN KEY(school_id,assessment_id,exam_version_id) REFERENCES school_assessment_exam_versions(school_id,assessment_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_review_revisions ADD FOREIGN KEY(school_id,assessment_id) REFERENCES school_assessments(school_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_review_revisions ADD FOREIGN KEY(school_id,assessment_id,submission_id) REFERENCES school_assessment_submissions(school_id,assessment_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_review_revisions ADD FOREIGN KEY(school_id,assessment_id,exam_version_id) REFERENCES school_assessment_exam_versions(school_id,assessment_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_review_events ADD FOREIGN KEY(school_id,assessment_id) REFERENCES school_assessments(school_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_review_events ADD FOREIGN KEY(school_id,assessment_id,submission_id) REFERENCES school_assessment_submissions(school_id,assessment_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_jobs ADD FOREIGN KEY(school_id,assessment_id) REFERENCES school_assessments(school_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_jobs ADD FOREIGN KEY(school_id,assessment_id,submission_id) REFERENCES school_assessment_submissions(school_id,assessment_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_provider_calls ADD FOREIGN KEY(school_id,job_id) REFERENCES school_assessment_jobs(school_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_exports ADD FOREIGN KEY(school_id,assessment_id) REFERENCES school_assessments(school_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_submissions ADD CONSTRAINT assessment_current_review_fk FOREIGN KEY(school_id,assessment_id,current_review_revision_id) REFERENCES school_assessment_review_revisions(school_id,assessment_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_publications ADD FOREIGN KEY(school_id,assessment_id) REFERENCES school_assessments(school_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_publications ADD FOREIGN KEY(school_id,assessment_id,submission_id) REFERENCES school_assessment_submissions(school_id,assessment_id,id) ON DELETE RESTRICT',
  'ALTER TABLE school_assessment_publications ADD FOREIGN KEY(school_id,assessment_id,review_revision_id) REFERENCES school_assessment_review_revisions(school_id,assessment_id,id) ON DELETE RESTRICT',
];

const COLUMN_COMMENTS: [string, string, string][] = [
  [
    'school_assessment_exam_versions',
    'document',
    'Exam document (exam-template.schema.json); immutable once stored — edit creates a new version',
  ],
  [
    'school_assessment_exam_versions',
    'source_region_ids',
    'Source region ids that produced the exam document',
  ],
  [
    'school_assessment_submissions',
    'current_page_ids',
    'Selected page ids for this submission input revision',
  ],
  [
    'school_assessment_submissions',
    'current_answer_revision_ids',
    'Map of questionKey -> current answer revision id',
  ],
  [
    'school_assessment_pages',
    'primary_polygon',
    'Normalized main-sheet polygon',
  ],
  [
    'school_assessment_pages',
    'transform_to_original',
    'Coordinate transform back to the original image',
  ],
  [
    'school_assessment_pages',
    'quality',
    'Verbatim page-reader output (hash-exact; see docs/assessment/data-and-api-contract.md)',
  ],
  ['school_assessment_regions', 'polygon', 'Normalized region polygon'],
  [
    'school_assessment_regions',
    'structured_content',
    'Structured reader output for the region',
  ],
  [
    'school_assessment_regions',
    'source_token_refs',
    'Reader token references backing the region',
  ],
  [
    'school_assessment_answer_revisions',
    'content',
    'Answer content; content_hash covers {content, sourceRegionIds, observationState}',
  ],
  [
    'school_assessment_answer_revisions',
    'source_region_ids',
    'Region ids the answer was read from',
  ],
  [
    'school_assessment_grading_runs',
    'scope_question_keys',
    'Question keys covered by this grading run',
  ],
  [
    'school_assessment_grading_runs',
    'answer_revision_manifest',
    'Answer revision ids and hashes used as grading input',
  ],
  [
    'school_assessment_grading_runs',
    'question_fingerprints',
    'Per-question input fingerprints for cache reuse',
  ],
  [
    'school_assessment_grading_runs',
    'profile_snapshot',
    'Routing profile snapshot used for this run',
  ],
  [
    'school_assessment_grading_runs',
    'output',
    'Grading output (grading-output.schema.json)',
  ],
  [
    'school_assessment_grading_runs',
    'reused_from_run_ids',
    'Prior runs whose cached results were reused',
  ],
  [
    'school_assessment_grading_runs',
    'usage_summary',
    'Token usage summary for the run',
  ],
  [
    'school_assessment_review_revisions',
    'input_manifest',
    'Input manifest for this review revision',
  ],
  [
    'school_assessment_review_revisions',
    'effective_results',
    'Effective grading results per question (grading-output.schema.json)',
  ],
  [
    'school_assessment_review_revisions',
    'flags',
    'Review flags array (data-and-api-contract.md)',
  ],
  [
    'school_assessment_review_events',
    'before_ref',
    'Reference to the state before the event',
  ],
  [
    'school_assessment_review_events',
    'after_ref',
    'Reference to the state after the event',
  ],
  ['school_assessment_review_events', 'event_payload', 'Audit event payload'],
  [
    'school_assessment_jobs',
    'data',
    'Job payload (pipeline-and-operations.md)',
  ],
  [
    'school_assessment_jobs',
    'result_ref',
    'Reference to the job result object',
  ],
  [
    'school_assessment_provider_calls',
    'input_usage',
    'Input token usage recorded from the provider response',
  ],
  [
    'school_assessment_provider_calls',
    'output_usage',
    'Output token usage recorded from the provider response',
  ],
  [
    'school_assessment_exports',
    'snapshot_manifest',
    'Frozen export snapshot manifest',
  ],
  [
    'school_assessment_idempotency',
    'response_body',
    'Stored response body for idempotent replay',
  ],
  [
    'school_assessment_publications',
    'context_snapshot',
    'Frozen assessment context at publication time',
  ],
  [
    'school_assessment_pilot_scope_events',
    'from_state',
    'Previous pilot scope state (null on creation)',
  ],
];

const DROPPED_TABLES = [
  'school_assessment_pilot_scope_events',
  'school_assessment_pilot_scopes',
  'school_assessment_publications',
  'school_assessment_idempotency',
  'school_assessment_exports',
  'school_assessment_provider_calls',
  'school_assessment_jobs',
  'school_assessment_review_events',
  'school_assessment_review_revisions',
  'school_assessment_grading_runs',
  'school_assessment_answer_revisions',
  'school_assessment_regions',
  'school_assessment_pages',
  'school_assessment_assets',
  'school_assessment_submissions',
  'school_assessment_exam_versions',
  'school_assessment_roster',
  'school_assessments',
];

const HOT_INDEXES = [
  'assessment_assets_submission_idx',
  'assessment_pages_submission_idx',
  'assessment_jobs_assessment_state_idx',
  'assessment_provider_calls_lookup_idx',
  'assessment_publications_assessment_state_idx',
  'assessment_review_events_submission_idx',
];

export class ResetAssessmentSchema1940000000000 implements MigrationInterface {
  name = 'ResetAssessmentSchema1940000000000';

  private async dropAll(q: QueryRunner): Promise<void> {
    for (const table of DROPPED_TABLES) {
      await q.query(`DROP TABLE IF EXISTS ${table} CASCADE`);
    }
    await q.query(
      'DROP FUNCTION IF EXISTS assessment_reject_snapshot_mutation() CASCADE',
    );
    await q.query(
      'DROP FUNCTION IF EXISTS assessment_protect_exam_document() CASCADE',
    );
    await q.query(
      'ALTER TABLE IF EXISTS school_grades DROP CONSTRAINT IF EXISTS assessment_grade_source_exclusive',
    );
    await q.query(
      'ALTER TABLE IF EXISTS school_grades DROP CONSTRAINT IF EXISTS assessment_grade_source_fk',
    );
    await q.query('DROP INDEX IF EXISTS assessment_grade_source_unique');
    await q.query(
      'ALTER TABLE IF EXISTS school_grades DROP COLUMN IF EXISTS assessment_publication_id',
    );
  }

  async up(queryRunner: QueryRunner): Promise<void> {
    // Reset: the assessment tables are empty on production at this point and
    // the old four-migration layout is replaced by this single source of truth.
    await this.dropAll(queryRunner);

    for (const ddl of TABLES) {
      await queryRunner.query(ddl);
    }
    for (const [name, target] of TENANT_INDEXES) {
      if (UNIQUE_INDEXES.includes(name)) {
        await queryRunner.query(`CREATE UNIQUE INDEX ${name} ON ${target}`);
      } else {
        await queryRunner.query(`CREATE INDEX ${name} ON ${target}`);
      }
    }
    // Tenant-qualified unique keys on the school tables that the composite
    // assessment FKs point at.
    await queryRunner.query(
      'CREATE UNIQUE INDEX IF NOT EXISTS assessment_class_tenant_id ON school_classes(school_id,id)',
    );
    await queryRunner.query(
      'CREATE UNIQUE INDEX IF NOT EXISTS assessment_subject_tenant_id ON school_subjects(school_id,id)',
    );
    await queryRunner.query(
      'CREATE UNIQUE INDEX IF NOT EXISTS assessment_year_tenant_id ON school_academic_years(school_id,id)',
    );
    for (const fk of FOREIGN_KEYS) {
      await queryRunner.query(fk);
    }

    // Publication → GradeEntry link (school_grades.assessment_publication_id).
    await queryRunner.query(
      'ALTER TABLE school_grades ADD COLUMN assessment_publication_id uuid NULL',
    );
    await queryRunner.query(
      'CREATE UNIQUE INDEX assessment_grade_source_unique ON school_grades(assessment_publication_id) WHERE assessment_publication_id IS NOT NULL',
    );
    await queryRunner.query(
      'ALTER TABLE school_grades ADD CONSTRAINT assessment_grade_source_fk FOREIGN KEY(school_id,assessment_publication_id) REFERENCES school_assessment_publications(school_id,id) ON DELETE RESTRICT',
    );
    await queryRunner.query(
      'ALTER TABLE school_grades ADD CONSTRAINT assessment_grade_source_exclusive CHECK(assessment_publication_id IS NULL OR (quiz_session_id IS NULL AND homework_id IS NULL))',
    );

    // Immutability guards.
    await queryRunner.query(
      `CREATE FUNCTION assessment_reject_snapshot_mutation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'assessment snapshots are immutable' USING ERRCODE = '23514'; END $$`,
    );
    for (const table of [
      'school_assessment_pages',
      'school_assessment_regions',
      'school_assessment_answer_revisions',
      'school_assessment_review_revisions',
      'school_assessment_review_events',
    ]) {
      await queryRunner.query(
        `CREATE TRIGGER assessment_immutable BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION assessment_reject_snapshot_mutation()`,
      );
    }
    await queryRunner.query(
      `CREATE FUNCTION assessment_protect_exam_document() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.document IS DISTINCT FROM OLD.document OR NEW.question_content_hash IS DISTINCT FROM OLD.question_content_hash OR NEW.grading_spec_hash IS DISTINCT FROM OLD.grading_spec_hash OR NEW.exam_code IS DISTINCT FROM OLD.exam_code OR NEW.source_region_ids IS DISTINCT FROM OLD.source_region_ids THEN RAISE EXCEPTION 'create a new exam version to edit content' USING ERRCODE = '23514'; END IF; RETURN NEW; END $$`,
    );
    await queryRunner.query(
      'CREATE TRIGGER assessment_exam_content_immutable BEFORE UPDATE ON school_assessment_exam_versions FOR EACH ROW EXECUTE FUNCTION assessment_protect_exam_document()',
    );

    // Document the JSONB payloads against the contracts in docs/assessment.
    for (const [table, column, comment] of COLUMN_COMMENTS) {
      await queryRunner.query(
        `COMMENT ON COLUMN ${table}.${column} IS '${comment.replace(/'/g, "''")}'`,
      );
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // The reset replaces four earlier migrations; reverting removes the
    // assessment schema (the superseded migrations are no longer in the tree).
    for (const name of HOT_INDEXES) {
      await queryRunner.query(`DROP INDEX IF EXISTS ${name}`);
    }
    await this.dropAll(queryRunner);
    await queryRunner.query('DROP INDEX IF EXISTS assessment_class_tenant_id');
    await queryRunner.query(
      'DROP INDEX IF EXISTS assessment_subject_tenant_id',
    );
    await queryRunner.query('DROP INDEX IF EXISTS assessment_year_tenant_id');
  }
}
