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
    db.exec(`
        INSERT INTO shifts VALUES
           (11,'-100','2','Тест',1797717600000,1797732000000,70000,5),
           (10,'-100','2','Тест',1797724200000,1797742800000,75000,5),
           (13,'-100','2','Тест',1797742900000,NULL,75000,5),
           (14,'-999','2','Тест',1797743000000,1797744000000,75000,5),
           (15,'2','2','Тест',1797743000000,1797744000000,75000,5);
        INSERT INTO transactions (chat_id,user_id,employee,sale_number,message_id,amount,payment,commission,sale_date,canceled,shift_id) VALUES
           ('-100','2','Тест',1,10,12345,'cash',617,'2026-12-19',0,10),
           ('-100','2','Тест',2,11,20000,'card',1000,'2026-12-20',0,10),
           ('-100','2','Тест',3,12,70000,'card',3500,'2026-12-20',1,10),
           ('-100','2','Тест',1,13,50000,'cash',2500,'2026-12-19',0,11),
           ('-100','2','Тест',1,14,60000,'cash',3000,'2026-12-20',0,13),
           ('-999','2','Тест',1,15,80000,'cash',4000,'2026-12-20',0,14);
    `);
});

after(() => {
    db?.close();
    process.chdir(previousDirectory);
    rmSync(directory, { recursive: true, force: true });
});

async function request({chat = -100, type = 'supergroup', user = 2, senderChat, dmFails = false, button = false} = {}) {
    const replies = [], dms = [];
    const handler = button ? callbacks.get('report:lastshift') : commands.get('lastshift');
    assert.ok(handler, '/lastshift is registered by the entry point');
    await handler({
        chat: {id: chat, type}, from: {id: user}, senderChat,
        reply: async text => replies.push(text), answerCallbackQuery:async()=>{},
        api: {sendMessage: async (id, text) => {
            if (dmFails) throw new Error('DM unavailable');
            dms.push({id, text});
        }}
    });
    return {replies, dms};
}

test('group owner receives last closed shift privately, by closing time not id or sale date', async () => {
    const before = db.prepare('SELECT * FROM transactions ORDER BY id').all();
    const {replies, dms} = await request();
    assert.equal(dms.length, 1);
    assert.equal(dms[0].id, 2);
    assert.match(dms[0].text, /ЗМІНА №10/);
    assert.match(dms[0].text, /Продажів: 2/);
    assert.match(dms[0].text, /Готівка: 123\.45 грн · 1 оплат/);
    assert.match(dms[0].text, /Картка: 200\.00 грн · 1 оплат/);
    assert.match(dms[0].text, /Загальна сума: 323\.45 грн/);
    assert.doesNotMatch(dms[0].text, /До виплати|Ставка|Комісія/);
    assert.doesNotMatch(replies.join(), /323\.45|№10/);
    assert.deepEqual(db.prepare('SELECT * FROM transactions ORDER BY id').all(), before);
});

test('private reports include only shifts from that direct chat and support empty totals', async () => {
    const {replies, dms} = await request({chat: 2, type: 'private'});
    assert.deepEqual(dms, []);
    assert.match(replies[0], /ЗМІНА №15/);
    assert.match(replies[0], /Загальна сума: 0\.00 грн/);
});

test('another user and an anonymous group sender cannot retrieve the report', async () => {
    for (const opts of [{user: 3}, {senderChat: {id: -100}}]) {
        const {replies, dms} = await request(opts);
        assert.deepEqual(dms, []);
        assert.doesNotMatch(replies.join(), /№10|323\.45/);
    }
});

test('no closed shift in this chat gives a message without a report', async () => {
    const {replies, dms} = await request({chat: -555});
    assert.deepEqual(dms, []);
    assert.match(replies[0], /немає доступної закритої зміни/i);
});

test('when Telegram cannot deliver privately, no report is posted to the group', async () => {
    const {replies, dms} = await request({dmFails: true});
    assert.deepEqual(dms, []);
    assert.match(replies[0], /\/start/);
    assert.doesNotMatch(replies[0], /323\.45|№10/);
});

test('last shift menu button preserves command privacy and totals', async()=>{
    assert.deepEqual(await request({button:true}),await request());
});
