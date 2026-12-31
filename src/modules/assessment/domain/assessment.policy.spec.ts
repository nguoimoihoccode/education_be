import templateFixture from '../../../../docs/assessment/contracts/technology-8-template.example.json';
import {
  normalizeScore,
  scoreObjective,
  assertExamDocument,
  assertReviewPublishable,
  assertRevision,
  CONFIRM_SCORE_FLAG_CODES,
  isConfirmScoreFlag,
  isEvidenceFreeFlag,
} from './assessment.policy';
describe('assessment invariants', () => {
  it('uses half-up integer scoring without per-criterion rounding', () => {
    expect(normalizeScore(7250, 10000)).toBe(73);
    expect(normalizeScore(250, 1000)).toBe(25);
    for (const [earned, max] of [
      [-1, 1],
      [2, 1],
      [0, 0],
      [1.5, 10],
      [1, 1000001],
    ])
      expect(() => normalizeScore(earned, max)).toThrow();
  });
  it('rejects stale revisions', () => {
    expect(() => assertRevision(3, 2)).toThrow();
    expect(() => assertRevision(3, 3)).not.toThrow();
  });
  it('requires unique question keys and exact max-unit sum', () => {
    const doc = {
      schemaVersion: 1,
      subject: 'Math',
      grade: 8,
      examCode: '101',
      declaredExamPageCount: 1,
      pointScale: 1000,
      maxScoreUnits: 1000,
      gradingDefaults: {
        blankScoreUnits: 0,
        carryForwardErrorPolicy: 'no_duplicate_penalty',
        rounding: { mode: 'half_up', normalizeTo: 10, targetDecimals: 1 },
      },
      questions: [
        {
          questionKey: 'I.1',
          kind: 'single_choice',
          text: 'Question',
          maxUnits: 1000,
          sourceRegionIds: [],
          options: [
            { id: 'a', text: 'A' },
            { id: 'b', text: 'B' },
          ],
          answerKey: 'a',
        },
      ],
    };
    expect(() => assertExamDocument(doc, 1000)).not.toThrow();
    expect(() =>
      assertExamDocument(
        { ...doc, questions: [...doc.questions, ...doc.questions] },
        1000,
      ),
    ).toThrow();
    expect(() => assertExamDocument(doc, 2000)).toThrow();
  });
  it('blocks partial, stale, and unresolved reviews', () => {
    const review = {
      earnedUnits: 500,
      ungradedMaxUnits: 0,
      inputManifest: { inputRevision: 3, examVersionId: 'v' },
      flags: [],
    };
    expect(() =>
      assertReviewPublishable(
        review,
        { inputRevision: 3, examVersionId: 'v' },
        1000,
      ),
    ).not.toThrow();
    expect(() =>
      assertReviewPublishable(
        { ...review, ungradedMaxUnits: 1 },
        { inputRevision: 3, examVersionId: 'v' },
        1000,
      ),
    ).toThrow();
    expect(() =>
      assertReviewPublishable(
        review,
        { inputRevision: 4, examVersionId: 'v' },
        1000,
      ),
    ).toThrow();
    expect(() =>
      assertReviewPublishable(
        {
          ...review,
          flags: [{ severity: 'blocking', resolutionState: 'open' }],
        },
        { inputRevision: 3, examVersionId: 'v' },
        1000,
      ),
    ).toThrow();
  });
  it('covers the full worker confirm-score flag catalogue in one list (BUG-QT-12)', () => {
    expect([...CONFIRM_SCORE_FLAG_CODES]).toEqual([
      'grading_disagreement',
      'insufficient_evidence',
      'low_confidence',
      'short_answer_unclear',
      'unreadable_evidence',
      'answer_not_found',
      'answer_unreadable',
      'choice_ambiguous',
    ]);
    for (const code of CONFIRM_SCORE_FLAG_CODES)
      expect(isConfirmScoreFlag(code)).toBe(true);
    // Exam-level and drawing flags keep their own workflows.
    expect(isConfirmScoreFlag('answer_key_unapproved')).toBe(false);
    expect(isConfirmScoreFlag('drawing_review_required')).toBe(false);
    expect(isConfirmScoreFlag(undefined)).toBe(false);
  });
  it('allows evidence-free score confirmation only for unread or missing answers (BUG-QT-09/12)', () => {
    expect(isEvidenceFreeFlag('answer_not_found')).toBe(true);
    expect(isEvidenceFreeFlag('answer_unreadable')).toBe(true);
    expect(isEvidenceFreeFlag('unreadable_evidence')).toBe(true);
    expect(isEvidenceFreeFlag('choice_ambiguous')).toBe(false);
    expect(isEvidenceFreeFlag('insufficient_evidence')).toBe(false);
    expect(isEvidenceFreeFlag('low_confidence')).toBe(false);
    expect(isEvidenceFreeFlag(undefined)).toBe(false);
  });
});

describe('canonical template and deterministic objective grading', () => {
  const fixture = templateFixture;
  it('accepts the canonical unknown-key draft but never approves it', () => {
    expect(() => assertExamDocument(fixture, 10000, false)).not.toThrow();
    expect(() => assertExamDocument(fixture, 10000, true)).toThrow();
  });
});

it('does not turn an unrecognized choice into a wrong answer worth zero', () => {
  expect(
    scoreObjective(
      {
        kind: 'single_choice',
        maxUnits: 250,
        options: [{ id: 'A' }, { id: 'B' }],
        answerKey: 'A',
      },
      { observationState: 'readable', content: { selectedOptionId: 'Z' } },
    ),
  ).toBeNull();
});

describe('true/false count_map scoring (BUG-QT-08 parity)', () => {
  const question = (statements: number) => ({
    kind: 'true_false_group',
    maxUnits: statements === 2 ? 1000 : 375,
    statements: ['a', 'b', 'c']
      .slice(0, statements)
      .map((id) => ({ id, text: id })),
    answerKey:
      statements === 2 ? { a: true, b: false } : { a: true, b: false, c: true },
    scoringPolicy: {
      kind: 'count_map',
      unitsByCorrectCount:
        statements === 2 ? [0, 250, 1000] : [0, 125, 250, 375],
    },
  });
  const answer = (statements: Record<string, boolean>) => ({
    observationState: 'readable',
    content: { statements },
  });
  it('indexes unitsByCorrectCount by the integer count (0/1/2/3 correct)', () => {
    expect(scoreObjective(question(2), answer({ a: false, b: true }))).toBe(0);
    expect(scoreObjective(question(2), answer({ a: true, b: true }))).toBe(250);
    expect(scoreObjective(question(2), answer({ a: true, b: false }))).toBe(
      1000,
    );
    expect(
      scoreObjective(question(3), answer({ a: false, b: true, c: false })),
    ).toBe(0);
    expect(
      scoreObjective(question(3), answer({ a: true, b: true, c: false })),
    ).toBe(125);
    expect(
      scoreObjective(question(3), answer({ a: true, b: false, c: false })),
    ).toBe(250);
    expect(
      scoreObjective(question(3), answer({ a: true, b: false, c: true })),
    ).toBe(375);
  });
});
describe('short answer questions', () => {
  const doc = (question: Record<string, unknown>) => ({
    schemaVersion: 1,
    subject: 'Toán',
    grade: 8,
    examCode: '101',
    declaredExamPageCount: 1,
    pointScale: 1000,
    maxScoreUnits: 1000,
    gradingDefaults: templateFixture.gradingDefaults,
    questions: [
      {
        questionKey: 'I.1',
        kind: 'short_answer',
        text: 'Điền số thích hợp',
        maxUnits: 1000,
        sourceRegionIds: [],
        ...question,
      },
    ],
  });
  const text = {
    acceptedAnswers: ['Hình chiếu đứng'],
    matching: { mode: 'text' },
  };
  const number = {
    acceptedAnswers: ['2,5'],
    matching: { mode: 'number', tolerance: 0.05 },
  };
  const read = (value: string) => ({
    observationState: 'readable',
    content: { text: value },
  });
  const q = (extra: Record<string, unknown>) => ({
    kind: 'short_answer',
    maxUnits: 1000,
    ...extra,
  });

  it('ignores case, spacing and a trailing full stop but not Vietnamese accents', () => {
    expect(scoreObjective(q(text), read('  hình CHIẾU   đứng. '))).toBe(1000);
    expect(scoreObjective(q(text), read('Hình chiếu bằng'))).toBe(0);
  });
  it('leaves a likely misread (accents or one character off) ungraded, not zero', () => {
    expect(scoreObjective(q(text), read('hinh chieu dung'))).toBeNull();
    expect(scoreObjective(q(text), read('Hình chiếu đúng'))).toBeNull();
    expect(scoreObjective(q(text), read('Hình chiêu đứng'))).toBeNull();
    expect(scoreObjective(q(text), read('Hình chiếu đứngg'))).toBeNull();
    const short = q({ acceptedAnswers: ['ab'], matching: { mode: 'text' } });
    expect(scoreObjective(short, read('ac'))).toBe(0);
  });
  it('accepts a number within the tolerance with either decimal mark', () => {
    expect(scoreObjective(q(number), read('x = 2,52 cm'))).toBe(1000);
    expect(scoreObjective(q(number), read('2.5'))).toBe(1000);
    expect(scoreObjective(q(number), read('2,6'))).toBe(0);
  });
  it('leaves blank, several-number and thousand-ambiguous answers ungraded', () => {
    expect(scoreObjective(q(number), read(''))).toBeNull();
    expect(scoreObjective(q(number), read('2,5 hoặc 3'))).toBeNull();
    expect(
      scoreObjective(
        q({
          acceptedAnswers: ['1000'],
          matching: { mode: 'number', tolerance: 0 },
        }),
        read('1.000'),
      ),
    ).toBeNull();
    expect(
      scoreObjective(q(number), {
        observationState: 'unreadable',
        content: {},
      }),
    ).toBeNull();
    expect(
      scoreObjective(q(number), {
        observationState: 'confirmed_blank',
        content: {},
      }),
    ).toBe(0);
  });
  it('validates the key: a number key must parse and the matching mode is required', () => {
    expect(() => assertExamDocument(doc(text), 1000)).not.toThrow();
    expect(() => assertExamDocument(doc(number), 1000)).not.toThrow();
    expect(() =>
      assertExamDocument(
        doc({ ...number, acceptedAnswers: ['khoảng hai'] }),
        1000,
      ),
    ).toThrow();
    expect(() =>
      assertExamDocument(doc({ acceptedAnswers: ['a'] }), 1000),
    ).toThrow();
  });
});
