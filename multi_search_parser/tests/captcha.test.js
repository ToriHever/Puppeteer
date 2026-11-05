import test from 'node:test';
import assert from 'node:assert/strict';
import { detectCaptcha } from '../utils/captcha.js';

function visibleElement() {
  return {
    getBoundingClientRect: () => ({ width: 300, height: 100 })
  };
}

function hiddenElement() {
  return {
    getBoundingClientRect: () => ({ width: 0, height: 0 })
  };
}

function fakePage({ url = 'https://yandex.ru/search/?text=test', text = '', elements = {} }) {
  return {
    url: () => url,
    evaluate: async (callback, selectors, pattern) => {
      global.document = {
        body: { innerText: text },
        querySelectorAll: (selector) => elements[selector] ?? []
      };
      global.window = {
        getComputedStyle: () => ({ visibility: 'visible', display: 'block' })
      };
      try {
        return await callback(selectors, pattern);
      } finally {
        delete global.document;
        delete global.window;
      }
    }
  };
}

test('detects captcha by URL', async () => {
  assert.equal(await detectCaptcha(fakePage({ url: 'https://yandex.ru/showcaptcha?retpath=test' })), true);
  assert.equal(await detectCaptcha(fakePage({ url: 'https://www.google.com/sorry/index?q=test' })), true);
});

test('detects captcha by visible text', async () => {
  const page = fakePage({ text: 'Подтвердите, что вы не робот' });
  assert.equal(await detectCaptcha(page), true);
});

test('detects a visible captcha widget', async () => {
  const page = fakePage({ elements: { '.g-recaptcha': [visibleElement()] } });
  assert.equal(await detectCaptcha(page), true);
});

test('ignores hidden widgets and ordinary search text', async () => {
  const page = fakePage({
    text: 'Обычная страница поисковой выдачи',
    elements: { 'iframe[src*="captcha" i]': [hiddenElement()] }
  });
  assert.equal(await detectCaptcha(page), false);
});

test('returns false when the page cannot be inspected', async () => {
  assert.equal(await detectCaptcha({ url: () => { throw new Error('Session closed'); } }), false);
});
