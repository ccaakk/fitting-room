import { chromium } from 'playwright';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
const errors = [];
page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(`console: ${message.text()}`);
});

await page.goto('http://127.0.0.1:5174', { waitUntil: 'networkidle' });
await page.waitForSelector('#models .card');
await page.locator('#models .card').first().click();
await page.locator('#garments .card').first().click();

await page.click('#start');
await page.waitForSelector('#error:not([hidden])');
const noKeyError = await page.locator('#error').innerText();
if (!noKeyError.includes('API Key')) throw new Error(`expected API key error, got: ${noKeyError}`);

await page.click('#relay-settings-open');
await page.fill('#relay-settings-key', 'sk-browser-demo-1234');
await page.click('#relay-settings-save');
await page.waitForFunction(() => document.querySelector('#relay-settings-modal')?.hidden === true);

await page.click('#start');
await page.waitForSelector('#result:not([hidden])', { timeout: 10000 });
const meta = await page.locator('#result-meta').innerText();
if (!meta.includes('成功')) throw new Error(`expected success meta, got: ${meta}`);
const resultSrc = await page.locator('#result-img').getAttribute('src');
if (!resultSrc?.startsWith('blob:')) throw new Error(`expected blob result, got: ${resultSrc}`);
if ((await page.locator('.history-item').count()) !== 1) throw new Error('expected one history item');

// 衣柜导入：真实走一遍浏览器端 Canvas 规范化 + 内存文件仓库。
await page.locator('[data-tab="wardrobe"]').click();
await page.click('#wardrobe-import');
await page.selectOption('#import-group', 'tops');
await page.selectOption('#import-subcategory', 'tshirt');
await page.fill('#import-brand', 'UNIQLO');
await page.fill('#import-color', '黑色');
await page.setInputFiles('#import-front', path.join(here, '../public/fixtures/garments/top-tee.jpg'));
await page.click('#import-submit');
await page.waitForSelector('#wardrobe-grid .card', { timeout: 10000 });
const wardrobeText = await page.locator('#wardrobe-grid').innerText();
if (!wardrobeText.includes('UNIQLO')) throw new Error(`wardrobe import failed: ${wardrobeText}`);
const thumb = await page.locator('#wardrobe-grid .card img').first().getAttribute('src');
if (!thumb?.startsWith('blob:')) throw new Error(`expected blob wardrobe image, got: ${thumb}`);

await page.screenshot({ path: path.join(here, '.smoke-mobile.png'), fullPage: true });
console.log(JSON.stringify({ meta: meta.replace(/\s+/g, ' ').trim(), wardrobeText: wardrobeText.replace(/\s+/g, ' ').trim(), errors }, null, 2));
await browser.close();
if (errors.length > 0) process.exitCode = 1;
