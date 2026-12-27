import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import type { ChatCompletionResult } from '../src/providers/relay-vision.ts';
import { RunBlockedError } from '../src/run-service.ts';
import { QuotaExceededError, type RunRecorder, type RunReservation } from '../src/run-store.ts';
import type { PoseRunRecord, RunRecord, WardrobeRunRecord } from '../src/types.ts';
import { checkModelPhoto } from '../src/model-photo-check.ts';

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: {
      apiKey: 'fake-key',
      baseUrl: 'https://relay.invalid',
      model: 'tt-image-2.5',
      version: 'flare',
      protocol: 'media',
      unitCostCny: 0.05,
      visionModel: 'vision-model',
    },
    dashscopeBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    bailianModel: 'aitryon-plus',
    aidgeEndpoint: 'https://aidge.invalid/',
    signedUrlTtlSeconds: 3600,
    pollIntervalMs: 5000,
    pollTimeoutMs: 300_000,
    costs: { bailianUnitCny: 0.5, aidge1kUnitCny: 0.4, aidge2kUnitCny: 0.5 },
    ...overrides,
  };
}

async function sampleImage(width = 120, height = 240): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: '#445566' } }).png().toBuffer();
}

function ok(content: string): ChatCompletionResult {
  return { status: 'succeeded', totalLatencyMs: 1, content, usage: { cost: 0.01 } };
}

function failed(error: string): ChatCompletionResult {
  return { status: 'failed', totalLatencyMs: 1, error };
}

function verdict(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    personCount: 1,
    headInFrame: true,
    upperBodyInFrame: true,
    lowerBodyInFrame: true,
    feetInFrame: true,
    fullBodyInFrame: true,
    issues: [],
    headBox: [600, 280, 740, 460],
    ...overrides,
  });
}

function makeRecorder(): { recorder: RunRecorder; reservations: RunReservation[]; settled: WardrobeRunRecord[] } {
  const reservations: RunReservation[] = [];
  const settled: WardrobeRunRecord[] = [];
  return {
    reservations,
    settled,
    recorder: {
      reserve: (input) => reservations.push(input),
      settle: (record: RunRecord | PoseRunRecord | WardrobeRunRecord) => {
        settled.push(record as WardrobeRunRecord);
      },
    },
  };
}

test('model photo check asks for full-body parts, sends a normalized JPEG and returns the head box', async () => {
  let seen: Record<string, unknown> | undefined;
  const result = await checkModelPhoto({
    image: await sampleImage(120, 240),
    config: makeConfig(),
    recordLedger: () => {},
    execute: async (_config, body) => {
      seen = body;
      return ok(verdict());
    },
  });
  assert.equal(result.status, 'passed');
  if (result.status !== 'passed') return;
  assert.deepEqual(result.imageSize, { width: 120, height: 240 });
  assert.deepEqual(result.headBox, [600, 280, 740, 460]);

  assert.ok(seen);
  const messages = seen.messages as Array<{ content: Array<{ type: string; text?: string; image_url?: { url: string } }> }>;
  const prompt = messages[0]!.content[0]!.text ?? '';
  assert.match(prompt, /headInFrame/);
  assert.match(prompt, /upperBodyInFrame/);
  assert.match(prompt, /lowerBodyInFrame/);
  assert.match(prompt, /feetInFrame/);
  assert.match(prompt, /fullBodyInFrame/);
  assert.match(prompt, /headBox/);
  assert.match(prompt, /top of the hair/i);
  assert.match(prompt, /soles/i);
  assert.match(prompt, /hands/i);
  assert.match(prompt, /pockets|behind the back/i);
  assert.match(prompt, /back/i);
  assert.match(prompt, /do not guess/i);
  assert.match(prompt, /0-1000/);
  assert.match(prompt, /main subject/i);
  assert.match(prompt, /more than one person is allowed/i);
  assert.match(prompt, /do not matter/i);
  assert.match(prompt, /be lenient/i);
  assert.match(prompt, /mirror/i);
  assert.match(prompt, /slightly cropped/i);
  assert.match(prompt, /wide-leg/i);
  assert.match(prompt, /soles touching/i);
  assert.match(prompt, /only false when/i);
  assert.match(prompt, /subjectGender/);
  assert.match(prompt, /"unknown"/);
  assert.match(prompt, /wrong guess/i);
  const imageUrl = messages[0]!.content[1]!.image_url!.url;
  assert.match(imageUrl, /^data:image\/jpeg;base64,/);
  assert.deepEqual(seen.response_format, { type: 'json_object' });
});

test('model photo check rejects missing body parts with specific single-part messages', async () => {
  const cases: Array<[string, RegExp]> = [
    ['headInFrame', /头部没有完整入镜/],
    ['upperBodyInFrame', /上半身没有完整入镜/],
    ['lowerBodyInFrame', /下半身没有完整入镜/],
    ['feetInFrame', /双脚（含鞋底）没有完整入镜/],
  ];
  for (const [field, expected] of cases) {
    const result = await checkModelPhoto({
      image: await sampleImage(),
      config: makeConfig(),
      recordLedger: () => {},
      execute: async () => ok(verdict({ [field]: false, fullBodyInFrame: false })),
    });
    assert.equal(result.status, 'rejected', field);
    if (result.status !== 'rejected') continue;
    assert.match(result.message, expected);
    assert.match(result.message, /主体人物的/);
    assert.ok(result.issues.length > 0);
  }
});

test('model photo check rejects all parts missing as one combined message', async () => {
  const result = await checkModelPhoto({
    image: await sampleImage(),
    config: makeConfig(),
    recordLedger: () => {},
    execute: async () =>
      ok(
        verdict({
          headInFrame: false,
          upperBodyInFrame: false,
          lowerBodyInFrame: false,
          feetInFrame: false,
          fullBodyInFrame: false,
          headBox: null,
        }),
      ),
  });
  assert.equal(result.status, 'rejected');
  if (result.status !== 'rejected') return;
  assert.deepEqual(result.issues, [
    'head-incomplete',
    'upper-body-incomplete',
    'lower-body-incomplete',
    'feet-incomplete',
  ]);
  assert.match(result.message, /头部没有完整入镜/);
  assert.match(result.message, /上半身没有完整入镜/);
  assert.match(result.message, /下半身没有完整入镜/);
  assert.match(result.message, /双脚（含鞋底）没有完整入镜/);
});

test('model photo check rejects no-person and body-incomplete results', async () => {
  const none = await checkModelPhoto({
    image: await sampleImage(),
    config: makeConfig(),
    recordLedger: () => {},
    execute: async () =>
      ok(verdict({ personCount: 0, headInFrame: false, upperBodyInFrame: false, lowerBodyInFrame: false, feetInFrame: false, fullBodyInFrame: false, headBox: null })),
  });
  assert.equal(none.status, 'rejected');
  if (none.status === 'rejected') {
    assert.deepEqual(none.issues, ['no-person']);
    assert.match(none.message, /没有看到清晰的人物/);
    assert.match(none.message, /主体人物/);
    assert.doesNotMatch(none.message, /单人/);
  }

  const body = await checkModelPhoto({
    image: await sampleImage(),
    config: makeConfig(),
    recordLedger: () => {},
    execute: async () => ok(verdict({ fullBodyInFrame: false })),
  });
  assert.equal(body.status, 'rejected');
  if (body.status === 'rejected') {
    assert.deepEqual(body.issues, ['body-incomplete']);
    assert.match(body.message, /主体人物的整个身体没有完整入镜/);
    assert.match(body.message, /主体人物从头部到脚部能完整辨认/);
  }
});

test('model photo check allows multiple people when the main subject is complete head to feet', async () => {
  const result = await checkModelPhoto({
    image: await sampleImage(),
    config: makeConfig(),
    recordLedger: () => {},
    execute: async () => ok(verdict({ personCount: 3 })),
  });
  assert.equal(result.status, 'passed');
  if (result.status === 'passed') assert.deepEqual(result.headBox, [600, 280, 740, 460]);

  const croppedMain = await checkModelPhoto({
    image: await sampleImage(),
    config: makeConfig(),
    recordLedger: () => {},
    execute: async () => ok(verdict({ personCount: 2, feetInFrame: false, fullBodyInFrame: false })),
  });
  assert.equal(croppedMain.status, 'rejected');
  if (croppedMain.status === 'rejected') {
    assert.deepEqual(croppedMain.issues, ['feet-incomplete']);
    assert.match(croppedMain.message, /主体人物的双脚（含鞋底）没有完整入镜/);
  }
});

test('model photo check passes when the overall full-body judgment is true despite a strict part flag', async () => {
  for (const overrides of [
    { feetInFrame: false },
    { headInFrame: false },
    { upperBodyInFrame: false },
    { lowerBodyInFrame: false },
    { personCount: 2, feetInFrame: false },
  ]) {
    const result = await checkModelPhoto({
      image: await sampleImage(),
      config: makeConfig(),
      recordLedger: () => {},
      execute: async () => ok(verdict(overrides)),
    });
    assert.equal(result.status, 'passed', JSON.stringify(overrides));
    if (result.status === 'passed') assert.deepEqual(result.headBox, [600, 280, 740, 460]);
  }
});

test('model photo check treats malformed, missing or wrong-typed fields as unconfirmable', async () => {
  for (const content of [
    'not json',
    '{}',
    verdict({ personCount: '1' }),
    verdict({ personCount: -1 }),
    verdict({ personCount: 1.5 }),
    verdict({ headInFrame: 'yes' }),
    verdict({ upperBodyInFrame: 1 }),
    verdict({ lowerBodyInFrame: null }),
    verdict({ feetInFrame: undefined }),
    verdict({ fullBodyInFrame: undefined }),
    JSON.stringify({ ...JSON.parse(verdict()), headInFrame: undefined }),
  ]) {
    const result = await checkModelPhoto({
      image: await sampleImage(),
      config: makeConfig(),
      recordLedger: () => {},
      execute: async () => ok(content),
    });
    assert.equal(result.status, 'failed', content);
    if (result.status === 'failed') {
      assert.equal(result.reason, 'invalid-response');
      assert.match(result.message, /无法确认/);
    }
  }
});

test('model photo check accepts a passing verdict without a usable head box', async () => {
  for (const headBox of [null, undefined, [100, 200, 100, 300], [100, 100, 110, 110]]) {
    const result = await checkModelPhoto({
      image: await sampleImage(),
      config: makeConfig(),
      recordLedger: () => {},
      execute: async () => ok(verdict({ headBox })),
    });
    assert.equal(result.status, 'passed');
    if (result.status === 'passed') assert.equal(result.headBox, undefined);
  }
});

test('model photo check parses subjectGender leniently and never rejects on it', async () => {
  const cases: Array<[unknown, 'female' | 'male' | undefined]> = [
    ['male', 'male'],
    [' Female ', 'female'],
    ['unknown', undefined],
    ['robot', undefined],
    [42, undefined],
    [undefined, undefined],
  ];
  for (const [value, expected] of cases) {
    const result = await checkModelPhoto({
      image: await sampleImage(),
      config: makeConfig(),
      recordLedger: () => {},
      execute: async () => ok(verdict(value === undefined ? {} : { subjectGender: value })),
    });
    assert.equal(result.status, 'passed', String(value));
    if (result.status !== 'passed') continue;
    assert.equal(result.subjectGender, expected, String(value));
    if (expected === undefined) assert.equal(Object.hasOwn(result, 'subjectGender'), false);
  }
});

test('model photo check retries once without JSON mode when the relay rejects response_format', async () => {
  const bodies: Record<string, unknown>[] = [];
  const { recorder, settled, reservations } = makeRecorder();
  const result = await checkModelPhoto({
    image: await sampleImage(),
    config: makeConfig(),
    recorder,
    execute: async (_config, body) => {
      bodies.push(body);
      if (bodies.length === 1) return failed('视觉模型请求失败 HTTP 400: response_format is not supported');
      return ok(verdict());
    },
  });
  assert.equal(result.status, 'passed');
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[0]!.response_format, { type: 'json_object' });
  assert.equal(bodies[1]!.response_format, undefined);
  assert.equal(reservations.length, 1);
  assert.equal(settled.length, 1);
  assert.equal(settled[0]!.status, 'succeeded');
  assert.equal(settled[0]!.actualCostCny, 0.01);
});

test('model photo check reports request failures and executor throws as failed while settling the cost', async () => {
  for (const execute of [async () => failed('视觉模型请求失败 HTTP 502'), async () => Promise.reject(new Error('boom'))]) {
    const { recorder, settled } = makeRecorder();
    const result = await checkModelPhoto({
      image: await sampleImage(),
      config: makeConfig(),
      recorder,
      execute,
    });
    assert.equal(result.status, 'failed');
    if (result.status === 'failed') {
      assert.equal(result.reason, 'request-failed');
      assert.match(result.message, /视觉模型暂时不可用/);
    }
    assert.equal(settled.length, 1);
    assert.equal(settled[0]!.status, 'failed');
    assert.equal(settled[0]!.kind, 'vision');
    assert.match(settled[0]!.estimatedSummary, /模特照片校验/);
  }
});

test('model photo check records rejected photos as settled vision runs', async () => {
  const { recorder, settled, reservations } = makeRecorder();
  const result = await checkModelPhoto({
    image: await sampleImage(),
    config: makeConfig(),
    recorder,
    execute: async () => ok(verdict({ feetInFrame: false, fullBodyInFrame: false })),
  });
  assert.equal(result.status, 'rejected');
  assert.equal(reservations.length, 1);
  assert.equal(reservations[0]!.kind, 'vision');
  assert.equal(settled.length, 1);
  assert.equal(settled[0]!.status, 'succeeded');
  assert.match(settled[0]!.estimatedSummary, /不合格/);
});

test('model photo check fails fast when vision is not configured or the key is missing', async () => {
  let called = false;
  const execute = async () => {
    called = true;
    return ok(verdict());
  };
  const noVision = makeConfig({ relay: { ...makeConfig().relay, visionModel: undefined } });
  await assert.rejects(
    async () => checkModelPhoto({ image: await sampleImage(), config: noVision, recordLedger: () => {}, execute }),
    (error: unknown) => error instanceof RunBlockedError && error.status === 409 && /视觉模型未配置/.test(error.message),
  );
  const noKey = makeConfig({ relay: { ...makeConfig().relay, apiKey: '' } });
  await assert.rejects(
    async () => checkModelPhoto({ image: await sampleImage(), config: noKey, recordLedger: () => {}, execute }),
    (error: unknown) => error instanceof RunBlockedError && error.status === 400 && /照片校验需要/.test(error.message),
  );
  assert.equal(called, false);

  const visionOnly = makeConfig({
    relay: { ...makeConfig().relay, apiKey: '', visionApiKey: 'vision-only-key' },
  });
  const passed = await checkModelPhoto({
    image: await sampleImage(),
    config: visionOnly,
    recordLedger: () => {},
    execute,
  });
  assert.equal(passed.status, 'passed');
  assert.equal(called, true);
});

test('model photo check rejects bad images before reserving quota', async () => {
  let reserved = false;
  const { recorder, settled } = makeRecorder();
  recorder.reserve = () => {
    reserved = true;
  };
  await assert.rejects(
    async () =>
      checkModelPhoto({
        image: Buffer.from('not an image'),
        config: makeConfig(),
        recorder,
        execute: async () => ok(verdict()),
      }),
    (error: unknown) => error instanceof RunBlockedError && error.status === 400,
  );
  assert.equal(reserved, false);
  assert.equal(settled.length, 0);
});

test('model photo check propagates quota errors before calling the model and settles nothing', async () => {
  let called = false;
  const settled: WardrobeRunRecord[] = [];
  await assert.rejects(
    async () =>
      checkModelPhoto({
        image: await sampleImage(),
        config: makeConfig(),
        recorder: {
          reserve: () => {
            throw new QuotaExceededError('本月额度不足');
          },
          settle: (record) => settled.push(record as WardrobeRunRecord),
        },
        execute: async () => {
          called = true;
          return ok(verdict());
        },
      }),
    (error: unknown) => error instanceof QuotaExceededError,
  );
  assert.equal(called, false);
  assert.equal(settled.length, 0);
});

test('model photo check requests modeled-figure classification only when enabled', async () => {
  const prompts: string[] = [];
  const run = async (allowModeledFigure: boolean) => {
    prompts.length = 0;
    const result = await checkModelPhoto({
      image: await sampleImage(),
      config: makeConfig(),
      ...(allowModeledFigure ? { allowModeledFigure: true } : {}),
      recordLedger: () => {},
      execute: async (_config, body) => {
        const messages = body.messages as Array<{ content: Array<{ type: string; text?: string }> }>;
        prompts.push(messages[0]!.content[0]!.text ?? '');
        return ok(verdict());
      },
    });
    assert.equal(result.status, 'passed');
    return prompts[0]!;
  };

  const strictPrompt = await run(false);
  assert.doesNotMatch(strictPrompt, /isModeledFigure/);

  const modeledPrompt = await run(true);
  assert.match(modeledPrompt, /isModeledFigure/);
  assert.match(modeledPrompt, /sprite/i);
  assert.match(modeledPrompt, /three-view|turnaround/i);
  assert.match(modeledPrompt, /upper body/i);
  assert.match(modeledPrompt, /single .*view|one .*view/i);
  assert.match(modeledPrompt, /same character/i);
  assert.match(modeledPrompt, /clothing-only|garment-only/i);
  assert.match(modeledPrompt, /subjectGender/);
});

test('model photo check accepts a modeled character sheet showing head and upper body', async () => {
  const { recorder, settled, reservations } = makeRecorder();
  const result = await checkModelPhoto({
    image: await sampleImage(),
    config: makeConfig(),
    allowModeledFigure: true,
    recorder,
    execute: async () =>
      ok(
        verdict({
          isModeledFigure: true,
          personCount: 0,
          headInFrame: true,
          upperBodyInFrame: true,
          lowerBodyInFrame: false,
          feetInFrame: false,
          fullBodyInFrame: false,
          headBox: [100, 60, 260, 240],
        }),
      ),
  });
  assert.equal(result.status, 'passed');
  if (result.status !== 'passed') return;
  assert.deepEqual(result.headBox, [100, 60, 260, 240]);
  assert.equal(reservations.length, 1);
  assert.equal(settled.length, 1);
  assert.match(settled[0]!.estimatedSummary, /合格/);
});

test('model photo check accepts a modeled sheet without a usable head box', async () => {
  for (const headBox of [null, undefined, [100, 200, 100, 300]]) {
    const result = await checkModelPhoto({
      image: await sampleImage(),
      config: makeConfig(),
      allowModeledFigure: true,
      recordLedger: () => {},
      execute: async () =>
        ok(
          verdict({
            isModeledFigure: true,
            personCount: 0,
            headInFrame: true,
            upperBodyInFrame: true,
            lowerBodyInFrame: false,
            feetInFrame: false,
            fullBodyInFrame: false,
            headBox,
          }),
        ),
    });
    assert.equal(result.status, 'passed');
    if (result.status === 'passed') assert.equal(result.headBox, undefined);
  }
});

test('model photo check rejects a modeled figure without head or upper body using modeled wording', async () => {
  for (const overrides of [
    { headInFrame: false, upperBodyInFrame: true },
    { headInFrame: true, upperBodyInFrame: false },
    { headInFrame: false, upperBodyInFrame: false },
  ]) {
    const result = await checkModelPhoto({
      image: await sampleImage(),
      config: makeConfig(),
      allowModeledFigure: true,
      recordLedger: () => {},
      execute: async () =>
        ok(
          verdict({
            isModeledFigure: true,
            personCount: 0,
            fullBodyInFrame: true,
            lowerBodyInFrame: false,
            feetInFrame: false,
            ...overrides,
          }),
        ),
    });
    assert.equal(result.status, 'rejected', JSON.stringify(overrides));
    if (result.status !== 'rejected') continue;
    assert.match(result.message, /建模图/);
    assert.match(result.message, /头部和上半身/);
    assert.doesNotMatch(result.message, /全身照/);
    assert.ok(result.issues.includes('head-incomplete') || result.issues.includes('upper-body-incomplete'));
    assert.ok(!result.issues.includes('no-person'));
    assert.ok(!result.issues.includes('lower-body-incomplete'));
    assert.ok(!result.issues.includes('feet-incomplete'));
  }
});

test('model photo check ignores modeled classification in strict mode', async () => {
  const result = await checkModelPhoto({
    image: await sampleImage(),
    config: makeConfig(),
    recordLedger: () => {},
    execute: async () =>
      ok(
        verdict({
          isModeledFigure: true,
          personCount: 1,
          headInFrame: true,
          upperBodyInFrame: true,
          lowerBodyInFrame: false,
          feetInFrame: false,
          fullBodyInFrame: false,
        }),
      ),
  });
  assert.equal(result.status, 'rejected');
  if (result.status === 'rejected') {
    assert.deepEqual(result.issues, ['lower-body-incomplete', 'feet-incomplete']);
    assert.doesNotMatch(result.message, /建模图/);
  }
});

test('model photo check keeps real full-body photos and non-modeled partial images unchanged when enabled', async () => {
  const real = await checkModelPhoto({
    image: await sampleImage(),
    config: makeConfig(),
    allowModeledFigure: true,
    recordLedger: () => {},
    execute: async () => ok(verdict({ isModeledFigure: false })),
  });
  assert.equal(real.status, 'passed');

  const partial = await checkModelPhoto({
    image: await sampleImage(),
    config: makeConfig(),
    allowModeledFigure: true,
    recordLedger: () => {},
    execute: async () =>
      ok(
        verdict({
          isModeledFigure: false,
          personCount: 1,
          headInFrame: true,
          upperBodyInFrame: true,
          lowerBodyInFrame: false,
          feetInFrame: false,
          fullBodyInFrame: false,
        }),
      ),
  });
  assert.equal(partial.status, 'rejected');
  if (partial.status === 'rejected') {
    assert.deepEqual(partial.issues, ['lower-body-incomplete', 'feet-incomplete']);
  }

  const none = await checkModelPhoto({
    image: await sampleImage(),
    config: makeConfig(),
    allowModeledFigure: true,
    recordLedger: () => {},
    execute: async () =>
      ok(
        verdict({
          isModeledFigure: false,
          personCount: 0,
          headInFrame: false,
          upperBodyInFrame: false,
          lowerBodyInFrame: false,
          feetInFrame: false,
          fullBodyInFrame: false,
          headBox: null,
        }),
      ),
  });
  assert.equal(none.status, 'rejected');
  if (none.status === 'rejected') assert.deepEqual(none.issues, ['no-person']);
});

test('model photo check tolerates missing or malformed modeled flags in enabled mode', async () => {
  for (const isModeledFigure of [undefined, 'true', 1, null]) {
    const result = await checkModelPhoto({
      image: await sampleImage(),
      config: makeConfig(),
      allowModeledFigure: true,
      recordLedger: () => {},
      execute: async () =>
        ok(
          verdict({
            isModeledFigure,
            personCount: 0,
            headInFrame: false,
            upperBodyInFrame: false,
            lowerBodyInFrame: false,
            feetInFrame: false,
            fullBodyInFrame: false,
            headBox: null,
          }),
        ),
    });
    assert.equal(result.status, 'rejected');
    if (result.status === 'rejected') assert.deepEqual(result.issues, ['no-person']);
  }
});

test('model photo check retries the modeled prompt without JSON mode and settles once', async () => {
  const { recorder, settled, reservations } = makeRecorder();
  const prompts: string[] = [];
  const result = await checkModelPhoto({
    image: await sampleImage(),
    config: makeConfig(),
    allowModeledFigure: true,
    recorder,
    execute: async (_config, body) => {
      const messages = body.messages as Array<{ content: Array<{ type: string; text?: string }> }>;
      prompts.push(messages[0]!.content[0]!.text ?? '');
      if (prompts.length === 1) return failed('视觉模型请求失败 HTTP 400: response_format is not supported');
      return ok(
        verdict({
          isModeledFigure: true,
          personCount: 0,
          headInFrame: true,
          upperBodyInFrame: true,
          lowerBodyInFrame: false,
          feetInFrame: false,
          fullBodyInFrame: false,
        }),
      );
    },
  });
  assert.equal(result.status, 'passed');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /isModeledFigure/);
  assert.equal(reservations.length, 1);
  assert.equal(settled.length, 1);
});