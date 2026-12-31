import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { APP_ENTITIES } from './database/data-source';
import {
  AttendanceRecord,
  GradeEntry,
  HomeworkAssignment,
  ParentLink,
  TimeSlot,
} from './modules/school/entities';
import { AiRetrievalLog } from './modules/ai/entities/ai-retrieval-log.entity';
import { AiUsageLog } from './modules/ai/entities/ai-usage-log.entity';

// ConfigModule.forRoot validates its schema when AppModule is evaluated; CI
// has no DB env, so provide the required keys before importing it below.
process.env.DB_HOST ??= 'localhost';
process.env.DB_USERNAME ??= 'postgres';
process.env.DB_DATABASE ??= 'stock_db';

interface DynamicModuleLike {
  module?: { name?: string };
  imports?: DynamicModuleLike[];
  providers?: {
    provide?: unknown;
    inject?: unknown[];
    useFactory?: (config: ConfigService) => Record<string, unknown>;
  }[];
}

let AppModule: object;

beforeAll(() => {
  // ts-jest runs CommonJS: load AppModule only after the env defaults above
  // have been applied so ConfigModule validation sees DB_*.
  ({ AppModule } = require('./app.module') as { AppModule: object }); // eslint-disable-line @typescript-eslint/no-require-imports
});

/** The options produced by TypeOrmModule.forRootAsync in AppModule. */
function typeOrmOptions(): Record<string, unknown> {
  const imports: DynamicModuleLike[] =
    Reflect.getMetadata('imports', AppModule) ?? [];
  const typeOrm = imports.find(
    (entry) => entry?.module?.name === 'TypeOrmModule',
  );
  const core = (typeOrm?.imports ?? []).find(
    (entry) => entry?.module?.name === 'TypeOrmCoreModule',
  );
  const provider = (core?.providers ?? []).find(
    (entry) =>
      typeof entry?.useFactory === 'function' &&
      Array.isArray(entry.inject) &&
      entry.inject.includes(ConfigService),
  );
  if (!provider?.useFactory) {
    throw new Error('TypeOrmModule options provider not found');
  }
  const config = {
    get: (_key: string, fallback?: unknown) => fallback,
  } as unknown as ConfigService;
  return provider.useFactory(config);
}

describe('AppModule TypeORM entities (BUG-CORE-01)', () => {
  it('uses the shared APP_ENTITIES list as the single source of truth', () => {
    const options = typeOrmOptions();
    expect(options.entities).toBe(APP_ENTITIES);
    for (const entity of [
      ParentLink,
      TimeSlot,
      AttendanceRecord,
      GradeEntry,
      HomeworkAssignment,
      AiUsageLog,
      AiRetrievalLog,
    ]) {
      expect(APP_ENTITIES).toContain(entity);
    }
  });

  it('builds runtime metadata for every entity, including the 7 formerly missing', async () => {
    const options = typeOrmOptions();
    const ds = new DataSource({
      ...(options as never),
      type: 'postgres',
      host: '127.0.0.1',
      port: 5432,
      username: 'user',
      password: 'pass',
      database: 'db',
      entities: APP_ENTITIES,
    });
    await (
      ds as unknown as { buildMetadatas(): Promise<void> }
    ).buildMetadatas();
    const names = ds.entityMetadatas.map((meta) => meta.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'ParentLink',
        'TimeSlot',
        'AttendanceRecord',
        'GradeEntry',
        'HomeworkAssignment',
        'AiUsageLog',
        'AiRetrievalLog',
      ]),
    );
  });
});
