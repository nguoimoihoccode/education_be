import { HttpException } from '@nestjs/common';
import * as E from '../entities/assessment.entities';
import type { AssessmentCore } from './assessment-core';
import {
  AI_CHAT_ANSWER_LIMIT,
  AI_CHAT_CONTEXT_LIMIT,
  AI_CHAT_INSTRUCTION,
  AI_CHAT_MAX_OUTPUT_TOKENS,
  AI_CHAT_QUESTION_LIMIT,
  AssessmentAiChatService,
  aiChatInferenceConfig,
  boundAiChatContext,
} from './assessment-ai-chat.service';

const TOKEN = 't'.repeat(40);
const ENV = {
  ASSESSMENT_INFERENCE_URL: 'http://assessment-inference:8000',
  ASSESSMENT_INFERENCE_TOKEN: TOKEN,
} as NodeJS.ProcessEnv;

const assessment = {
  id: 'a1',
  schoolId: 's1',
  classId: 'c1',
  subjectId: 'sub1',
  title: 'Kiểm tra Công nghệ 8',
  maxScoreUnits: 2250,
  contextRevision: 1,
  archivedAt: null,
};
const submission = {
  id: 'sub1',
  schoolId: 's1',
  assessmentId: 'a1',
  examVersionId: 'v1',
  inputRevision: 1,
  identityRevision: 1,
  processingState: 'ready',
  currentReviewRevisionId: 'r1',
  currentAnswerRevisionIds: { 'I.1': 'ans1', 'II.1': 'ans2' },
};
const review = {
  id: 'r1',
  effectiveResults: [
    {
      questionKey: 'I.1',
      kind: 'single_choice',
      earnedUnits: 250,
      maxUnits: 250,
    },
    {
      questionKey: 'II.1',
      kind: 'rubric_text',
      earnedUnits: 500,
      maxUnits: 1750,
      feedback: 'Thiếu bước kiểm tra an toàn.',
    },
  ],
  flags: [
    {
      code: 'low_confidence',
      severity: 'advisory',
      questionKey: 'II.1',
      message: 'Độ tin cậy thấp',
    },
  ],
  earnedUnits: 750,
  ungradedMaxUnits: 0,
};
const version = {
  id: 'v1',
  examCode: '102',
  document: {
    questions: [
      {
        questionKey: 'I.1',
        kind: 'single_choice',
        prompt: 'Tỉ số truyền',
        maxUnits: 250,
      },
      {
        questionKey: 'II.1',
        kind: 'rubric_text',
        prompt: 'Nêu công dụng',
        maxUnits: 1750,
        criteria: [{ description: 'Nêu công dụng', pointsUnits: 1750 }],
      },
    ],
  },
};
const answers = [
  {
    questionKey: 'I.1',
    observationState: 'clear',
    content: { selectedOptionId: 'A' },
  },
  {
    questionKey: 'II.1',
    observationState: 'clear',
    content: { text: 'Bộ truyền động đai…' },
  },
];

interface FakeCore {
  db: { manager: { findOne: jest.Mock; find: jest.Mock } };
  getAssessment: jest.Mock;
  pilotState: jest.Mock;
  pilotCapabilities: jest.Mock;
  submission: jest.Mock;
  hasReviewApproval: jest.Mock;
}

function makeCore(
  overrides: Partial<FakeCore> = {},
  reviewRow: unknown = review,
): FakeCore {
  const findOne = jest.fn(async (entity: unknown) => {
    if (entity === E.AssessmentReviewRevision) return reviewRow;
    if (entity === E.AssessmentExamVersion) return version;
    return null;
  });
  const find = jest.fn(async () => answers);
  return {
    db: { manager: { findOne, find } },
    getAssessment: jest.fn(async () => assessment),
    pilotState: jest.fn(async () => 'active'),
    pilotCapabilities: jest.fn((state: string, archived = false) => ({
      canCreate: state === 'active' && !archived,
      canProcess: state === 'active' && !archived,
      canReview: state !== 'closed' && !archived,
      canFinalize: state === 'active' && !archived,
    })),
    submission: jest.fn(async () => submission),
    hasReviewApproval: jest.fn(async () => false),
    ...overrides,
  };
}

function serviceFor(
  core: FakeCore,
  fetchImpl: unknown = okFetch(),
  env: NodeJS.ProcessEnv = ENV,
) {
  return new AssessmentAiChatService(core as unknown as AssessmentCore, {
    fetchImpl: fetchImpl as typeof fetch,
    env,
  });
}

function okFetch(answer = 'Câu I.1 đúng vì học sinh chọn A.') {
  return jest.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ answer }),
  }));
}

async function errorOf(promise: Promise<unknown>): Promise<{
  status: number;
  error: string;
  message: string;
}> {
  try {
    await promise;
    throw new Error('expected rejection');
  } catch (error) {
    if (!(error instanceof HttpException)) throw error;
    return {
      status: error.getStatus(),
      ...(error.getResponse() as object),
    } as { status: number; error: string; message: string };
  }
}

describe('aiChatInferenceConfig', () => {
  it('accepts the compose alias and loopback with a 32+ char alphanumeric token', () => {
    expect(aiChatInferenceConfig(ENV)).toEqual({
      url: 'http://assessment-inference:8000',
      token: TOKEN,
    });
    expect(
      aiChatInferenceConfig({
        ...ENV,
        ASSESSMENT_INFERENCE_URL: 'http://127.0.0.1:8000/',
      }).url,
    ).toBe('http://127.0.0.1:8000');
  });

  it.each([
    [{ ...ENV, ASSESSMENT_INFERENCE_URL: 'http://evil.example:8000' }],
    [
      {
        ...ENV,
        ASSESSMENT_INFERENCE_URL: 'http://assessment-inference:8000/path',
      },
    ],
    [{ ...ENV, ASSESSMENT_INFERENCE_TOKEN: 'short' }],
    [{ ...ENV, ASSESSMENT_INFERENCE_TOKEN: '' }],
    [
      {
        ASSESSMENT_INFERENCE_URL: 'not a url',
        ASSESSMENT_INFERENCE_TOKEN: TOKEN,
      },
    ],
  ])('fails closed on invalid config %#', (env) => {
    expect(() => aiChatInferenceConfig(env as NodeJS.ProcessEnv)).toThrow(
      HttpException,
    );
  });
});

describe('boundAiChatContext', () => {
  it('keeps valid JSON under the limit and preserves the question', () => {
    const heavy = 'x'.repeat(20000);
    const text = boundAiChatContext({
      question: 'Vì sao câu II.1 chỉ 0,5 điểm?',
      assessment: { title: 'T', maxScoreUnits: 2250, examCode: '102' },
      submission: { earnedUnits: 750, ungradedMaxUnits: 0, approved: false },
      effectiveResults: [
        { questionKey: 'II.1', feedback: heavy },
        { blob: heavy },
        { blob: heavy },
      ],
      flags: [{ code: 'low_confidence', message: heavy }],
      answers: [{ text: heavy }, { text: heavy }],
      questions: [{ prompt: heavy }, { prompt: heavy }],
    });
    expect(text.length).toBeLessThanOrEqual(AI_CHAT_CONTEXT_LIMIT);
    const parsed = JSON.parse(text);
    expect(parsed.question).toBe('Vì sao câu II.1 chỉ 0,5 điểm?');
    expect(parsed.effectiveResults).toBeDefined();
  });

  it('drops the least important sections first when over the limit', () => {
    const text = boundAiChatContext(
      {
        question: 'q',
        assessment: { title: 'T', maxScoreUnits: 2250, examCode: null },
        submission: {
          earnedUnits: null,
          ungradedMaxUnits: 2250,
          approved: false,
        },
        effectiveResults: [{ feedback: 'f'.repeat(400) }],
        flags: [],
        answers: [{ text: 'a'.repeat(400) }],
        questions: [{ prompt: 'p'.repeat(400) }],
      },
      500,
    );
    expect(text.length).toBeLessThanOrEqual(500);
    const parsed = JSON.parse(text);
    expect(parsed.question).toBe('q');
    expect(parsed.questions).toBeUndefined();
  });
});

describe('AssessmentAiChatService', () => {
  it('returns the assistant answer grounded in the review context, text only', async () => {
    const core = makeCore();
    const fetchImpl = okFetch();
    const service = serviceFor(core, fetchImpl);

    const result = await service.chat(
      7,
      'a1',
      'sub1',
      '  Vì sao câu II.1 chỉ được 0,5 điểm?  ',
    );

    expect(result).toEqual({ answer: 'Câu I.1 đúng vì học sinh chọn A.' });
    expect(core.getAssessment).toHaveBeenCalledWith(7, 'a1');
    expect(core.submission).toHaveBeenCalled();
    const call = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(call[0]).toBe('http://assessment-inference:8000/v1/chat');
    expect(call[1].method).toBe('POST');
    const headers = call[1].headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
    const body = JSON.parse(call[1].body as string);
    expect(body.instruction).toBe(AI_CHAT_INSTRUCTION);
    expect(body.maxOutputTokens).toBe(AI_CHAT_MAX_OUTPUT_TOKENS);
    const context = JSON.parse(body.inputJson);
    expect(context.question).toBe('Vì sao câu II.1 chỉ được 0,5 điểm?');
    expect(context.effectiveResults).toEqual(review.effectiveResults);
    expect(context.flags).toEqual(review.flags);
    expect(context.answers).toEqual(
      answers.map(({ questionKey, observationState, content }) => ({
        questionKey,
        observationState,
        content,
      })),
    );
    expect(context.questions[1].criteria[0].description).toBe('Nêu công dụng');
    expect(context.assessment.examCode).toBe('102');
    expect(body.inputJson).not.toContain('image');
    expect(body.inputJson).not.toContain('base64');
  });

  it('rejects empty, whitespace and over-long questions before any lookup', async () => {
    const core = makeCore();
    const fetchImpl = okFetch();
    const service = serviceFor(core, fetchImpl);
    for (const question of [
      '',
      '   ',
      'x'.repeat(AI_CHAT_QUESTION_LIMIT + 1),
    ]) {
      const error = await errorOf(service.chat(7, 'a1', 'sub1', question));
      expect(error).toMatchObject({
        status: 400,
        error: 'ASSESSMENT_INVALID_INPUT',
      });
    }
    expect(core.getAssessment).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('accepts a question at the 500-character limit', async () => {
    const service = serviceFor(makeCore());
    await expect(
      service.chat(7, 'a1', 'sub1', 'x'.repeat(AI_CHAT_QUESTION_LIMIT)),
    ).resolves.toEqual({ answer: expect.any(String) });
  });

  it('blocks when the pilot scope is closed and allows paused review', async () => {
    const fetchImpl = okFetch();
    const closed = serviceFor(
      makeCore({ pilotState: jest.fn(async () => 'closed') }),
      fetchImpl,
    );
    const error = await errorOf(closed.chat(7, 'a1', 'sub1', 'Hỏi'));
    expect(error).toMatchObject({
      status: 409,
      error: 'ASSESSMENT_PILOT_CLOSED',
    });
    expect(fetchImpl).not.toHaveBeenCalled();

    const paused = serviceFor(
      makeCore({ pilotState: jest.fn(async () => 'paused') }),
    );
    await expect(paused.chat(7, 'a1', 'sub1', 'Hỏi')).resolves.toEqual({
      answer: expect.any(String),
    });
  });

  it('returns 409 when the submission has no current review to ground on', async () => {
    const fetchImpl = okFetch();
    const service = serviceFor(
      makeCore({
        submission: jest.fn(async () => ({
          ...submission,
          currentReviewRevisionId: null,
        })),
      }),
      fetchImpl,
    );
    const error = await errorOf(service.chat(7, 'a1', 'sub1', 'Hỏi'));
    expect(error).toMatchObject({
      status: 409,
      error: 'ASSESSMENT_INVALID_INPUT',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('propagates the tenant/access 404 from getAssessment without calling the model', async () => {
    const notFound = new HttpException(
      {
        error: 'ASSESSMENT_NOT_FOUND',
        message: 'Assessment resource not found',
      },
      404,
    );
    const fetchImpl = okFetch();
    const service = serviceFor(
      makeCore({
        getAssessment: jest.fn(async () => {
          throw notFound;
        }),
      }),
      fetchImpl,
    );
    const error = await errorOf(service.chat(99, 'a1', 'sub1', 'Hỏi'));
    expect(error).toMatchObject({ status: 404, error: 'ASSESSMENT_NOT_FOUND' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [
      'non-2xx status',
      jest.fn(async () => ({ ok: false, status: 504, json: async () => ({}) })),
    ],
    [
      'network failure',
      jest.fn(async () => {
        throw new Error('connect ECONNREFUSED');
      }),
    ],
    [
      'invalid json',
      jest.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('bad');
        },
      })),
    ],
    [
      'empty answer',
      jest.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ answer: '   ' }),
      })),
    ],
    [
      'missing answer field',
      jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })),
    ],
  ])(
    'maps %s to 503 ai_chat_unavailable without leaking details',
    async (_label, fetchImpl) => {
      const service = serviceFor(makeCore(), fetchImpl);
      const error = await errorOf(service.chat(7, 'a1', 'sub1', 'Hỏi'));
      expect(error).toMatchObject({
        status: 503,
        error: 'ai_chat_unavailable',
      });
      expect(JSON.stringify(error)).not.toContain('ECONNREFUSED');
    },
  );

  it('fails closed with 503 when inference config is missing', async () => {
    const fetchImpl = okFetch();
    const service = serviceFor(makeCore(), fetchImpl, {} as NodeJS.ProcessEnv);
    const error = await errorOf(service.chat(7, 'a1', 'sub1', 'Hỏi'));
    expect(error).toMatchObject({ status: 503, error: 'ai_chat_unavailable' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('bounds an over-long model answer to the public limit', async () => {
    const service = serviceFor(
      makeCore(),
      okFetch('y'.repeat(AI_CHAT_ANSWER_LIMIT + 500)),
    );
    const result = await service.chat(7, 'a1', 'sub1', 'Hỏi');
    expect(result.answer).toHaveLength(AI_CHAT_ANSWER_LIMIT);
  });

  it('omits answers and questions from the context when the review JSON is already too large', async () => {
    const huge = 'z'.repeat(30000);
    const bigReview = {
      ...review,
      effectiveResults: [
        { questionKey: 'II.1', feedback: huge },
        { questionKey: 'II.2', feedback: huge },
      ],
    };
    const fetchImpl = okFetch();
    const service = serviceFor(makeCore({}, bigReview), fetchImpl);
    await service.chat(7, 'a1', 'sub1', 'Hỏi');
    const body = JSON.parse(
      (fetchImpl.mock.calls[0] as [string, RequestInit])[1].body as string,
    );
    expect(body.inputJson.length).toBeLessThanOrEqual(AI_CHAT_CONTEXT_LIMIT);
    const context = JSON.parse(body.inputJson);
    expect(context.question).toBe('Hỏi');
    expect(context.questions).toBeUndefined();
    expect(context.effectiveResults).toBeDefined();
  });
});
