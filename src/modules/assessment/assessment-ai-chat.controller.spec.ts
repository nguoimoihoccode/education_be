import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { AssessmentAiChatController } from './assessment-ai-chat.controller';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { UserRole } from '../../common/enums/roles.enum';

const ASSESSMENT_ID = '00000000-0000-4000-8000-000000000001';
const SUBMISSION_ID = '00000000-0000-4000-8000-000000000002';

describe('AssessmentAiChatController', () => {
  it('exposes POST :assessmentId/submissions/:submissionId/ai-chat for school staff only', () => {
    const handler = AssessmentAiChatController.prototype.aiChat;
    expect(Reflect.getMetadata(PATH_METADATA, AssessmentAiChatController)).toBe(
      'assessments',
    );
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(
      ':assessmentId/submissions/:submissionId/ai-chat',
    );
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(
      RequestMethod.POST,
    );
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([
      UserRole.TEACHER,
      UserRole.PRINCIPAL,
      UserRole.ADMIN,
    ]);
  });

  it('delegates to AssessmentService.aiChat with the caller id and question', async () => {
    const service = {
      aiChat: jest
        .fn()
        .mockResolvedValue({ answer: 'Câu II.1 được 0,5 điểm.' }),
    };
    const controller = new AssessmentAiChatController(service as never);
    const result = await controller.aiChat(
      { user: { sub: 7 } } as never,
      ASSESSMENT_ID,
      SUBMISSION_ID,
      { question: 'Vì sao câu II.1 chỉ được 0,5 điểm?' },
    );
    expect(result).toEqual({ answer: 'Câu II.1 được 0,5 điểm.' });
    expect(service.aiChat).toHaveBeenCalledWith(
      7,
      ASSESSMENT_ID,
      SUBMISSION_ID,
      'Vì sao câu II.1 chỉ được 0,5 điểm?',
    );
  });
});
