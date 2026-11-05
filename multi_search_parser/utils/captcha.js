const CAPTCHA_URL_PATTERN = /(?:showcaptcha|smartcaptcha|\/sorry\/|captcha)/i;
const CAPTCHA_TEXT_PATTERN = /(?:я не робот|подтвердите, что вы не робот|введите (?:символы|код)|доступ ограничен|unusual traffic|i['’]m not a robot|verify (?:that )?you are human|enter the characters)/i;
const CAPTCHA_SELECTORS = [
  '.CheckboxCaptcha',
  '.SmartCaptcha',
  '.Captcha',
  '#captcha',
  '#recaptcha',
  '.g-recaptcha',
  'iframe[src*="captcha" i]',
  'iframe[src*="recaptcha" i]'
];

export async function detectCaptcha(page) {
  try {
    if (CAPTCHA_URL_PATTERN.test(page.url())) return true;

    return await page.evaluate((selectors, textPatternSource) => {
      const textPattern = new RegExp(textPatternSource, 'i');
      if (textPattern.test(document.body?.innerText ?? '')) return true;

      return selectors.some((selector) => {
        return [...document.querySelectorAll(selector)].some((element) => {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        });
      });
    }, CAPTCHA_SELECTORS, CAPTCHA_TEXT_PATTERN.source);
  } catch {
    return false;
  }
}
