import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanCaption, collectStoryboardImages, formatCaptionRecord, captionImage } from '../../src/companion/caption.mjs';

test('cleanCaption strips think blocks and keeps the visible caption', () => {
  assert.equal(cleanCaption('<think>internal reasoning</think>\n甲在窗边抬头看雨。'), '甲在窗边抬头看雨。');
  assert.equal(cleanCaption('第一行\n“甲把钥匙放在桌上”'), '甲把钥匙放在桌上');
  assert.equal(cleanCaption('<think>only thinking</think>'), '');
});

test('collectStoryboardImages pairs each image with the preceding time caption', () => {
  const images = collectStoryboardImages([
    { type: 'text', text: '播放位置 1:00 · 播放中\n1:00–1:10\n1:01 · 甲：“你好”' },
    { type: 'image', data: 'QUJD', mimeType: 'image/jpeg' },
    { type: 'text', text: '1:05 · 甲转身' },
    { type: 'image', data: 'REVG', mimeType: 'image/jpeg' }
  ]);
  assert.equal(images.length, 2);
  assert.equal(images[0].timeLabel, '1:01 · 甲：“你好”');
  assert.equal(images[1].timeLabel, '1:05 · 甲转身');
  assert.equal(images[0].data, 'QUJD');
});

test('formatCaptionRecord renders previous-turn captions', () => {
  const text = formatCaptionRecord([{ timeLabel: '1:01', description: '甲在微笑。' }, { description: '' }]);
  assert.match(text, /此前画面的文字记录/);
  assert.match(text, /1:01 · 甲在微笑。/);
  assert.equal(formatCaptionRecord([]), '');
});

test('captionImage calls the OpenAI-compatible MiniMax vision endpoint', async () => {
  let captured;
  const fetchImpl = async (url, options) => {
    captured = { url: String(url), options, body: JSON.parse(options.body) };
    return {
      ok: true, status: 200,
      async text() {
        return JSON.stringify({ choices: [{ message: { content: '<think>x</think>\n雨夜，甲站在窗边。' } }] });
      }
    };
  };
  const caption = await captionImage({
    baseUrl: 'https://api.minimaxi.com/v1', apiKey: 'k', model: 'MiniMax-M3',
    imageData: 'QUJD', mimeType: 'image/jpeg', fetchImpl
  });
  assert.equal(caption, '雨夜，甲站在窗边。');
  assert.equal(captured.url, 'https://api.minimaxi.com/v1/chat/completions');
  assert.equal(captured.options.headers.authorization, 'Bearer k');
  assert.ok(captured.body.max_tokens >= 300);
  assert.equal(captured.body.messages[0].content[1].image_url.url, 'data:image/jpeg;base64,QUJD');
});
