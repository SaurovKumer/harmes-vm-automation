// Tests for the Worker with Azure and Telegram mocked out.
// Run with: node --test
import { test } from "node:test";
import assert from "node:assert/strict";

let importCount = 0;

async function loadWorker() {
  // A fresh copy per test, so in-memory state does not leak between tests.
  importCount += 1;
  const mod = await import(`../src/index.js?test=${importCount}`);
  return mod.default;
}

function makeEnv(overrides = {}) {
  return {
    AZURE_TENANT_ID: "tenant",
    AZURE_CLIENT_ID: "client",
    AZURE_CLIENT_SECRET: "secret",
    AZURE_SUBSCRIPTION_ID: "sub",
    RESOURCE_GROUP: "rg",
    VM_NAME: "harmes-vm",
    TELEGRAM_BOT_TOKEN: "bot",
    TELEGRAM_CHAT_ID: "111",
    TELEGRAM_WEBHOOK_SECRET: "hook",
    AZURE_CREDIT_START_DATE: "2026-01-01",
    ...overrides
  };
}

function jsonRes(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

// A fake Azure + Telegram. Options control failures.
function installFakes(opts = {}) {
  const state = {
    power: opts.power || "deallocated",
    tags: { ...(opts.tags || {}) },
    calls: [],
    sent: [],
    loginFails: Boolean(opts.loginFails),
    telegramFailsLeft: opts.telegramFailsLeft || 0,
    costStatus: opts.costStatus || {}
  };

  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    const method = init.method || "GET";
    state.calls.push(`${method} ${url}`);

    if (url.includes("login.microsoftonline.com")) {
      if (state.loginFails) return jsonRes({ error: "invalid_client" }, 401);
      return jsonRes({ access_token: "tok", expires_in: 3600 });
    }

    if (url.includes("api.telegram.org")) {
      if (state.telegramFailsLeft > 0) {
        state.telegramFailsLeft -= 1;
        return jsonRes({ ok: false, description: "fail" }, 500);
      }
      const body = JSON.parse(init.body || "{}");
      if (url.endsWith("/sendMessage")) state.sent.push(body);
      return jsonRes({ ok: true, result: {} });
    }

    if (url.includes("/providers/Microsoft.Resources/tags/default")) {
      if (method === "PATCH") {
        const body = JSON.parse(init.body);
        Object.assign(state.tags, body.properties.tags);
      }
      return jsonRes({ properties: { tags: state.tags } });
    }

    if (url.includes("/instanceView")) {
      return jsonRes({ statuses: [{ code: `PowerState/${state.power}` }] });
    }

    if (url.includes("/start?")) {
      state.power = "running";
      return new Response("", { status: 202 });
    }

    if (url.includes("/deallocate?")) {
      return new Response("", { status: 202 });
    }

    if (url.includes("Microsoft.CostManagement/query")) {
      const isRg = url.includes("/resourceGroups/");
      const status = isRg ? state.costStatus.rg || 200 : state.costStatus.sub || 200;
      if (status !== 200) return jsonRes({ error: { code: String(status) } }, status);
      return jsonRes({
        properties: {
          columns: [{ name: "PreTaxCost" }, { name: "Currency" }],
          rows: [[isRg ? 5 : 20, "USD"]]
        }
      });
    }

    throw new Error(`Unexpected fetch ${method} ${url}`);
  };

  return state;
}

async function runScheduled(worker, env) {
  const pending = [];
  await worker.scheduled({}, env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
}

async function sendUpdate(worker, env, update) {
  const pending = [];
  const res = await worker.fetch(
    new Request("https://w.example/telegram", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": "hook" },
      body: JSON.stringify(update)
    }),
    env,
    { waitUntil: (p) => pending.push(p) }
  );
  await Promise.all(pending);
  return res;
}

function epochNow() {
  return Math.floor(Date.now() / 1000);
}

test("scheduler error sends one Telegram alert, then stays quiet", async () => {
  const worker = await loadWorker();
  const fake = installFakes({ loginFails: true });
  const env = makeEnv();
  const realDate = Date;

  // Pin the clock to the top of the hour so the alert is allowed even
  // though tags cannot be read.
  const fixed = new realDate("2026-12-22T10:00:10Z").getTime();
  globalThis.Date = class extends realDate {
    constructor(...a) { super(...(a.length ? a : [fixed])); }
    static now() { return fixed; }
  };

  try {
    await runScheduled(worker, env);
    await runScheduled(worker, env);
  } finally {
    globalThis.Date = realDate;
  }

  assert.equal(fake.sent.length, 1);
  assert.match(fake.sent[0].text, /scheduler hit an error/);
});

test("scheduler error alert is not repeated within an hour across instances", async () => {
  const fake = installFakes({ power: "running", tags: { LastPowerState: "running" } });
  const env = makeEnv();

  // Make the instanceView call fail while tags still work.
  const baseFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).includes("/instanceView")) return jsonRes({ error: "boom" }, 500);
    return baseFetch(input, init);
  };

  await runScheduled(await loadWorker(), env);
  await runScheduled(await loadWorker(), env); // a fresh instance

  assert.equal(fake.sent.length, 1);
  assert.ok(Number(fake.tags.SchedulerAlertEpoch) > 0);
});

test("warning is retried when the Telegram send fails", async () => {
  const worker = await loadWorker();
  const deadline = epochNow() + 120;
  const fake = installFakes({
    power: "running",
    tags: { LastPowerState: "running", RunUntilEpoch: String(deadline), WarningForEpoch: "0" },
    telegramFailsLeft: 1
  });
  const env = makeEnv();

  await runScheduled(worker, env);
  assert.equal(fake.tags.WarningForEpoch, "0", "not marked as warned after a failed send");

  await runScheduled(worker, env);
  assert.ok(fake.sent.some((m) => /DEALLOCATED in about 5 minutes/.test(m.text)));
  assert.equal(fake.tags.WarningForEpoch, String(deadline));
});

test("VM still running right after a deallocate request is not a manual start", async () => {
  const worker = await loadWorker();
  const fake = installFakes({
    power: "running",
    tags: { LastPowerState: "deallocating", DeallocRequestedEpoch: String(epochNow() - 30) }
  });

  await runScheduled(worker, makeEnv());

  assert.equal(fake.sent.length, 0);
  assert.equal(fake.tags.LastPowerState, "deallocating");
});

test("VM running long after a deallocate request is treated as a manual start", async () => {
  const worker = await loadWorker();
  const fake = installFakes({
    power: "running",
    tags: { LastPowerState: "deallocating", DeallocRequestedEpoch: String(epochNow() - 600) }
  });

  await runScheduled(worker, makeEnv());

  assert.ok(fake.sent.some((m) => /Manual\/external VM ON detected/.test(m.text)));
  assert.equal(fake.tags.LastPowerState, "running");
});

test("safety timer expiry records when deallocation was requested", async () => {
  const worker = await loadWorker();
  const fake = installFakes({
    power: "running",
    tags: { LastPowerState: "running", RunUntilEpoch: String(epochNow() - 5) }
  });

  await runScheduled(worker, makeEnv());

  assert.equal(fake.tags.LastPowerState, "deallocating");
  assert.ok(Number(fake.tags.DeallocRequestedEpoch) > 0);
  assert.ok(fake.calls.some((c) => c.includes("/deallocate?")));
});

test("missing auto-start tags do not start the VM", async () => {
  const worker = await loadWorker();
  const fake = installFakes({ power: "deallocated", tags: {} });

  await runScheduled(worker, makeEnv());

  assert.ok(!fake.calls.some((c) => c.includes("/start?")));
  assert.equal(fake.tags.AutoStartEnabled, undefined);
});

test("configured auto-start still starts the VM", async () => {
  const worker = await loadWorker();
  const fake = installFakes({
    power: "deallocated",
    tags: { AutoStartEnabled: "true", AutoStartTime: "00:00", AutoStartLastDate: "2000-01-01" }
  });

  await runScheduled(worker, makeEnv());

  assert.ok(fake.calls.some((c) => c.includes("/start?")));
  assert.ok(fake.sent.some((m) => /AUTO-START triggered/.test(m.text)));
});

test("/autostart set to the current minute still runs today", async () => {
  const worker = await loadWorker();
  const fake = installFakes();
  const now = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dhaka", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).format(new Date());

  await sendUpdate(worker, makeEnv(), {
    message: { chat: { id: 111 }, from: { id: 111 }, text: `/autostart ${now}` }
  });

  assert.equal(fake.tags.AutoStartTime, now);
  assert.equal(fake.tags.AutoStartLastDate, "pending");
});

test("balance falls back to the resource group only on a permission error", async () => {
  const worker = await loadWorker();
  const fake = installFakes({ costStatus: { sub: 403 } });

  await sendUpdate(worker, makeEnv(), {
    message: { chat: { id: 111 }, from: { id: 111 }, text: "/balance" }
  });

  const text = fake.sent.at(-1).text;
  assert.match(text, /rg/);
  assert.doesNotMatch(text, /could not be read/);
});

test("balance does not fall back on other errors", async () => {
  const worker = await loadWorker();
  const fake = installFakes({ costStatus: { sub: 400 } });

  await sendUpdate(worker, makeEnv(), {
    message: { chat: { id: 111 }, from: { id: 111 }, text: "/balance" }
  });

  assert.match(fake.sent.at(-1).text, /could not be read/);
  assert.ok(!fake.calls.some((c) => c.includes("/resourceGroups/rg/providers/Microsoft.CostManagement")));
});

test("commands from another member of the chat are ignored", async () => {
  const worker = await loadWorker();
  const fake = installFakes();
  const env = makeEnv({ TELEGRAM_CHAT_ID: "-100", TELEGRAM_OWNER_ID: "111" });

  await sendUpdate(worker, env, {
    message: { chat: { id: -100 }, from: { id: 222 }, text: "/startvm" }
  });
  assert.ok(!fake.calls.some((c) => c.includes("/start?")));

  await sendUpdate(worker, env, {
    message: { chat: { id: -100 }, from: { id: 111 }, text: "/startvm" }
  });
  assert.ok(fake.calls.some((c) => c.includes("/start?")));
});

test("owner in a private chat works without extra settings", async () => {
  const worker = await loadWorker();
  const fake = installFakes();

  await sendUpdate(worker, makeEnv(), {
    message: { chat: { id: 111 }, from: { id: 111 }, text: "/startvm" }
  });

  assert.ok(fake.calls.some((c) => c.includes("/start?")));
});

test("webhook without the secret is rejected", async () => {
  const worker = await loadWorker();
  installFakes();
  const res = await worker.fetch(
    new Request("https://w.example/telegram", { method: "POST", body: "{}" }),
    makeEnv(),
    { waitUntil() {} }
  );
  assert.equal(res.status, 401);
});
