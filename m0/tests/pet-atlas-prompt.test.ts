import assert from 'node:assert/strict';
import test from 'node:test';
import type { AppConfig } from '../src/config.ts';
import type { OotdIdentityReference } from '../src/ootd.ts';
import { atlasAction } from '../src/pet/atlas/layout.ts';
import {
  buildAtlasBasePrompt,
  buildAtlasBaseRequest,
  buildAtlasRowPrompt,
  buildAtlasRowRequest,
  buildAtlasRunningHalfPrompt,
  buildAtlasRunningHalfRequest,
  PET_ATLAS_KEY_COLOR,
  retryProblemsForAction,
} from '../src/pet/atlas/prompt.ts';

function makeRelay(overrides: Partial<AppConfig['relay']> = {}): AppConfig['relay'] {
  return {
    apiKey: 'fake-key',
    baseUrl: 'https://relay.invalid',
    model: 'tt-image-2.5',
    version: 'flare',
    protocol: 'media',
    unitCostCny: 0.3,
    ...overrides,
  };
}

const IDENTITY: OotdIdentityReference = {
  bytes: Buffer.from('face-detail-bytes'),
  mime: 'image/jpeg',
  source: 'face-detail',
};

test('底图提示词要求正面全身、色键背景、无阴影无文字，并锁定原图身份与服装', () => {
  const prompt = buildAtlasBasePrompt();
  assert.match(prompt, /full-body/i);
  assert.match(prompt, /facing (?:the camera|forward|straight ahead)/i);
  assert.match(prompt, /arms? (?:slightly|a little) away from (?:the )?(?:torso|body)/i);
  assert.match(prompt, /head to toe/i);
  assert.match(prompt, new RegExp(PET_ATLAS_KEY_COLOR.replace('#', '#'), 'i'));
  assert.match(prompt, /solid flat (?:chroma|color-key) background/i);
  assert.match(prompt, /no shadows?/i);
  assert.match(prompt, /no text/i);
  assert.match(prompt, /exact same person/i);
  assert.match(prompt, /exact same outfit/i);
  assert.doesNotMatch(prompt, /Image 2/);
});

test('底图提示词有面部参考时只拿 Image 2 的面部特征', () => {
  const prompt = buildAtlasBasePrompt(IDENTITY);
  assert.match(prompt, /Image 2 is a close-up facial-detail reference/i);
  assert.match(prompt, /facial-features reference only/i);
  assert.match(prompt, /Never take its pose, head angle, gaze, expression, hairstyle, hair colour, body, limbs, clothing, outfit, accessories, framing, lighting or background from Image 2/);
});

test('动作行提示词要求 4×2 共 8 格、身份/服装/比例锁定底图、禁止越格/特效/文字', () => {
  const prompt = buildAtlasRowPrompt('waving');
  assert.match(prompt, /4 equal-width columns and 2 equal-height rows/);
  assert.match(prompt, /exactly eight photographs/);
  assert.match(prompt, /3:2 landscape/);
  assert.match(prompt, /WAVING/);
  assert.match(prompt, /Cell 1 \(top row, column 1\)/);
  assert.match(prompt, /Cell 8 \(bottom row, column 4\)/);
  assert.match(prompt, /raises the hand up beside the head/);
  assert.match(prompt, /exact same person and the exact same outfit as Image 1/i);
  assert.match(prompt, /same camera position, lens, distance, lighting and scale/i);
  assert.match(prompt, new RegExp(PET_ATLAS_KEY_COLOR, 'i'));
  assert.match(prompt, /no borders, no frames, no gutters, no grid lines/i);
  assert.match(prompt, /no text, no numbers, no labels/i);
  assert.match(prompt, /no shadows?, no glow, no motion lines, no afterimages/i);
  assert.match(prompt, /no body part may touch or cross a cell border/i);
  assert.match(prompt, /no extra limbs/i);
  assert.match(prompt, /grid fills the whole 3:2 landscape image edge to edge/i);
  assert.doesNotMatch(prompt, /photographs arranged[^.]*filling the whole 3:2 landscape image edge to edge/i);
  assert.match(prompt, /generous, completely empty chroma-green safety margin on all four sides/i);
  assert.match(prompt, /central 80% of the cell/i);
  assert.match(prompt, /never touch, cross or approach any cell border/i);
});

test('动作行提示词按动作收敛语义：挥手只用手臂，跳跃只用身体位置，跑步有方向', () => {
  assert.match(buildAtlasRowPrompt('waving'), /show the wave through the arm and hand pose only/i);
  assert.match(buildAtlasRowPrompt('jumping'), /show vertical motion through body position only/i);
  assert.match(buildAtlasRowPrompt('running-right'), /face and travel toward the viewer's right/i);
  assert.match(buildAtlasRowPrompt('running'), /not literal running, show active task work/i);
  assert.match(buildAtlasRowPrompt('running'), /legs mostly straight and close together/i);
  assert.match(buildAtlasRowPrompt('running'), /expected and acceptable/i);
  assert.match(buildAtlasRowPrompt('review'), /curious and watchful/i);
  assert.match(buildAtlasRowPrompt('failed'), /disappointed, sad and tired/i);
});

test('跑步行八格明确交替领先腿与对侧摆臂，忙碌行不加强制跑步约束', () => {
  const right = buildAtlasRowPrompt('running-right');
  assert.match(right, /two clearly alternating strides across the eight cells/i);
  assert.match(right, /cells 1–4 show the first stride led by the character's right leg \(the near leg\), with the left arm \(the far arm\) forward/i);
  assert.match(right, /cells 5–8 show the second stride led by the character's left leg \(the far leg\), with the right arm \(the near arm\) forward/i);
  assert.match(right, /leading leg and the forward arm must both swap/i);
  assert.match(right, /never keep the same leg leading or the same hand forward/i);
  assert.match(right, /Cell 5 must show the opposite leading leg and opposite forward arm from cell 1/i);
  assert.match(right, /If cells 5–8 would copy the leg positions or arm positions of cells 1–4, redraw them/i);
  assert.doesNotMatch(right, /same direction/i);
  assert.equal(atlasAction('running-left').mirrorOf, 'running-right');

  const frames = atlasAction('running-right').frames;
  for (const frame of frames.slice(0, 4)) {
    assert.match(frame, /left arm.*forward.*right arm.*back/i);
  }
  for (const frame of frames.slice(4)) {
    assert.match(frame, /right arm.*forward.*left arm.*back/i);
  }
  assert.match(frames[0]!, /right leg \(the near leg\) reaches forward.*left leg trailing/i);
  assert.match(frames[4]!, /opposite of cell 1.*left leg \(the far leg\) reaches forward.*right leg trailing/i);
  assert.match(frames[7]!, /ready to loop into cell 1/i);

  const leftFrames = atlasAction('running-left').frames;
  for (const frame of leftFrames.slice(0, 4)) {
    assert.match(frame, /right arm.*forward.*left arm.*back/i);
  }
  for (const frame of leftFrames.slice(4)) {
    assert.match(frame, /left arm.*forward.*right arm.*back/i);
  }

  const busy = buildAtlasRowPrompt('running');
  assert.doesNotMatch(busy, /Running stride rule/i);
  assert.doesNotMatch(busy, /Final check before drawing cells 5–8/i);
  assert.match(busy, /not literal running/i);
});

test('跑步前后半程分开生成：第二张以第一张为参考并要求交换腿和手臂', () => {
  const first = buildAtlasRunningHalfPrompt('running-right', 'first');
  assert.match(first, /exactly four photographs arranged in 2 equal-width columns and 2 equal-height rows/i);
  assert.match(first, /whole 3:4 portrait image/i);
  assert.match(first, /only cells 1–4, the first stride/i);
  assert.match(first, /right leg \(the near leg\) leads.*left arm \(the far arm\) forward/i);
  assert.match(first, /Cell 1 \(top row, column 1\)/);
  assert.match(first, /Cell 4 \(bottom row, column 2\)/);
  assert.doesNotMatch(first, /Cell 5 \(/);
  assert.doesNotMatch(first, /Image 2/);

  const second = buildAtlasRunningHalfPrompt('running-right', 'second');
  assert.match(second, /only cells 5–8, the second stride/i);
  assert.match(second, /swap both limbs from the first half/i);
  assert.match(second, /Image 2 is the already-generated first half/i);
  assert.match(second, /swap the leading leg and the forward arm so the left leg leads and the right arm swings forward/i);
  assert.match(second, /Cell 5 \(top row, column 1\)/);
  assert.match(second, /Cell 8 \(bottom row, column 2\)/);
  assert.doesNotMatch(second, /Cell 1 \(/);

  const relay = makeRelay();
  const base = { bytes: Buffer.from('base-bytes'), mime: 'image/png' };
  const firstRequest = buildAtlasRunningHalfRequest('running-right', 'first', base, undefined, relay);
  const firstParams = firstRequest.params as { images: string[]; aspect_ratio: string; resolution: string };
  assert.equal(firstParams.images.length, 1);
  assert.equal(firstParams.aspect_ratio, '3:4');
  assert.equal(firstParams.resolution, '2K');

  const halfImage = { bytes: Buffer.from('first-half-bytes'), mime: 'image/png' };
  const secondRequest = buildAtlasRunningHalfRequest('running-right', 'second', base, halfImage, relay);
  const secondParams = secondRequest.params as { images: string[]; aspect_ratio: string; resolution: string };
  assert.equal(secondParams.images.length, 2);
  assert.equal(secondParams.images[0], firstParams.images[0]);
  assert.equal(secondParams.images[1], `data:image/png;base64,${halfImage.bytes.toString('base64')}`);
  assert.equal(secondParams.aspect_ratio, '3:4');
  assert.throws(
    () => buildAtlasRunningHalfRequest('running-right', 'second', base, undefined, relay),
    /第一半程成品/,
  );
  assert.throws(() => buildAtlasRunningHalfPrompt('running-left', 'first'), /不支持分半生成/);
});

test('动作行重试提示词带上上一轮失败原因并要求加大格内安全边距', () => {
  const prompt = buildAtlasRowPrompt('running-right', {
    retry: 1,
    problems: ['cell 3 shows a duplicated arm', 'cell 6 crosses the cell border'],
  });
  assert.match(prompt, /previous attempt was rejected/i);
  assert.match(prompt, /cell 3 shows a duplicated arm/);
  assert.match(prompt, /cell 6 crosses the cell border/);
  assert.match(prompt, /wider empty green margin around every figure/i);
  assert.match(prompt, /touched or came close to a cell border/i);
});

test('忙碌行重试过滤字面跑步误判，真实缺陷与向右跑要求仍保留', () => {
  const falseRejection = 'The legs remain mostly straight and close together, with no clear alternating running strides or arm swings.';
  assert.deepEqual(retryProblemsForAction('running', [falseRejection]), []);
  const retried = buildAtlasRowPrompt('running', { retry: 1, problems: [falseRejection] });
  assert.doesNotMatch(retried, /no clear alternating running strides or arm swings/i);
  assert.doesNotMatch(retried, /previous attempt was rejected/i);
  assert.match(retried, /not literal running/i);

  const realProblems = buildAtlasRowPrompt('running', {
    retry: 1,
    problems: [falseRejection, 'identity drift in cell 3', 'cell 6 has a duplicated arm'],
  });
  assert.doesNotMatch(realProblems, /no clear alternating running strides or arm swings/i);
  assert.match(realProblems, /identity drift in cell 3/);
  assert.match(realProblems, /cell 6 has a duplicated arm/);

  assert.deepEqual(
    retryProblemsForAction('running', ['the legs are straight and cell 4 has an extra arm']),
    ['the legs are straight and cell 4 has an extra arm'],
  );
  const runRight = buildAtlasRowPrompt('running-right', { retry: 1, problems: [falseRejection] });
  assert.match(runRight, /no clear alternating running strides or arm swings/i);
  const repeatedLeadingLeg = 'running-right cells 1–8 repeat a similar leading-leg pose without a clearly alternating running stride or opposite arm swing.';
  assert.match(
    buildAtlasRowPrompt('running-right', { retry: 1, problems: [repeatedLeadingLeg] }),
    /repeat a similar leading-leg pose without a clearly alternating running stride or opposite arm swing/,
  );
});

test('请求尺寸：底图 2K 2:3，动作行 2K 3:2 且只带底图一张参考', () => {
  const shot = { bytes: Buffer.from('scene-bytes'), mime: 'image/jpeg' };
  const base = buildAtlasBaseRequest(shot, makeRelay(), IDENTITY);
  const baseParams = base.params as { images: string[]; aspect_ratio: string; resolution: string };
  assert.equal(baseParams.images.length, 2);
  assert.equal(baseParams.aspect_ratio, '2:3');
  assert.equal(baseParams.resolution, '2K');

  const row = buildAtlasRowRequest('waving', shot, makeRelay());
  const rowParams = row.params as { images: string[]; aspect_ratio: string; resolution: string };
  assert.equal(rowParams.images.length, 1);
  assert.equal(rowParams.images[0], `data:image/jpeg;base64,${shot.bytes.toString('base64')}`);
  assert.equal(rowParams.aspect_ratio, '3:2');
  assert.equal(rowParams.resolution, '2K');
  assert.match(String(row.prompt), /WAVING/);
});
