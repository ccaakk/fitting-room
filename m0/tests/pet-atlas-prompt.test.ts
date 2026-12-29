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
  assert.match(buildAtlasRowPrompt('running-right'), /front three-quarter running view toward the viewer's right/i);
  assert.match(buildAtlasRowPrompt('running'), /not literal running, show active task work/i);
  assert.match(buildAtlasRowPrompt('running'), /legs mostly straight and close together/i);
  assert.match(buildAtlasRowPrompt('running'), /expected and acceptable/i);
  assert.match(buildAtlasRowPrompt('review'), /curious and watchful/i);
  assert.match(buildAtlasRowPrompt('failed'), /disappointed, sad and tired/i);
});

test('跑步行单张八格要求正面三四分朝向、统一镜头比例、紧凑步幅并交替领先腿与对侧摆臂', () => {
  const right = buildAtlasRowPrompt('running-right');
  assert.match(right, /exactly eight photographs arranged in 4 equal-width columns and 2 equal-height rows/i);
  assert.match(right, /front three-quarter running view toward the viewer's right/i);
  assert.match(right, /chest and the front of the torso are partly visible to the camera/i);
  assert.match(right, /not a back view and not a flat side profile/i);
  assert.doesNotMatch(right, /turned away from the camera/i);
  assert.doesNotMatch(right, /both arms[^.]*clearly visible/i);
  assert.doesNotMatch(right, /Both arms must stay visible/i);
  assert.match(right, /same viewing angle, camera distance, figure size and foot line from cell 1 to cell 8/i);
  assert.match(right, /do not zoom, reframe or change angle/i);
  assert.match(right, /short compact bent-knee steps/i);
  assert.match(right, /no extended lunges/i);
  assert.match(right, /draw the eight cells strictly A, B, A, B, A, B, A, B/i);
  assert.match(right, /Pose A has the right leg bent forward with the left arm forward and the right arm back/i);
  assert.match(right, /pose B is the exact opposite, with the left leg bent forward, the right arm swinging forward across the front of the torso, and the left arm pulled back behind the hip — the left arm must not stay forward/i);
  assert.match(right, /short and compact with bent knees and both feet under the hips — no extended lunges/i);
  assert.match(right, /Never draw two consecutive cells with the same pose/i);
  assert.match(right, /the trailing left arm may be partly hidden by the body and must never be brought forward to keep it visible/i);
  assert.match(right, /Both hands must never be in front of the torso at the same time/i);
  assert.match(right, /In every cell the two hands must never both be in front of the torso/i);
  assert.match(right, /on every B cell the trailing arm must stay behind the hip/i);
  assert.match(right, /must never be moved forward to keep it visible/i);
  assert.match(right, /Redraw any cell that faces the camera straight on, turns its back to the camera/i);
  assert.match(right, /Cell 1 and cell 2 must show opposite legs and opposite arms/i);
  assert.match(right, /no green rim light, glow, reflection, spill or bright green fringe/i);
  assert.match(right, /shoe soles, heels, hair, hands and clothing edges clean and free of green pixels/i);
  assert.doesNotMatch(right, /same direction/i);
  assert.equal(atlasAction('running-left').mirrorOf, 'running-right');

  const frames = atlasAction('running-right').frames;
  for (const frame of frames) assert.match(frame, /short compact/i);
  for (let index = 0; index < frames.length; index += 2) {
    assert.match(frames[index]!, /Pose A/i);
    assert.match(frames[index]!, /right leg bent/i);
    assert.match(frames[index]!, /left arm forward, right arm back/i);
  }
  for (let index = 1; index < frames.length; index += 2) {
    assert.match(frames[index]!, /Pose B/i);
    assert.match(frames[index]!, /left leg bent/i);
    assert.match(frames[index]!, /right arm.*forward.*left arm.*back/i);
    assert.match(frames[index]!, /partly hidden by the body is fine/i);
  }
  assert.match(frames[0]!, /front three-quarter running view toward the viewer's right/i);
  assert.match(frames[1]!, /same front three-quarter view/i);
  assert.match(frames[7]!, /ready to loop/i);

  const leftFrames = atlasAction('running-left').frames;
  for (let index = 0; index < leftFrames.length; index += 2) {
    assert.match(leftFrames[index]!, /Pose A/i);
    assert.match(leftFrames[index]!, /left leg bent/i);
    assert.match(leftFrames[index]!, /right arm forward, left arm back/i);
  }
  for (let index = 1; index < leftFrames.length; index += 2) {
    assert.match(leftFrames[index]!, /Pose B/i);
    assert.match(leftFrames[index]!, /right leg bent/i);
    assert.match(leftFrames[index]!, /left arm.*forward.*right arm.*back/i);
  }

  const busy = buildAtlasRowPrompt('running');
  assert.doesNotMatch(busy, /Running profile rule/i);
  assert.doesNotMatch(busy, /Final check before finishing/i);
  assert.doesNotMatch(busy, /three-quarter running view/i);
  assert.match(busy, /not literal running/i);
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
