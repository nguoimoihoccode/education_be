import type { DataSource } from 'typeorm';
import type { SchoolClassSubjectAccessService } from '../../school/school-class-subject-access.service';
import type { SchoolService } from '../../school/school.service';
import type { AssessmentStoragePort } from '../assessment.ports';
import type { AssessmentCore } from './assessment-core';

/**
 * Shared wiring for the assessment use-case services. All state lives in the
 * `AssessmentCore` instance; the getters keep the method bodies identical to the
 * original single-class service.
 */
export abstract class AssessmentUseCase {
  constructor(protected readonly core: AssessmentCore) {}

  protected get db(): DataSource {
    return this.core.db;
  }

  protected get access(): SchoolClassSubjectAccessService {
    return this.core.access;
  }

  protected get schools(): SchoolService {
    return this.core.schools;
  }

  protected get storage(): AssessmentStoragePort | undefined {
    return this.core.storage;
  }
}
