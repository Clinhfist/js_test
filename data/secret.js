(async function autoScanUniversal() {
  const BATCH = 4;
  const BATCH2 = 1;

  const grid = Ext.ComponentQuery.query('gridpanel').find(g => /BarcodesToScan$/.test(g.id) && g.isVisible(true))
            || Ext.ComponentQuery.query('gridpanel').find(g => /BarcodesToScan$/.test(g.id));
  if (!grid) return console.log('❌ Грід BarcodesToScan не знайдено');

  const fid = grid.id.replace(/BarcodesToScan$/, '');
  const st = grid.getStore();

  const dayIn = parseInt(prompt('Число (наприклад 11):'), 10);
  const tm = (prompt('Граничний час (ГГ:ХХ), наприклад 11:40:') || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!dayIn || !tm) return console.log('❌ Невірне число або час');
  const limit = +tm[1] * 60 + +tm[2];

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  const select = () => {
    const out = [];
    for (const r of st.getRange()) {
      const m = (r.data.DepartureTime || '').match(/^(\d{2})[.-]\d{2}[.-]\d{4}\s+(\d{2}):(\d{2})/);
      if (!m || +m[1] !== dayIn || (+m[2] * 60 + +m[3]) > limit) continue;

      const rawBarcode = r.data.Barcode;
      if (rawBarcode) {
        const clean = rawBarcode.split('(')[0].trim();
        if (clean.length >= 8 && /^\d+$/.test(clean)) {
          out.push(clean);
        }
      }
    }
    return [...new Set(out)];
  };

  const decodeInfo = raw => {
    const m = raw.match(/setValue\("([^"]*)"\)/);
    if (!m) return '';
    try {
      return JSON.parse(`"${m[1].replace(/"/g, '\\"')}"`);
    } catch {
      return m[1];
    }
  };

  // Збираємо базові поля сесії з будь-якого запиту з SID
  let baseSessionParams = window._baseSessionParams || null;

  const sessionHandler = (conn, opts) => {
    if (opts?.params?.SID) {
      const copy = { ...opts.params };
      delete copy._pldata;
      delete copy.text;
      baseSessionParams = { ...(baseSessionParams || {}), ...copy };
      window._baseSessionParams = baseSessionParams;
    }
  };

  // Знімаємо слухач попереднього запуску (якщо скрипт запускали без перезавантаження сторінки)
  if (window._scanSessionHandler) {
    Ext.Ajax.un('beforerequest', window._scanSessionHandler);
  }
  window._scanSessionHandler = sessionHandler;
  Ext.Ajax.on('beforerequest', sessionHandler);

  const cleanup = () => {
    Ext.Ajax.un('beforerequest', sessionHandler);
    if (window._scanSessionHandler === sessionHandler) delete window._scanSessionHandler;
  };

  function findScanCmp() {
    const allFields = Ext.ComponentQuery.query('textfield, triggerfield, combo') || [];
    return allFields.find(c =>
      c.isVisible && c.isVisible(true) && !c.disabled && !c.readOnly &&
      (c.name === 'ScannedBarcode' || /barcode|scan/i.test(c.name || '') || /відсканований/i.test(c.fieldLabel || ''))
    ) || null;
  }

  async function triggerScanField(val) {
    const cmp = findScanCmp();
    const inputEl = cmp?.inputEl?.dom
      || Array.from(document.querySelectorAll('input[name="ScannedBarcode"]')).find(el => el.offsetParent !== null);
    if (!inputEl) return false;

    inputEl.focus();
    if (cmp?.setValue) {
      cmp.setValue(val + ' ');
      cmp.fireEvent?.('change', cmp, val + ' ', '');
      await sleep(30);
      cmp.setValue(val);
      cmp.fireEvent?.('change', cmp, val, val + ' ');
    } else {
      inputEl.value = val + ' ';
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(30);
      inputEl.value = val;
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    }

    await sleep(40);
    const keyOpts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true };
    inputEl.dispatchEvent(new KeyboardEvent('keydown', keyOpts));
    inputEl.dispatchEvent(new KeyboardEvent('keypress', keyOpts));
    inputEl.dispatchEvent(new KeyboardEvent('keyup', keyOpts));
    cmp?.fireEvent?.('specialkey', cmp, {
      getKey: () => 13,
      isSpecialKey: () => true,
      stopEvent: () => {}
    });
    return true;
  }

  function waitForManualScan(timeoutMs = 60000) {
    console.log('⏳ Ручний fallback: відскануйте 1 будь-який ШК вручну (сканером або з клавіатури)...');
    return new Promise((res, rej) => {
      const h = (c, o) => {
        if (!o.params || !o.params.SID) return;
        const ev = o.params.event || '';
        if (!ev || ev === 'RefreshBarcodesForScan') return;

        let barcodeKey = null;
        let hasTrailingSpace = false;
        for (const [k, v] of Object.entries(o.params)) {
          if (['SID', 'id', 'event', 'source', 'MdmId', '_pldata'].includes(k)) continue;
          const str = String(v ?? '');
          if (/^\d{8,}\s*$/.test(str)) {
            barcodeKey = k;
            hasTrailingSpace = str.endsWith(' ');
            break;
          }
        }
        if (!barcodeKey) return;

        Ext.Ajax.un('beforerequest', h);
        const t = { ...o.params };
        delete t._pldata;
        res({ tpl: t, barcodeKey, hasTrailingSpace, source: 'manual' });
      };

      Ext.Ajax.on('beforerequest', h);
      setTimeout(() => {
        Ext.Ajax.un('beforerequest', h);
        rej(new Error('Час очікування ручного скану вийшов'));
      }, timeoutMs);
    });
  }

  async function resolveTemplate(sampleCode) {
    // 1. Готовий кеш шаблону в цій сесії
    if (window._scanTpl?.tpl?.SID && window._scanTpl.tpl.id === fid) {
      if (baseSessionParams?.SID && baseSessionParams.SID !== window._scanTpl.tpl.SID) {
        window._scanTpl.tpl.SID = baseSessionParams.SID; // SID оновився без перезавантаження
      }
      return { ...window._scanTpl, source: 'cache' };
    }

    // 2. Пробуємо зловити ScannedBarcodeTextChange автоматично після тригера поля
    const autoScanCaptured = await new Promise(async res => {
      let done = false;
      const h = (c, o) => {
        if (done || !o.params || o.params.event !== 'ScannedBarcodeTextChange') return;
        done = true;
        Ext.Ajax.un('beforerequest', h);
        const t = { ...o.params };
        delete t._pldata;
        const barcodeKey = 'text' in t ? 'text' : (Object.keys(t).find(k => /^\d{8,}\s*$/.test(String(t[k] ?? ''))) || 'text');
        const hasTrailingSpace = String(t[barcodeKey] ?? '').endsWith(' ') || true;
        res({ tpl: t, barcodeKey, hasTrailingSpace, source: 'auto-event' });
      };
      Ext.Ajax.on('beforerequest', h);
      await triggerScanField(sampleCode);
      setTimeout(() => {
        if (!done) {
          done = true;
          Ext.Ajax.un('beforerequest', h);
          res(null);
        }
      }, 1500);
    });
    if (autoScanCaptured) return autoScanCaptured;

    // 3. Якщо є SID з інших AJAX-запитів (наприклад RefreshBarcodesForScan) — збираємо шаблон автоматично
    if (baseSessionParams?.SID) {
      return {
        tpl: {
          ...baseSessionParams,
          id: fid || baseSessionParams.id,
          event: 'ScannedBarcodeTextChange'
        },
        barcodeKey: 'text',
        hasTrailingSpace: true,
        source: 'auto-session'
      };
    }

    // 4. Fallback на ручне сканування
    return await waitForManualScan(60000).catch(e => {
      console.log('❌', e.message);
      return null;
    });
  }

  async function main() {
    const initialList = select();
    if (!initialList.length) {
      const sample = st.getRange()[0]?.data;
      console.log(`⚠️ Немає ШК за ${dayIn} числа до ${tm[0]}`);
      if (sample) {
        console.log('🔎 Приклад 1-го запису Store:', {
          keys: Object.keys(sample),
          DepartureTime: sample.DepartureTime,
          Barcode: sample.Barcode
        });
      } else {
        console.log('🔎 Store порожній (0 записів)');
      }
      return;
    }
    console.log(`🔎 Знайдено ШК за умовою: ${initialList.length}`);

    let captured = await resolveTemplate(initialList[0]);
    if (!captured) return;

    let tpl = { ...captured.tpl, id: captured.tpl.id || fid };
    let { barcodeKey, hasTrailingSpace } = captured;
    window._scanTpl = { tpl, barcodeKey, hasTrailingSpace };
    console.log(`✅ Шаблон готовий (${captured.source}): event="${tpl.event}", поле="${barcodeKey}", id="${tpl.id}"`);

    await sleep(500);

    const send = text => new Promise(r => Ext.Ajax.request({
      url: 'index.php',
      method: 'POST',
      params: { ...tpl, [barcodeKey]: hasTrailingSpace ? (text + ' ') : text },
      callback: (o, ok, resp) => r({ ok, status: resp?.status, raw: resp?.responseText || '' })
    }));

    const apply = raw => { try { (0, eval)(raw); } catch (e) {} };
    const isErr = raw => /Bad request|logout|login/i.test(raw) && !/InformationField/.test(raw);

    let halt = null;
    let loggedSample = false;

    const pool = async (items, n, fn) => {
      let i = 0;
      await Promise.all(Array.from({ length: n }, async () => {
        while (i < items.length && !halt) {
          if (window._stop) { halt = 'Зупинено вручну'; return; }
          await fn(items[i++]);
        }
      }));
    };

    window._stop = false;
    let badges = 0;

    // --- ЕТАП 1 ---
    let list = select();
    const count1 = list.length;
    console.log(`[1] Залишилось до сканування: ${count1}, паралельно: ${BATCH}`);

    const t1Start = performance.now();
    await pool(list, BATCH, async code => {
      let res = await send(code); // let, бо нижче res може бути перепризначено
      if (!loggedSample) {
        loggedSample = true;
        const info = decodeInfo(res.raw);
        console.log('📥 Приклад відповіді:', res.status, info ? `[${info}]` : res.raw.slice(0, 200));

        // Якщо автошаблон отримав відмову/помилку — пробуємо один раз перейти на ручний fallback
        if (captured.source !== 'manual' && (!res.ok || isErr(res.raw) || /невірн|сесі|sid|помилка запиту/i.test(info))) {
          console.log('⚠️ Автошаблон не прийнято сервером, перемикаємось на ручний перехоп...');
          delete window._scanTpl;
          const manual = await waitForManualScan(60000).catch(() => null);
          if (manual) {
            tpl = { ...manual.tpl, id: manual.tpl.id || fid };
            barcodeKey = manual.barcodeKey;
            hasTrailingSpace = manual.hasTrailingSpace;
            captured = manual;
            window._scanTpl = { tpl, barcodeKey, hasTrailingSpace };
            res = await send(code);
          }
        }
      }

      if (!res.ok || isErr(res.raw)) {
        halt = `Помилка сервера (${res.status}) на ${code}`;
        return;
      }
      apply(res.raw);
    });
    const t1End = performance.now();

    if (halt) {
      const sec1 = Math.max((t1End - t1Start) / 1000, 0.001);
      return console.log(`❌ ${halt}\n[Етап 1] Час: ${sec1.toFixed(1)} с`);
    }

    // --- ЕТАП 2 (з бейджем) ---
    await sleep(400);
    list = select();
    console.log(`[2] Залишилось (потрібен бейдж): ${list.length}`);
    let t2Start = 0, t2End = 0, count2 = 0;

    if (list.length) {
      count2 = list.length;
      const badge = prompt('Код бейджа (10 цифр):');
      if (!badge || badge.length !== 10) return console.log('❌ Бейдж не введено');

      t2Start = performance.now();
      await pool(list, BATCH2, async code => {
        let res = await send(code);
        if (!res.ok || isErr(res.raw)) { halt = `Помилка сервера на ${code}`; return; }
        apply(res.raw);
        await sleep(80);

        res = await send(badge);
        apply(res.raw);
        await sleep(80);
        badges++;
      });
      t2End = performance.now();

      // Перевірка halt після етапу 2
      if (halt) {
        const sec2 = Math.max((t2End - t2Start) / 1000, 0.001);
        return console.log(`❌ ${halt}\n[Етап 2] Час: ${sec2.toFixed(1)} с, оброблено з бейджем: ${badges}`);
      }
    }

    await sleep(500);
    const leftFinal = select().length;
    const sec1 = Math.max((t1End - t1Start) / 1000, 0.001);
    const sec2 = count2 > 0 ? Math.max((t2End - t2Start) / 1000, 0.001) : 0;

    console.log(
      `✅ Готово\n` +
      `🔸 Етап 1: ${count1} ШК за ${sec1.toFixed(1)} с (${(count1 / sec1).toFixed(2)} ШК/с)\n` +
      `🔸 Етап 2: ${count2} пар за ${sec2.toFixed(1)} с\n` +
      `📦 Залишилось у гріді: ${leftFinal} (з бейджем: ${badges})`
    );
  }

  try {
    await main();
  } finally {
    cleanup(); // знімаємо слухач при будь-якому виході
  }
})();
