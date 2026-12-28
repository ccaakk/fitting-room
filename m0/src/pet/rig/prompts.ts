// 2.5D 骨骼皮肤生图/视觉提示词：固定姿势 rig 底图、表情变体、候选打分与几何锚点。
import { REAL_PHOTO_LINES, composePrompt } from '../../pose-gen.ts';
import { FACE_IDENTITY_SUFFIX, faceIdentitySuffixForExpression } from '../../providers/relay-media.ts';

export function buildRigPlatePrompt(): string {
  return composePrompt([
    'Edit Image 1 into a clean front-facing full-body rig reference plate of the exact same person wearing the exact same outfit.',
    'Keep the person, face, facial features, hairstyle and hair colour, body proportions, outfit, shoes and accessories exactly as in Image 1. Do not change, add, remove, replace or restyle any garment, shoe or accessory; keep every seam, print, colour and fabric detail unchanged.',
    'Pose: stand upright facing the camera straight on, shoulders level. Both arms hang down naturally at the sides and are held slightly away from the torso, hips and skirt, with a clear visible gap of background between each arm/hand and the body. Both hands are relaxed and open beside the thighs; the hands and arms must not touch or overlap the skirt, hips or torso. Legs are straight and close together, both feet fully visible and resting on the floor.',
    'If the outfit has long, wide or flowing sleeves or an open robe, keep the sleeves falling straight down and clearly separated from the torso, hips and skirt; do not let sleeves, sashes or robe panels bridge across to the body, and keep the front of both legs readable.',
    'Framing: show the whole person from the top of the head to the bottom of both shoes, centred horizontally in a vertical 2:3 frame, with a small margin above the head and below the shoes. The subject fills most of the frame height.',
    'Background: plain seamless light neutral grey studio background, one uniform colour from edge to edge, no horizon line, no floor texture, no cast shadows on the background, no props, no furniture, no text, no logo, no watermark.',
    'Expression: neutral and relaxed, lips closed, looking straight into the camera.',
    'Lighting: soft, even, diffused studio lighting with no harsh shadows.',
    ...REAL_PHOTO_LINES,
  ], '', FACE_IDENTITY_SUFFIX);
}

const EXPRESSION_PROMPTS: Record<string, string> = {
  smile: 'a clear, obvious warm closed-mouth smile with noticeably upturned mouth corners and softly curved smiling eyes',
  surprised: 'a clearly surprised expression with distinctly raised eyebrows, noticeably widened eyes and a visible small open mouth',
  happy: 'a bright, clearly happy open-mouth smile showing teeth, with cheerful curved eyes',
  wink: 'a playful, clearly visible wink with one eye fully closed and a noticeable smile',
};

export function buildExpressionPrompt(name: string): string {
  const description = EXPRESSION_PROMPTS[name] ?? name;
  return composePrompt([
    'Edit Image 1. Change ONLY the facial expression to ' + description + '. Make the expression strong and readable even at small size.',
    'Keep everything else exactly the same as Image 1: the exact same person and facial features, head position, head angle, head size and framing, hairstyle and hair colour, body pose, arms, hands, legs, outfit, shoes, accessories, background, lighting, colour grade and camera. Do not move the person, do not move or reshape the head, and do not change any pixel outside the facial features.',
    ...REAL_PHOTO_LINES,
  ], '', faceIdentitySuffixForExpression(1));
}

export const SCORE_PROMPT = `You are selecting the best rig reference plate for a 2.5D desktop-pet skeleton template.
The input image is one AI-generated candidate. It must show a single full-body person facing the camera straight on, with both arms hanging slightly away from the body and hands not overlapping the skirt/torso, whole body head-to-shoes in frame, on a clean plain light-grey studio background, with natural hands/anatomy and faithful clothing details.
Score each category as an integer from 0 to 10 (10 = perfect):
- identityOutfit: outfit details are coherent, complete and not invented/broken (buttons, patterns, hems, shoes).
- fullBody: entire body from top of head to shoes visible, centred and not cropped.
- rigPose: front-facing, shoulders level, arms hanging down with clear visible gap from torso/skirt, hands not touching or overlapping the skirt/body, legs readable; penalise loose sleeves, sashes or robe panels clinging to or bridging into the torso, skirt or legs, and long robes that fully hide the legs.
- cleanBackground: plain uniform light grey background with no props, text, horizon, heavy shadows or clutter.
- anatomy: natural hands/fingers, limbs, face, no distortions or duplicated parts.
Return strict JSON only, with this exact shape:
{"identityOutfit":0,"fullBody":0,"rigPose":0,"cleanBackground":0,"anatomy":0,"problems":["short issue strings"]}`;

export const GEOMETRY_PROMPT = `Analyze this full-body front-facing photo for automatic 2D rig layer extraction. All coordinates are normalized 0..1 relative to image width and height (x from left edge, y from top edge). L means the image-left side (viewer's left), R means image-right side (viewer's right).
Return strict JSON only with exactly this shape:
{
 "garmentType": "dress" | "skirt" | "pants" | "shorts",
 "bodyBox": {"left":0,"top":0,"right":0,"bottom":0},
 "headBox": {"left":0,"top":0,"right":0,"bottom":0},
 "faceBox": {"left":0,"top":0,"right":0,"bottom":0},
 "legsBox": {"left":0,"top":0,"right":0,"bottom":0},
 "eyeLeft": {"x":0,"y":0,"r":0},
 "eyeRight": {"x":0,"y":0,"r":0},
 "neck": [0,0],
 "shoulderL": [0,0], "shoulderR": [0,0],
 "elbowL": [0,0], "elbowR": [0,0],
 "wristL": [0,0], "wristR": [0,0],
 "hipL": [0,0], "hipR": [0,0],
 "waist": [0,0],
 "hemL": [0,0], "hemR": [0,0]
}
Definitions:
- bodyBox: tight box around the whole visible person including hair and shoes.
- headBox: box around the whole head including hair (hair may reach the shoulders).
- faceBox: box around the skin face only, from forehead/hairline to chin, excluding most hair.
- legsBox: box around both visible lower legs/calves below the hem (or below the knees for pants).
- eyeLeft/eyeRight: center of the visible left/right eye (iris/pupil region) and its approximate radius, in normalized coordinates.
- neck: center point where the neck meets the shoulders/head base.
- shoulderL/R: shoulder joint centers at the top of each upper arm.
- elbowL/R, wristL/R: elbow and wrist joint centers along each arm.
- hipL/R: outer hip joints at the widest part of the hips (roughly where the skirt/waist begins).
- waist: center point at the waist seam (top of skirt/dress).
- hemL/R: left and right ends of the garment hem (bottom edge) for dress/skirt; for pants use the bottom of the shirt/hip line.
Estimate coordinates as accurately as you can from pixels; do not return explanation text.`;
