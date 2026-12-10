import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { readQueries, readCookies, saveCookies, saveToCSV, saveIncompleteQueries } from '../utils/files.js';
import { configureBrowser } from '../utils/browser.js';
import { detectCaptcha } from '../utils/captcha.js';
import { sleep, sleepWithPauseCheck, randomMouseMovement, waitForUserInput, selectMode } from '../utils/helpers.js';
import { isPaused, pauseMessage } from '../utils/hotkeys.js';
import { detectQueryIntentByKeywords } from '../utils/queryIntent.js';
import { takeSerpScreenshot } from '../utils/screenshot.js';
import { saveSerpFeaturesToCSV } from '../utils/serpFeatures.js';
import { expandAiAnswer, takeAiScreenshot, saveAiAnswersToCSV } from '../utils/aiAnswer.js';
import { resolveGoogleGotoLinksInResults } from '../utils/resolveGoogleRedirects.js';
import { determinePageType } from '../utils/pageClassifier.js';
import { createScreenshotsArchive } from '../utils/screenshotArchive.js';

puppeteer.use(StealthPlugin());

// Puppeteer сам сообщает такими сообщениями, что страница/вкладка умерла
// (закрылась вручную, упал процесс рендера, и т.п.) — в этом случае нет
// смысла продолжать работать с тем же объектом page, он больше не рабочий.
function isFatalPageError(error) {
  const msg = error?.message || '';
  return /session closed/i.test(msg)
    || /detached frame/i.test(msg)
    || /target closed/i.test(msg)
    || /page has been closed/i.test(msg);
}

export const MODES = {
  COOKIE: 'cookie',
  INCOGNITO: 'incognito'
};

export default class BaseParser {
  constructor(name, options = {}) {
    this.name = name;
    this.results = [];
    this.incompleteQueries = [];
    this.browser = null;
    this.mode = null;
    this.minResultsThreshold = 10;
    // Скриншот выдачи по каждому запросу — опция, включается по желанию
    this.screenshotsEnabled = !!options.screenshots;
    // Анализ расширенных элементов выдачи (ИИ-обзор, картинки, видео,
    // боковая панель, похожие вопросы) — тоже опция, включается по желанию
    this.serpFeaturesEnabled = !!options.serpFeatures;
    this.serpFeatureRows = [];
    // Раскрытие ИИ-ответа (Обзор от ИИ / Нейро) + скриншот + текст в таблицу
    this.aiAnswerEnabled = !!options.aiAnswer;
    this.aiAnswerRows = [];
    this.screenshotFiles = new Set();
  }

  // Метод для получения конфигурации (переопределяется в наследниках)
  getConfig() {
    throw new Error('getConfig() должен быть реализован в дочернем классе');
  }

  // Метод для поиска (переопределяется в наследниках)
  async searchQuery(page, query) {
    throw new Error('searchQuery() должен быть реализован в дочернем классе');
  }

  // Определение расширенных элементов выдачи для текущей страницы
  // (переопределяется в наследниках — у Yandex и Google разная разметка)
  async detectSerpFeatures(page) {
    throw new Error('detectSerpFeatures() должен быть реализован в дочернем классе');
  }

  // Метод для получения путей к файлам
  getPaths() {
    return {
      queries: './scripts/queries.txt',
      cookies: `./scripts/cookies/${this.name}.json`,
      results: `./results/${this.name}/Таблицы/results_${this.name}.csv`,
      incomplete: `./results/${this.name}/incomplete_queries_${this.name}.txt`,
      intermediateResults: `./results/${this.name}/Таблицы/results_${this.name}_intermediate.csv`,
      intermediateIncomplete: `./results/${this.name}/incomplete_queries_${this.name}_intermediate.txt`,
      screenshots: `./results/${this.name}/screenshots`,
      serpFeatures: `./results/${this.name}/Таблицы/serp_features_${this.name}.csv`,
      aiScreenshots: `./results/${this.name}/ai_screenshots`,
      aiAnswers: `./results/${this.name}/Таблицы/ai_answers_${this.name}.csv`,
      archives: `./archives/${this.name}`
    };
  }

  // Определение типа запроса.
  // Приоритет — явные ключевые слова в тексте самого запроса ("купить",
  // "что такое" и т.п.): это прямой сигнал намерения. Если в запросе таких
  // маркеров нет (или они противоречат друг другу) — запасной вариант:
  // судим по составу выдачи (доле коммерческих страниц среди органики).
  determineQueryType(results, query) {
    const byKeyword = detectQueryIntentByKeywords(query);
    if (byKeyword) return byKeyword;

    const organicResults = results.filter(r => r.query === query && r.type === 'Органика');

    if (organicResults.length === 0) {
      return 'Неопределенный';
    }

    const commercialCount = organicResults.filter(r => r.pageType === 'Коммерческая').length;
    const ratio = commercialCount / organicResults.length;

    if (ratio > 0.4 && ratio <= 0.6) {
      return 'Полукоммерческий';
    } else if (ratio <= 0.4) {
      return 'Информационный';
    } else {
      return 'Коммерческий';
    }
  }

  // Пересчитывает pageType по финальному URL — вызывать ПОСЛЕ распаковки
  // google.com/goto?url=... (determinePageType, вызванный раньше, во время
  // самой экстракции в page.evaluate, видел бы ещё не распакованную ссылку:
  // hostname=google.com, path=/goto — ни один паттерн не подходит, и почти
  // все результаты Google получали бы "Непонятная").
  reclassifyPageTypes(results) {
    for (const result of results) {
      result.pageType = determinePageType(result.url);
    }
  }

  // Добавление типа запроса к результатам
  addQueryTypeToResults(results) {
    const uniqueQueries = [...new Set(results.map(r => r.query))];
    const queryTypeMap = {};
    
    uniqueQueries.forEach(query => {
      queryTypeMap[query] = this.determineQueryType(results, query);
    });
    
    return results.map(result => ({
      ...result,
      queryType: queryTypeMap[result.query],
      searchEngine: this.name
    }));
  }

  // Возвращает рабочую вкладку после ручного закрытия/падения исходной.
  // Пользователь мог уже открыть замену и пройти в ней капчу — сначала ищем
  // такую вкладку в том же браузере и только затем создаём новую.
  async recoverPage(currentPage, cookies, config, { forceReplace = false } = {}) {
    if (!this.browser?.isConnected()) {
      throw new Error('Браузер отключён/закрыт');
    }

    if (!forceReplace && currentPage && !currentPage.isClosed()) {
      return currentPage;
    }

    const openPages = (await this.browser.pages()).filter(
      candidate => candidate !== currentPage && !candidate.isClosed()
    );
    const replacement = [...openPages].reverse().find(candidate => {
      try {
        const url = candidate.url();
        return url && url !== 'about:blank';
      } catch {
        return false;
      }
    }) || openPages[openPages.length - 1] || await this.browser.newPage();

    await configureBrowser(replacement, this.mode === MODES.COOKIE ? cookies : [], config);
    console.log(`[${this.name}] ✓ Подключена живая вкладка браузера`);
    return replacement;
  }

  // Сохранение промежуточных результатов
  async saveIntermediateResults() {
    try {
      const paths = this.getPaths();

      if (this.results.length > 0) {
        await resolveGoogleGotoLinksInResults(this.results);
        this.reclassifyPageTypes(this.results);
        const resultsWithQueryType = this.addQueryTypeToResults(this.results);
        await saveToCSV(resultsWithQueryType, paths.intermediateResults, this.name);
        console.log(`\n💾 [${this.name}] Промежуточные результаты сохранены`);
        console.log(`   Сохранено результатов: ${this.results.length}`);
      }
      
      if (this.incompleteQueries.length > 0) {
        await saveIncompleteQueries(this.incompleteQueries, paths.intermediateIncomplete);
      }

      if (this.serpFeaturesEnabled && this.serpFeatureRows.length > 0) {
        saveSerpFeaturesToCSV(this.serpFeatureRows, paths.serpFeatures);
      }

      if (this.aiAnswerEnabled && this.aiAnswerRows.length > 0) {
        saveAiAnswersToCSV(this.aiAnswerRows, paths.aiAnswers);
      }
    } catch (error) {
      console.error(`[${this.name}] Ошибка при сохранении промежуточных результатов:`, error.message);
    }
  }

  // Главный метод парсинга
  async parse() {
    try {
      console.log(`\n🚀 Инициализация парсера ${this.name.toUpperCase()}...`);

      // Выбор режима работы
      this.mode = await selectMode();

      // Читаем список запросов
      const paths = this.getPaths();
      const queries = await readQueries(paths.queries);
      console.log(`[${this.name}] Загружено ${queries.length} запросов`);

      let cookies = [];
      
      // Читаем куки только в режиме с куками
      if (this.mode === MODES.COOKIE) {
        cookies = await readCookies(paths.cookies);
        console.log(`[${this.name}] Загружено ${cookies.length} куки`);
      } else {
        console.log(`[${this.name}] 🕶️ Режим инкогнито: куки не используются`);
      }

      // Запускаем браузер
      const config = this.getConfig();
      // В параллельном режиме оба окна открывались в одной точке (0,0) и Google
      // полностью перекрывал Yandex — капчу Яндекса было не видно и не пройти.
      // Разводим окна по половинам экрана 1920x1080: Yandex слева, Google справа.
      const windowPosition = this.name === 'google' ? '960,0' : '0,0';
      const launchOptions = {
        headless: false,
        args: [
          '--no-sandbox',
          '--window-size=960,1040',
          `--window-position=${windowPosition}`,
          '--disable-setuid-sandbox',
          '--disable-blink-features=AutomationControlled',
          '--disable-web-security',
          '--disable-features=IsolateOrigins,site-per-process'
        ]
      };

      if (this.mode === MODES.INCOGNITO) {
        launchOptions.args.push('--incognito');
      }

      this.browser = await puppeteer.launch(launchOptions);
      let page = await this.browser.newPage();

      // Настраиваем браузер
      await configureBrowser(page, this.mode === MODES.COOKIE ? cookies : [], config);

      // Парсим каждый запрос
      for (let i = 0; i < queries.length; i++) {
        // Проверяем паузу перед началом обработки запроса
        if (isPaused()) {
          console.log(`\n${pauseMessage()}[${this.name}] Ожидание возобновления...`);
          while (isPaused()) {
            await sleep(100);
          }
        }

        const query = queries[i];
        console.log(`\n${pauseMessage()}[${this.name}] ┌────────────────────────────────────────`);
        console.log(`${pauseMessage()}[${this.name}] │ Обработка запроса ${i + 1}/${queries.length}: "${query}"`);
        console.log(`${pauseMessage()}[${this.name}] └────────────────────────────────────────`);

        try {
          let searchResults = await this.searchQuery(page, query);
          let manualRetries = 0;

          // При повторной капче снова ждём пользователя и повторяем тот же запрос.
          // Завершаем с малым числом результатов только когда капчи больше нет.
          while (searchResults.length < this.minResultsThreshold) {
            const captchaDetected = await detectCaptcha(page);

            if (!captchaDetected && manualRetries > 0) {
              console.warn(`[${this.name}] ⚠️ Результатов по-прежнему недостаточно: ${searchResults.length}`);
              console.log('Капча не обнаружена. Пропускаем запрос и продолжаем...');
              break;
            }

            manualRetries += 1;
            console.warn(`[${this.name}] ⚠️ ВНИМАНИЕ: Найдено только ${searchResults.length} результатов (ожидалось минимум ${this.minResultsThreshold})`);
            if (captchaDetected) {
              console.log(`🔐 Обнаружена капча (ручная попытка ${manualRetries}). Пройдите её в окне браузера`);
            } else {
              console.log('Капча автоматически не обнаружена. Проверьте страницу: возможна блокировка или другой ответ поисковика');
            }

            if (!this.incompleteQueries.includes(query)) {
              this.incompleteQueries.push(query);
            }

            await waitForUserInput(captchaDetected ? 'После прохождения капчи' : 'После проверки страницы');

            // Пользователь мог закрыть исходную вкладку и пройти капчу в новой.
            page = await this.recoverPage(page, cookies, config);

            if (this.mode === MODES.COOKIE) {
              console.log(`[${this.name}] 🍪 Сохранение обновленных куки...`);
              await saveCookies(page, paths.cookies);
            } else {
              console.log(`[${this.name}] 🕶️ Режим инкогнито: куки не сохраняются`);
            }

            console.log(`[${this.name}] Повторная попытка ${manualRetries} для запроса "${query}"...`);
            searchResults = await this.searchQuery(page, query);

            if (searchResults.length >= this.minResultsThreshold) {
              console.log(`[${this.name}] ✓ Успешно получено ${searchResults.length} результатов`);
              const index = this.incompleteQueries.indexOf(query);
              if (index > -1) this.incompleteQueries.splice(index, 1);
            }
          }

          if (searchResults.length >= this.minResultsThreshold && manualRetries === 0) {
            console.log(`${pauseMessage()}[${this.name}] ✓ Найдено ${searchResults.length} результатов`);
          }
          this.results.push(...searchResults);

          // Скриншот текущей выдачи — опционально (this.screenshotsEnabled)
          if (this.screenshotsEnabled) {
            try {
              const shotPath = await takeSerpScreenshot(page, query, paths.screenshots, { engine: this.name });
              this.screenshotFiles.add(shotPath);
              console.log(`${pauseMessage()}[${this.name}] 📸 Скриншот сохранён: ${shotPath}`);
            } catch (shotError) {
              console.warn(`[${this.name}] ⚠️ Не удалось сохранить скриншот: ${shotError.message}`);
            }
          }

          // Анализ расширенных элементов выдачи — опционально (this.serpFeaturesEnabled)
          if (this.serpFeaturesEnabled) {
            try {
              const features = await this.detectSerpFeatures(page);
              this.serpFeatureRows.push({ query, ...features, checkedAt: new Date().toISOString() });
              const found = Object.entries(features).filter(([, v]) => v).map(([k]) => k);
              console.log(`${pauseMessage()}[${this.name}] 🧩 Расширенные элементы: ${found.length ? found.join(', ') : 'нет'}`);
            } catch (featuresError) {
              console.warn(`[${this.name}] ⚠️ Не удалось определить расширенные элементы: ${featuresError.message}`);
            }
          }

          // Раскрытие ИИ-ответа, скриншот и текст — опционально (this.aiAnswerEnabled).
          // Делается ПОСЛЕ обычного скриншота и анализа: раскрытие меняет страницу.
          if (this.aiAnswerEnabled) {
            try {
              const ai = await expandAiAnswer(page, this.name);
              let shotPath = '';
              if (ai.found) {
                shotPath = await takeAiScreenshot(page, query, paths.aiScreenshots, this.name);
                this.screenshotFiles.add(shotPath);
                console.log(`${pauseMessage()}[${this.name}] 🤖 ИИ-ответ раскрыт (${ai.text.length} симв.), скриншот: ${shotPath}`);
              } else {
                console.log(`${pauseMessage()}[${this.name}] 🤖 ИИ-ответ в выдаче не найден`);
              }
              this.aiAnswerRows.push({ query, ...ai, screenshot: shotPath, checkedAt: new Date().toISOString() });
            } catch (aiError) {
              console.warn(`[${this.name}] ⚠️ Не удалось обработать ИИ-ответ: ${aiError.message}`);
            }
          }

          // Случайная задержка между запросами
          const delay = 2000 + Math.random() * 3000;
          console.log(`${pauseMessage()}[${this.name}] ⏱ Пауза ${Math.round(delay / 1000)} сек с имитацией движения мыши...`);
          
          await Promise.all([
            randomMouseMovement(page, delay),
            sleepWithPauseCheck(delay)
          ]);

        } catch (error) {
          console.error(`[${this.name}] ❌ Ошибка при обработке запроса "${query}":`, error.message);
          if (!this.incompleteQueries.includes(query)) {
            this.incompleteQueries.push(query);
          }

          // После закрытия/падения вкладки подключаем открытую пользователем
          // замену (или создаём новую) и повторяем ТЕКУЩИЙ запрос.
          if (isFatalPageError(error) || page.isClosed()) {
            console.warn(`[${this.name}] ⚠️ Вкладка браузера недоступна. Пробую восстановить её и повторить запрос...`);
            try {
              page = await this.recoverPage(page, cookies, config, { forceReplace: true });
              if (this.mode === MODES.COOKIE) {
                await saveCookies(page, paths.cookies);
              }
              i--;
            } catch (recoveryError) {
              const remaining = queries.length - i - 1;
              console.error(`[${this.name}] ❌ Не удалось восстановить браузер: ${recoveryError.message}`);
              console.log(`[${this.name}] ⏹ Останавливаю обработку — браузер недоступен. Оставшихся запросов: ${remaining}`);
              for (let j = i + 1; j < queries.length; j++) {
                if (!this.incompleteQueries.includes(queries[j])) {
                  this.incompleteQueries.push(queries[j]);
                }
              }
              break;
            }
          }
        }
      }

      // Google иногда отдаёт ссылки обёрнутыми в google.com/goto?url=... —
      // распаковываем их ПОСЛЕ основного цикла (простой fetch, без браузера),
      // чтобы не трогать логику сбора данных внутри searchQuery()
      await resolveGoogleGotoLinksInResults(this.results);

      // pageType считался ещё по обёрнутой ссылке (google.com/goto) — теперь,
      // когда URL распакован, пересчитываем его по-настоящему
      this.reclassifyPageTypes(this.results);

      // Сохраняем результаты
      const resultsWithQueryType = this.addQueryTypeToResults(this.results);
      await saveToCSV(resultsWithQueryType, paths.results, this.name);

      // Сохраняем данные о расширенных элементах выдачи, если включено
      if (this.serpFeaturesEnabled && this.serpFeatureRows.length > 0) {
        saveSerpFeaturesToCSV(this.serpFeatureRows, paths.serpFeatures);
        console.log(`[${this.name}] 🧩 Расширенные элементы выдачи сохранены в: ${paths.serpFeatures}`);
      }

      if (this.aiAnswerEnabled && this.aiAnswerRows.length > 0) {
        saveAiAnswersToCSV(this.aiAnswerRows, paths.aiAnswers);
        console.log(`[${this.name}] 🤖 ИИ-ответы сохранены в: ${paths.aiAnswers}`);
      }

      console.log(`\n[${this.name}] ✓ Парсинг завершен! Результаты сохранены в: ${paths.results}`);
      console.log(`  Режим работы: ${this.mode === MODES.COOKIE ? '🍪 С куками' : '🕶️ Инкогнито'}`);
      console.log(`  Всего обработано запросов: ${queries.length}`);
      console.log(`  Всего найдено результатов: ${this.results.length}`);

      // Сохраняем запросы с недостаточными результатами
      if (this.incompleteQueries.length > 0) {
        await saveIncompleteQueries(this.incompleteQueries, paths.incomplete);
      } else {
        console.log(`\n[${this.name}] ✓ Все запросы обработаны успешно!`);
      }

      if (this.screenshotFiles.size > 0) {
        try {
          const archivePath = await createScreenshotsArchive(paths.archives, [...this.screenshotFiles], this.name);
          console.log(`[${this.name}] 📦 Архив скриншотов сохранён: ${archivePath}`);
        } catch (archiveError) {
          console.warn(`[${this.name}] ⚠️ Не удалось создать архив скриншотов: ${archiveError.message}`);
        }
      }

    } catch (error) {
      console.error(`[${this.name}] ❌ Критическая ошибка:`, error);
      
      console.log(`\n[${this.name}] 💾 Сохранение промежуточных результатов из-за ошибки...`);
      await this.saveIntermediateResults();
      
    } finally {
      if (this.browser) {
        await this.browser.close();
      }
    }
  }
}