import JSZip from 'jszip';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { AssessmentStorage, detectDocumentMime, storageKey } from './storage';
describe('private assessment storage', () => {
  it('detects the bytes, not a claimed extension', () => {
    expect(detectDocumentMime(Buffer.from('%PDF-1.7'))).toBe('application/pdf');
    expect(detectDocumentMime(Buffer.from([255, 216, 255, 224]))).toBe(
      'image/jpeg',
    );
    expect(() =>
      detectDocumentMime(Buffer.from('<script>bad</script>')),
    ).toThrow('unsupported_document');
  });
  it('rejects object path traversal and client generated keys', () => {
    expect(() => storageKey('../other', 'x', 'x', 'staging')).toThrow();
    expect(
      storageKey(
        'a'.repeat(8) + '-aaaa-4aaa-aaaa-' + 'a'.repeat(12),
        'b'.repeat(8) + '-bbbb-4bbb-bbbb-' + 'b'.repeat(12),
        'c'.repeat(8) + '-cccc-4ccc-cccc-' + 'c'.repeat(12),
        'staging',
      ),
    ).toContain('/staging/');
  });
});

describe('fail-closed private storage readiness', () => {
  const originalBucket = process.env.ASSESSMENT_S3_BUCKET;
  beforeEach(() => {
    process.env.ASSESSMENT_S3_BUCKET = 'private-test';
  });
  afterEach(() => {
    if (originalBucket === undefined) delete process.env.ASSESSMENT_S3_BUCKET;
    else process.env.ASSESSMENT_S3_BUCKET = originalBucket;
  });
  function instance(send: jest.Mock) {
    const storage = new AssessmentStorage();
    Object.defineProperty(storage, 'client', { value: { send } });
    return storage;
  }
  it('does not treat missing buckets as ready', async () => {
    const send = jest.fn().mockRejectedValue({
      name: 'NoSuchBucket',
      $metadata: { httpStatusCode: 404 },
    });
    await expect(instance(send).ready()).rejects.toThrow('storage_unreachable');
  });
  it('checks random private write/read/delete and removes the exact canary version', async () => {
    let body: Buffer;
    const commands: {
      constructor: { name: string };
      input: Record<string, unknown>;
    }[] = [];
    const send = jest.fn().mockImplementation((command) => {
      commands.push(command);
      if (command.constructor.name === 'PutObjectCommand') {
        body = command.input.Body;
        return { VersionId: 'canary-version' };
      }
      if (command.constructor.name === 'GetObjectCommand')
        return {
          ContentLength: body.length,
          Body: (async function* () {
            yield body;
          })(),
        };
      return {};
    });
    await expect(instance(send).ready()).resolves.toBeUndefined();
    expect(commands.map((command) => command.constructor.name)).toEqual([
      'HeadBucketCommand',
      'PutObjectCommand',
      'GetObjectCommand',
      'DeleteObjectCommand',
    ]);
    const put = commands[1].input;
    expect(put.Key).toMatch(/^assessment\/readiness\/[0-9a-f-]+$/);
    expect(put.CacheControl).toBe('private, no-store');
    expect(commands[2].input).toMatchObject({
      Key: put.Key,
      VersionId: 'canary-version',
    });
    expect(commands[3].input).toMatchObject({
      Key: put.Key,
      VersionId: 'canary-version',
    });
  });
  it.each(['GetObjectCommand', 'DeleteObjectCommand'])(
    'fails readiness on %s failure and attempts cleanup',
    async (failure) => {
      const send = jest.fn().mockImplementation((command) => {
        if (command.constructor.name === failure) throw new Error('denied');
        if (command.constructor.name === 'GetObjectCommand')
          return {
            Body: (async function* () {
              yield Buffer.from('wrong');
            })(),
          };
        return {};
      });
      await expect(instance(send).ready()).rejects.toThrow(
        'storage_unreachable',
      );
      expect(
        send.mock.calls.some(
          ([command]) => command.constructor.name === 'DeleteObjectCommand',
        ),
      ).toBe(true);
    },
  );
});

describe('official marking guide uploads', () => {
  const mime =
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const id = 'aaaa0000-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const guide = {
    id,
    schoolId: id,
    assessmentId: id,
    declaredMime: mime,
    stagingKey: storageKey(id, id, id, 'staging'),
    purpose: 'marking_guide',
  };

  it('seals a DOCX package only as a marking guide', async () => {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('word/document.xml', '<document/>');
    const bytes = await zip.generateAsync({ type: 'nodebuffer' });
    const storage = new AssessmentStorage();
    jest.spyOn(storage, 'read').mockResolvedValue(bytes);
    jest.spyOn(storage, 'put').mockResolvedValue(null);
    const asset = { ...guide, byteSize: bytes.length };
    await expect(storage.seal(asset)).resolves.toMatchObject({
      verifiedMime: mime,
    });
    await expect(
      storage.seal({ ...asset, purpose: 'student_work' }),
    ).rejects.toThrow('unsupported_document');
  });

  it('stores, seals and reads files through the local driver', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'assessment-local-'));
    const previous = {
      driver: process.env.ASSESSMENT_STORAGE_DRIVER,
      dir: process.env.ASSESSMENT_LOCAL_STORAGE_DIR,
      secret: process.env.ASSESSMENT_LOCAL_UPLOAD_SECRET,
      url: process.env.ASSESSMENT_LOCAL_UPLOAD_URL,
    };
    process.env.ASSESSMENT_STORAGE_DRIVER = 'local';
    process.env.ASSESSMENT_LOCAL_STORAGE_DIR = root;
    process.env.ASSESSMENT_LOCAL_UPLOAD_SECRET = 's'.repeat(32);
    try {
      const id = 'aaaa0000-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
      const storage = new AssessmentStorage();
      const bean = Buffer.from('%PDF-1.7 local');
      const upload = await storage.createUpload({
        id,
        schoolId: id,
        assessmentId: id,
        declaredMime: 'application/pdf',
        byteSize: bean.length,
        stagingKey: storageKey(id, id, id, 'staging'),
      });
      expect(upload.url).toBe('/api/assessments/local-uploads');
      expect(upload.fields.token).toContain('.');
      await storage.acceptUpload(
        upload.fields.token,
        bean,
        'application/pdf',
        bean.length,
      );
      await expect(
        storage.acceptUpload(
          upload.fields.token,
          BeanWithSize(bean),
          'image/jpeg',
          bean.length,
        ),
      ).rejects.toThrow('upload_mime_mismatch');
      const sealed = await storage.seal({
        id,
        schoolId: id,
        assessmentId: id,
        stagingKey: storageKey(id, id, id, 'staging'),
        byteSize: bean.length,
        declaredMime: 'application/pdf',
        purpose: 'student_work',
      });
      expect(sealed.verifiedMime).toBe('application/pdf');
      expect(await storage.read(sealed.sealedKey)).toEqual(bean);
      await expect(storage.ready()).resolves.toBeUndefined();
      await expect(storage.read('assessment/../../etc/passwd')).rejects.toThrow(
        'invalid_object_key',
      );
    } finally {
      if (previous.driver === undefined)
        delete process.env.ASSESSMENT_STORAGE_DRIVER;
      else process.env.ASSESSMENT_STORAGE_DRIVER = previous.driver;
      if (previous.dir === undefined)
        delete process.env.ASSESSMENT_LOCAL_STORAGE_DIR;
      else process.env.ASSESSMENT_LOCAL_STORAGE_DIR = previous.dir;
      if (previous.secret === undefined)
        delete process.env.ASSESSMENT_LOCAL_UPLOAD_SECRET;
      else process.env.ASSESSMENT_LOCAL_UPLOAD_SECRET = previous.secret;
      if (previous.url === undefined)
        delete process.env.ASSESSMENT_LOCAL_UPLOAD_URL;
      else process.env.ASSESSMENT_LOCAL_UPLOAD_URL = previous.url;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  function BeanWithSize(bytes: Buffer) {
    return Buffer.from(bytes);
  }

  it('deletes a local object, ignores a missing one and rejects traversal', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'assessment-delete-'));
    const previous = {
      driver: process.env.ASSESSMENT_STORAGE_DRIVER,
      dir: process.env.ASSESSMENT_LOCAL_STORAGE_DIR,
    };
    process.env.ASSESSMENT_STORAGE_DRIVER = 'local';
    process.env.ASSESSMENT_LOCAL_STORAGE_DIR = root;
    try {
      const storage = new AssessmentStorage();
      const key = 'assessment/school/assessment/sealed/asset/file';
      await storage.put(key, Buffer.from('bytes'), 'image/jpeg');
      await storage.delete(key);
      await expect(fs.stat(path.join(root, key))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(storage.delete(key)).resolves.toBeUndefined();
      await expect(storage.delete('../escape')).rejects.toThrow(
        'invalid_object_key',
      );
      await expect(storage.delete('assessment/../escape')).rejects.toThrow(
        'invalid_object_key',
      );
      await expect(storage.delete('')).rejects.toThrow('invalid_object_key');
    } finally {
      if (previous.driver === undefined)
        delete process.env.ASSESSMENT_STORAGE_DRIVER;
      else process.env.ASSESSMENT_STORAGE_DRIVER = previous.driver;
      if (previous.dir === undefined)
        delete process.env.ASSESSMENT_LOCAL_STORAGE_DIR;
      else process.env.ASSESSMENT_LOCAL_STORAGE_DIR = previous.dir;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('deletes an S3 object by key', async () => {
    const previous = {
      driver: process.env.ASSESSMENT_STORAGE_DRIVER,
      bucket: process.env.ASSESSMENT_S3_BUCKET,
    };
    delete process.env.ASSESSMENT_STORAGE_DRIVER;
    process.env.ASSESSMENT_S3_BUCKET = 'private-test';
    try {
      const send = jest.fn().mockResolvedValue({});
      const storage = new AssessmentStorage();
      Object.defineProperty(storage, 'client', { value: { send } });
      const key = 'assessment/school/assessment/sealed/asset/file';
      await storage.delete(key);
      expect(send).toHaveBeenCalledTimes(1);
      const command = send.mock.calls[0][0];
      expect(command.constructor.name).toBe('DeleteObjectCommand');
      expect(command.input).toMatchObject({
        Bucket: 'private-test',
        Key: key,
      });
    } finally {
      if (previous.driver === undefined)
        delete process.env.ASSESSMENT_STORAGE_DRIVER;
      else process.env.ASSESSMENT_STORAGE_DRIVER = previous.driver;
      if (previous.bucket === undefined)
        delete process.env.ASSESSMENT_S3_BUCKET;
      else process.env.ASSESSMENT_S3_BUCKET = previous.bucket;
    }
  });

  it('rejects a ZIP lacking the DOCX document parts', async () => {
    const zip = new JSZip();
    zip.file('arbitrary.txt', 'content');
    const bytes = await zip.generateAsync({ type: 'nodebuffer' });
    const storage = new AssessmentStorage();
    jest.spyOn(storage, 'read').mockResolvedValue(bytes);
    const put = jest.spyOn(storage, 'put').mockResolvedValue(null);
    await expect(
      storage.seal({ ...guide, byteSize: bytes.length }),
    ).rejects.toThrow('unsupported_document');
    expect(put).not.toHaveBeenCalled();
  });
});
