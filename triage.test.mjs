import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { createApp } from "./server.mjs";

let server, url;
before(async () => {
  server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise(resolve => server.close(resolve)));

async function post(body) {
  const response = await fetch(`${url}/api/triage`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body,
  });
  return { status: response.status, body: await response.json() };
}

test("invalid input returns 400, including malformed JSON and null", async () => {
  for (const body of ["{", "", "null", "[]", "{}", '{"text":42}', '{"text":null}', '{"text":"  \\n "}']) {
    assert.deepEqual(await post(body), { status: 400, body: { status: "invalid_input" } });
  }
});

test("valid requests produce only the ready contract", async () => {
  for (const [text, topic] of [["доставка", "delivery"], ["цена", "pricing"], ["вопрос", "other"]]) {
    assert.deepEqual(await post(JSON.stringify({ text })), {
      status: 200,
      body: { status: "ready", topic, draft: "Спасибо за обращение. Уточним детали заявки." },
    });
  }
});

for (const marker of ["timeout", "error", "bad-json", "bad-topic", "empty-draft"]) {
  test(`${marker}: safe manual review, no draft`, async () => {
    const start = performance.now();
    assert.deepEqual(await post(JSON.stringify({ text: `[${marker}]` })), {
      status: 200, body: { status: "manual_review", topic: null, draft: null },
    });
    // Generous scheduling margin, but much less than the mock's 1200 ms delay.
    if (marker === "timeout") assert.ok(performance.now() - start < 1000);
  });
}

const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
function page(fetchImpl) {
  let submit;
  const result = { textContent: "" };
  const message = { value: "заявка" };
  const elements = {
    form: { addEventListener: (_, handler) => { submit = handler; } },
    "#result": result, "#message": message,
  };
  runInNewContext(script, {
    document: { querySelector: selector => elements[selector] },
    fetch: fetchImpl, AbortController, setTimeout, clearTimeout,
  });
  return { result, message, submit: () => submit({ preventDefault() {} }) };
}
const reply = data => ({ ok: true, status: 200, json: async () => data });
const ready = draft => reply({ status: "ready", topic: "other", draft });

test("page clears previous draft for every provider failure via real API", async () => {
  const ui = page((path, options) => fetch(url + path, options));
  for (const marker of ["timeout", "error", "bad-json", "bad-topic", "empty-draft"]) {
    ui.message.value = "доставка";
    await ui.submit();
    assert.match(ui.result.textContent, /Черновик ответа/);
    ui.message.value = `[${marker}]`;
    await ui.submit();
    assert.match(ui.result.textContent, /Нужен ручной разбор/);
    assert.doesNotMatch(ui.result.textContent, /Спасибо за обращение/);
    assert.equal(ui.message.value, `[${marker}]`);
  }
});

test("empty input clears old draft and sends no request", async () => {
  const ui = page(() => { throw new Error("must not call fetch"); });
  ui.result.textContent = "old draft";
  ui.message.value = "   ";
  await ui.submit();
  assert.equal(ui.result.textContent, "Введите текст заявки.");
});

test("network error and broken API JSON fall back to manual review", async () => {
  for (const fetchImpl of [async () => { throw new Error("offline"); }, async () => ({ json: async () => { throw new Error("bad json"); } })]) {
    const ui = page(fetchImpl);
    ui.result.textContent = "old draft";
    await ui.submit();
    assert.match(ui.result.textContent, /Нужен ручной разбор/);
    assert.doesNotMatch(ui.result.textContent, /old draft/);
  }
});

test("late success or failure cannot replace the latest result", async () => {
  for (const fail of [false, true]) {
    const pending = [];
    // Deliberately ignore AbortSignal to test the ID guard independently.
    const ui = page(() => new Promise((resolve, reject) => pending.push({ resolve, reject })));
    const first = ui.submit();
    const second = ui.submit();
    pending[1].resolve(ready("new draft"));
    await second;
    if (fail) pending[0].reject(new Error("late error"));
    else pending[0].resolve(ready("old draft"));
    await first;
    assert.match(ui.result.textContent, /new draft/);
    assert.doesNotMatch(ui.result.textContent, /old draft|Нужен ручной разбор/);
  }
});
