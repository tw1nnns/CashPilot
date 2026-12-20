import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";

const commands = new Map();
const callbacks = new Map();
const previousDirectory = process.cwd();
const directory = mkdtempSync(join(tmpdir(), "cashpilot-test-"));
let db;

before(async () => {
    process.chdir(directory);
    globalThis.cashPilotTestHandlers = { commands, callbacks };
    const telegramStub = 'data:text/javascript,' + encodeURIComponent(
        'export class Bot {' +
        'command(names,fn){for(const name of [names].flat()) globalThis.cashPilotTestHandlers.commands.set(name,fn)}' +
        'callbackQuery(names,fn){for(const name of [names].flat()) globalThis.cashPilotTestHandlers.callbacks.set(name,fn)}' +
        'on(){} use(){} catch(){} start(){} } export class InlineKeyboard {}'
    );
    // Load the real entry point and migrations, with no token or Telegram calls.
    const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
            if (specifier === "grammy") return { url: telegramStub, shortCircuit: true };
            if (specifier === "dotenv/config") return { url: "data:text/javascript,export%20%7B%7D", shortCircuit: true };
            return nextResolve(specifier, context);
        }
    });
    try { await import("../src/index.js"); }
    finally { hooks.deregister(); delete globalThis.cashPilotTestHandlers; }
    db = new DatabaseSync(join(directory, "data", "cashpilot.sqlite"));
    db.exec(
        "INSERT INTO shifts VALUES (1,'-100','1','Тест 1',1,2,70000,5)," +
        "(2,'-100','2','Тест 2',3,NULL,75000,5),(3,'-999','3','Тест 3',4,NULL,75000,5);" +
        "INSERT INTO transactions (chat_id,user_id,employee,sale_number,message_id,amount,payment,commission,sale_date,canceled,shift_id) VALUES " +
        "('-100','1','Тест 1',1,10,90000,'cash',4500,'2026-12-20',0,1)," +
        "('-100','2','Тест 2',1,11,12345,'cash',617,'2026-12-19',0,2)," +
        "('-100','2','Тест 2',2,12,20000,'card',1000,'2026-12-20',0,2)," +
        "('-100','2','Тест 2',3,13,70000,'card',3500,'2026-12-20',1,2)," +
        "('-999','3','Тест 3',1,14,50000,'cash',2500,'2026-12-20',0,3);"
    );
});

after(() => {
    db?.close();
    process.chdir(previousDirectory);
    rmSync(directory, { recursive: true, force: true });
});

async function receive(registry, chatId) {
    const responses = [];
    let acknowledged = false;
    await registry.get("report")({
        chat: { id: chatId, type: "supergroup" }, from: { id: 2 },
        reply: async text => responses.push(text),
        answerCallbackQuery: async () => { acknowledged = true; }
    });
    assert.equal(responses.length, 1);
    assert.equal(acknowledged, registry === callbacks);
    return responses[0];
}

test("menu report totals only the active shift, even across midnight", async () => {
    const report = await receive(callbacks, -100);
    assert.match(report, /Продажів: 2/);
    assert.match(report, /Готівка: 123\.45 грн · 1 оплат/);
    assert.match(report, /Картка: 200\.00 грн · 1 оплат/);
    assert.match(report, /Загальна сума: 323\.45 грн/);
    assert.doesNotMatch(report, /Комісія|Ставка|До виплати/);
});

test("/report matches the general report button", async () => {
    assert.equal(await receive(commands, -100), await receive(callbacks, -100));
});

test("when no shift is open neither entry point falls back to daily totals", async () => {
    for (const registry of [commands, callbacks]) {
        assert.equal(await receive(registry, -444), "Активної зміни немає.");
    }
});

test("payment corrections move the count and amount together", async () => {
    db.prepare("UPDATE transactions SET payment='cash' WHERE chat_id='-100' AND message_id=12").run();
    try {
        const report = await receive(commands,-100);
        assert.match(report,/Готівка: 323\.45 грн · 2 оплат/);
        assert.match(report,/Картка: 0\.00 грн · 0 оплат/);
    } finally { db.prepare("UPDATE transactions SET payment='card' WHERE chat_id='-100' AND message_id=12").run(); }
});
