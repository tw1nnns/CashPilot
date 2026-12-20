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
        INSERT INTO shifts VALUES (1,'-100','2','Тест',1,2,75000,5),
                                  (2,'-100','2','Тест',3,NULL,75000,5),
                                  (3,'-200','2','Тест',4,NULL,75000,5);
        INSERT INTO transactions (chat_id,user_id,employee,sale_number,message_id,amount,payment,commission,sale_date,canceled,shift_id) VALUES
          ('-100','2','Тест',1,7,10000,'cash',500,'2026-12-20',0,1),
          ('-100','2','Тест',2,8,10125,'card',506,'2026-12-20',0,1),
          ('-100','2','Тест',1,9,20250,'card',1013,'2026-12-20',0,2),
          ('-100','2','Тест',2,10,54321,'card',2716,'2026-12-20',1,2),
          ('-100','3','Тест',3,11,45678,'card',2284,'2026-12-20',0,2),
          ('-200','2','Тест',1,12,66666,'card',3333,'2026-12-20',0,3),
          ('-100','2','Тест',4,13,30300,'card',1515,'2026-12-21',0,2);
    `);
});

after(() => {
    db?.close();
    process.chdir(previousDirectory);
    rmSync(directory, { recursive: true, force: true });
});

async function report({user=2, chat=-100, type='supergroup', fail=false, senderChat, button=false}={}) {
    const replies=[], privateMessages=[];
    const handler=button?callbacks.get('report:day'):commands.get('day');
    assert.ok(handler, '/day registered in the real entry point');
    await handler({
        chat:{id:chat,type}, from:{id:user},senderChat,
        reply:async text=>replies.push(text), answerCallbackQuery:async()=>{},
        api:{sendMessage:async (id,text)=>{
            if(fail) throw new Error('DM blocked');
            privateMessages.push({id,text});
        }},
    });
    return {replies,privateMessages};
}

test('day report uses Kyiv midnight, only own sales in this chat, from all shifts of that day', async t=>{
    const now=t.mock.method(Date,'now',()=>Date.parse('2026-12-20T21:59:59Z'));
    const before=db.prepare('SELECT * FROM transactions ORDER BY id').all();
    const day=await report();
    assert.equal(day.privateMessages.length,1);
    assert.equal(day.privateMessages[0].id,2);
    assert.match(day.privateMessages[0].text,/20\.12\.2026/);
    assert.match(day.privateMessages[0].text,/Картка: 2 · 303\.75 грн/);
    assert.match(day.privateMessages[0].text,/Готівка: 1 · 100\.00 грн/);
    assert.doesNotMatch(day.privateMessages[0].text,/Зарплата|Ставка|Комісія/);
    assert.doesNotMatch(day.replies.join(),/303\.75|100\.00/);
    now.mock.mockImplementation(()=>Date.parse('2026-12-20T22:00:00Z'));
    const next=await report();
    assert.match(next.privateMessages[0].text,/21\.12\.2026/);
    assert.match(next.privateMessages[0].text,/Картка: 1 · 303\.00 грн/);
    assert.match(next.privateMessages[0].text,/Готівка: 0 · 0\.00 грн/);
    assert.deepEqual(db.prepare('SELECT * FROM transactions ORDER BY id').all(),before);
});

test('private chat does not aggregate group sales and shows zeros if empty', async t=>{
    t.mock.method(Date,'now',()=>Date.parse('2026-12-20T21:59:59Z'));
    const r=await report({chat:2,type:'private'});
    assert.deepEqual(r.privateMessages,[]);
    assert.match(r.replies[0],/Картка: 0 · 0\.00 грн/);
});

test('anonymous requests and failed private delivery never disclose financial data to a group', async t=>{
    t.mock.method(Date,'now',()=>Date.parse('2026-12-20T21:59:59Z'));
    for(const opts of [{fail:true},{senderChat:{id:-100}}]){
        const r=await report(opts);
        assert.deepEqual(r.privateMessages,[]);
        assert.doesNotMatch(r.replies.join(),/303\.75|100\.00/);
        if(opts.fail) assert.match(r.replies[0],/\/start/);
    }
});

test('a corrected payment is counted once under its current method', async t=>{
    t.mock.method(Date,'now',()=>Date.parse('2026-12-20T21:59:59Z'));
    db.exec("UPDATE transactions SET payment='cash' WHERE chat_id='-100' AND message_id=8");
    t.after(()=>db.exec("UPDATE transactions SET payment='card' WHERE chat_id='-100' AND message_id=8"));
    const r=await report();
    assert.match(r.privateMessages[0].text,/Картка: 1 · 202\.50 грн/);
    assert.match(r.privateMessages[0].text,/Готівка: 2 · 201\.25 грн/);
});

test('day menu button has the same private result as the command', async t=>{
    t.mock.method(Date,'now',()=>Date.parse('2026-12-20T21:59:59Z'));
    assert.deepEqual(await report({button:true}),await report());
});
