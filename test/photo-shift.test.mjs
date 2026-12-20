import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";

const messages = new Map();
const commands = new Map();
const callbacks = new Map();
const previousDirectory = process.cwd();
const directory = mkdtempSync(join(tmpdir(), "cashpilot-test-"));
let db;

before(async () => {
    process.chdir(directory);
    globalThis.cashPilotTestHandlers = { commands, callbacks, messages };
    const telegramStub = 'data:text/javascript,' + encodeURIComponent(
        'export class Bot {' +
        'command(names,fn){for(const name of [names].flat()) globalThis.cashPilotTestHandlers.commands.set(name,fn)}' +
        'callbackQuery(names,fn){for(const name of [names].flat()) globalThis.cashPilotTestHandlers.callbacks.set(name,fn)}' +
        'on(event,fn){globalThis.cashPilotTestHandlers.messages.set(event,fn)} use(){} catch(){} start(){} } export class InlineKeyboard {text(){return this} row(){return this}}'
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
        INSERT INTO shifts VALUES (1,'-100','2','Тест',1,NULL,75000,5),
                                  (3,'-103','2','Тест',1,NULL,75000,5);
    `);
});

after(() => {
    db?.close();
    process.chdir(previousDirectory);
    rmSync(directory, { recursive: true, force: true });
});

let messageId = 10;
function context(message, chatId = -100, user = 2) {
    const log = {text: [], photos: [], deleted: []};
    const chat = {id: chatId, type: 'supergroup'};
    return {log, chat, from: {id: user},
        message: {chat, date: 1760000000, message_id: messageId++, ...message},
        reply: async text => { log.text.push(text); return {chat,message_id: messageId++}; },
        replyWithPhoto: async file => { log.photos.push(file); return {chat,message_id: messageId++}; },
        deleteMessage: async () => {},
        api: {deleteMessage: async (_, id) => log.deleted.push(id)}
    };
}

const photo = id => ({photo: [{file_id: id}]});
const photoUpdate = ctx => messages.get('message:photo')(ctx, () => messages.get('message')(ctx));
const textSale = ctx => messages.get('message')(ctx);

test('a pending photo from a closed shift is not linked or deleted by the next shift', async () => {
    const old = context(photo('old-photo'));
    await photoUpdate(old);
    assert.equal(old.log.text.length, 1);
    db.exec(`UPDATE shifts SET closed_at=2 WHERE id=1;
        INSERT INTO shifts VALUES (2,'-100','2','Тест',3,NULL,75000,5);`);
    const next = context({text: '1 - 90 нал'});
    await textSale(next);
    assert.equal(db.prepare('SELECT photo_id FROM transactions WHERE shift_id=2').get().photo_id, null);
    assert.deepEqual(next.log.photos, []);
    assert.deepEqual(next.log.deleted, []);
});

test('a photo without an owned active shift does not enter the pending workflow', async () => {
    for (const [chat, sender] of [[-999, 2], [-103, 8]]) {
        const incoming = context(photo('not-for-a-sale'), chat, sender);
        await photoUpdate(incoming);
        assert.deepEqual(incoming.log.text, []);
    }
});

test('same-shift pending photo is used once and captioned sales still work', async () => {
    const incoming = context(photo('current-photo'), -103);
    await photoUpdate(incoming);
    const sale = context({text: '1 - 123.45 карта'}, -103);
    await textSale(sale);
    assert.deepEqual(sale.log.photos, ['current-photo']);
    assert.deepEqual(sale.log.deleted, [incoming.message.message_id]);
    await textSale(context({text: '2 - 100 нал'}, -103));
    const captioned = context({...photo('caption-photo'), caption: '3 - 25 нал'}, -103);
    await photoUpdate(captioned);
    assert.deepEqual(
        db.prepare('SELECT photo_id FROM transactions WHERE shift_id=3 ORDER BY sale_number').all().map(row => row.photo_id),
        ['current-photo', null, 'caption-photo']
    );
});
