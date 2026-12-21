import { voidNumber } from "./void-number.mjs";
import { installSaleVoid } from "./sale-void.mjs";
import { installPaymentCorrection } from "./payment-correction.mjs";
import { installPhotoSales } from "./photo-sales.mjs";
import { installGroupMigration } from "./group-migration.mjs";
import { installDayPayments } from "./day-payments.mjs";

import "dotenv/config";
import { migrate, installShifts } from "./cashpilot-shifts.mjs";
import { Bot, InlineKeyboard } from "grammy";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";

const bot = new Bot(process.env.BOT_TOKEN);

const percent = Number(process.env.DEFAULT_COMMISSION || 5);
const rate = Number(process.env.DEFAULT_SHIFT_RATE || 750);

mkdirSync("data", { recursive: true });

const db = new DatabaseSync("data/cashpilot.sqlite");

db.exec(`
    CREATE TABLE IF NOT EXISTS transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        employee TEXT NOT NULL,
        sale_number INTEGER NOT NULL,
        message_id INTEGER NOT NULL,
        amount INTEGER NOT NULL,
        payment TEXT NOT NULL,
        commission INTEGER NOT NULL,
        photo_id TEXT,
        sale_date TEXT NOT NULL,
        canceled INTEGER DEFAULT 0,
        UNIQUE(chat_id, message_id)
    );


`);

migrate(db);
db.exec(`CREATE TABLE IF NOT EXISTS sale_receipts (
    transaction_id INTEGER NOT NULL,
    chat_id TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    PRIMARY KEY(chat_id, message_id)
)`);
const rememberReceipt = (id, msg) => db.prepare(
    "INSERT OR IGNORE INTO sale_receipts VALUES (?, ?, ?)"
).run(id, String(msg.chat.id), msg.message_id);
installGroupMigration(bot, db);
installDayPayments(bot, db, date);
const shifts = installShifts(bot,db,InlineKeyboard,rate,percent);
const photoSales = installPhotoSales(bot, shifts);
const paymentCorrection = installPaymentCorrection(bot, db, InlineKeyboard, shifts);
const saleVoid = installSaleVoid(bot, db, InlineKeyboard, shifts);

function date(timestamp = Date.now()) {
    return new Intl.DateTimeFormat("sv-SE", {
        timeZone: "Europe/Kyiv"
    }).format(new Date(timestamp));
}

function money(value) {
    return (value / 100).toFixed(2) + " грн";
}

function statistics(ctx, personal = false, saleDate = date()) {
    const sql = `
        SELECT
            COUNT(*) AS count,
            COALESCE(MAX(sale_number), 0) AS last_number,
            COALESCE(SUM(amount), 0) AS total,
            COALESCE(SUM(commission), 0) AS commission,
            COALESCE(SUM(
                CASE WHEN payment = 'cash' THEN amount ELSE 0 END
            ), 0) AS cash,
            COALESCE(SUM(
                CASE WHEN payment = 'card' THEN amount ELSE 0 END
            ), 0) AS card
        FROM transactions
        WHERE chat_id = ?
        AND sale_date = ?
        AND canceled = 0
        ${personal ? "AND user_id = ?" : ""}
    `;

    const params = [String(ctx.chat.id), saleDate];

    if (personal) {
        params.push(String(ctx.from.id));
    }

    return db.prepare(sql).get(...params);
}

function report(ctx, personal = false) {
    const s = statistics(ctx, personal);

    return [
        personal ? "👤 МОЇ ПРОДАЖІ" : "📊 ЗВІТ ЗА СЬОГОДНІ",
        ...(!personal && shifts.active(ctx) ? [`На зміні: ${shifts.active(ctx).employee}`] : []),
        "",
        `🧾 Враховано продажів: ${s.count}`,
        `🔢 Останній номер: ${s.last_number}`,
        "",
        `💵 Готівка: ${money(s.cash)}`,
        `💳 Картка: ${money(s.card)}`,
        `💰 Виручка: ${money(s.total)}`,
        ...(personal || ctx.chat.type === "private" ? [`📈 Комісія: ${money(s.commission)}`] : [])
    ].join("\n");
}

// Group requests keep the original shop/chat scope; only delivery is private.
async function privateReport(ctx, buildMessage) {
    if (!ctx.from || ctx.from.is_bot || ctx.senderChat || !["private", "group", "supergroup"].includes(ctx.chat?.type)) {
        return ctx.reply("Особистий звіт недоступний.");
    }
    const message = buildMessage();
    if (ctx.chat.type === "private") return ctx.reply(message);
    try {
        await ctx.api.sendMessage(ctx.from.id, message);
    } catch {
        return ctx.reply("Відкрийте особистий чат із ботом, натисніть /start та повторіть запит у цьому чаті.");
    }
    return ctx.reply("Звіт надіслано в особистий чат.");
}

// Attribute each completed shift to its Kyiv closing date, with an explicit
// estimate for the current shift. Count the stored rate once per shift.
function payroll(ctx) {
    const day = date();
    const rows = db.prepare(`
        SELECT s.id, s.closed_at, s.rate, COALESCE(SUM(t.commission), 0) AS commission
        FROM shifts s
        LEFT JOIN transactions t
          ON t.shift_id = s.id AND t.chat_id = s.chat_id
          AND t.user_id = s.user_id AND t.canceled = 0
        WHERE s.chat_id = ? AND s.user_id = ?
          AND (s.closed_at IS NULL OR s.closed_at >= ?)
        GROUP BY s.id
    `).all(String(ctx.chat.id), String(ctx.from.id), Date.parse(day) - 86400000);
    const completed = rows.filter(s => s.closed_at !== null && date(s.closed_at) === day);
    const active = rows.filter(s => s.closed_at === null);
    const totals = list => list.reduce((a, s) => ({
        rate: a.rate + s.rate, commission: a.commission + s.commission
    }), {rate: 0, commission: 0});
    const closed = totals(completed), current = totals(active);
    const totalRate = closed.rate + current.rate;
    const totalCommission = closed.commission + current.commission;
    return [
        `💳 МОЇ НАРАХУВАННЯ · ${day}`,
        `Закритих сьогодні змін: ${completed.length}`,
        `За закриті зміни: ${money(closed.rate + closed.commission)}`,
        `Поточна зміна (попередньо): ${money(current.rate + current.commission)}`,
        `Ставки: ${money(totalRate)}`,
        `Комісія: ${money(totalCommission)}`,
        `Разом з поточною зміною: ${money(totalRate + totalCommission)}`,
        "Закриті зміни враховані за датою завершення (Київ). Нарахування не підтверджує фактичну виплату."
    ].join("\n");
}

function menu() {
    return new InlineKeyboard()
        .text("🟢 Відкрити зміну", "shift:open")
        .text("🔴 Закрити зміну", "shift:close").row()
        .text("📋 Поточна зміна", "shift:current").row()
        .text("📆 Мої оплати за день", "report:day").row()
        .text("🗂 Остання закрита зміна", "report:lastshift").row()
        .text("✏️ Змінити ім’я працівника", "shift:rename").row()
        .text("↩️ Анулювати останній продаж", "void:last").row()
        .text("🗑 Анулювати всі продажі зміни", "void:all").row()
        .text("📊 Загальний звіт", "report")
        .text("👤 Мої продажі", "personal")
        .row()
        .text("💳 Зарплата", "salary")
        .text("⚙️ Налаштування", "settings");
}

bot.command(["start", "menu"], async ctx => {
    await ctx.reply(
        "💎 CASHPILOT\n\nАвтоматичний облік продажів.",
        { reply_markup: menu() }
    );
});

function currentShiftReport(ctx) {
    const shift = shifts.active(ctx);

    if (!shift) {
        return ctx.reply("Активної зміни немає.");
    }

    const s = shifts.stats(shift.id);

    return ctx.reply([
        "📊 ЗАГАЛЬНИЙ ЗВІТ ЗМІНИ",
        "",
        `👤 Працівник: ${shift.employee}`,
        `🧾 Продажів: ${s.count}`,
        "",
        `💵 Готівка: ${money(s.cash)} · ${s.cash_count} оплат`,
        `💳 Картка: ${money(s.card)} · ${s.card_count} оплат`,
        `💰 Загальна сума: ${money(s.total)}`,
        "",
        ...(ctx.chat.type === "private" ? [
            `📈 Комісія: ${money(s.commission)}`,
            `Ставка: ${money(shift.rate)}`,
            `💰 До виплати: ${money(shift.rate + s.commission)}`
        ] : [])
    ].join("\n"));
}

bot.command("report", currentShiftReport);
bot.command("today", ctx => privateReport(ctx, () => report(ctx, true)));
bot.command("salary", ctx => privateReport(ctx, () => payroll(ctx)));
bot.callbackQuery("report", async ctx => {
    await ctx.answerCallbackQuery();
    return currentShiftReport(ctx);
});

bot.callbackQuery("personal", async ctx => {
    await ctx.answerCallbackQuery();
    await privateReport(ctx, () => report(ctx, true));
});
bot.callbackQuery("salary", async ctx => {
    await ctx.answerCallbackQuery();
    await privateReport(ctx, () => payroll(ctx));
});

bot.callbackQuery("settings", async ctx => {
    await ctx.answerCallbackQuery();

    await ctx.reply(
        `⚙️ НАЛАШТУВАННЯ\n\n` +
        (ctx.chat?.type === "private" ? `Комісія: ${percent}%\nСтавка: ${rate} грн\n\n` : "Фінансові налаштування доступні в особистому чаті з ботом.\n\n") +
        `Формат:\n31 - 450 нал\n32 - 450 карта`
    );
});

bot.command("undo", async ctx => {
    if (!ctx.match.trim()) return shifts.requestVoid(ctx, "last");
    if (ctx.chat.type !== "private") {
        const member = await ctx.api.getChatMember(
            ctx.chat.id,
            ctx.from.id
        );

        if (!["administrator", "creator"].includes(member.status)) {
            return ctx.reply("❌ Лише для адміністраторів.");
        }
    }

    const number = Number(ctx.match.trim());

    if (!Number.isSafeInteger(number) || number <= 0) {
        return ctx.reply("Формат: /undo 31");
    }

    const result = voidNumber(db, String(ctx.chat.id),
        shifts.active(ctx)?.id ?? -1, number, String(ctx.from.id));

    await ctx.reply(
        result.changes
            ? `✅ Продаж №${number} скасовано.`
            : "Продаж не знайдено."
    );
});

bot.on("message", async ctx => {
    if (!ctx.from || ctx.from.is_bot) return;

    const text = (
        ctx.message.caption ||
        ctx.message.text ||
        ""
    ).trim();

    // Примеры: 31 - 450 нал, 32-450 карта.
    const match = text.match(
        /^(\d+)\s*[-–—:.)]\s*(\d+(?:[.,]\d{1,2})?)\s*(?:грн|₴)?\s*(нал|наличные|наличка|наличными|готівка|готівкою|карта|карткою|картка|картой|безнал)\.?$/iu
    );

    if (!match) return;

    const number = Number(match[1]);

    const amount = Math.round(
        Number(match[2].replace(",", ".")) * 100
    );

    if (
        !Number.isSafeInteger(number) ||
        number <= 0 ||
        !Number.isSafeInteger(amount) ||
        amount <= 0
    ) {
        return ctx.reply("❌ Некоректний номер або сума.");
    }

    const method = match[3].toLowerCase();

    const cash = [
        "нал",
        "наличные",
        "наличка",
        "наличными",
        "готівка", "готівкою"
    ].includes(method);

    const payment = cash ? "cash" : "card";

    const shift = shifts.active(ctx);
    if (!shift || !shifts.own(ctx,shift)) return ctx.reply("Спочатку відкрийте власну зміну.");
    const commission = Math.round(
        amount * shift.percent / 100
    );

    const photos =
        ctx.message.photo ||
        ctx.message.reply_to_message?.photo ||
        [];

    const pendingPhoto = photos.length ? null : photoSales.get(ctx, shift.id);
    const photoId = photos.at(-1)?.file_id || pendingPhoto?.fileId || null;

    const employee = shift.employee;

    const saleDate = date(ctx.message.date * 1000);

    const sameMessage = db.prepare(`
        SELECT id FROM transactions
        WHERE chat_id = ?
        AND message_id = ?
    `).get(
        String(ctx.chat.id),
        ctx.message.message_id
    );

    if (sameMessage) return;

    const duplicate = db.prepare(`
        SELECT id FROM transactions
        WHERE chat_id = ?
        AND shift_id = ?
        AND sale_number = ?
        AND canceled = 0
    `).get(
        String(ctx.chat.id),
        shift.id,
        number
    );

    if (duplicate) {
        return ctx.reply(
            `⚠️ Продаж №${number} вже зареєстровано.`
        );
    }

    const expected = db.prepare("SELECT COALESCE(MAX(sale_number),0)+1 n FROM transactions WHERE shift_id=? AND canceled=0").get(shift.id).n;
    if(number > expected) return ctx.reply(`Наступний номер продажу: ${expected}`);
    db.prepare(`
        INSERT INTO transactions (
            chat_id,
            user_id,
            employee,
            sale_number,
            message_id,
            amount,
            payment,
            commission,
            photo_id,
            sale_date, shift_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        String(ctx.chat.id),
        String(ctx.from.id),
        employee,
        number,
        ctx.message.message_id,
        amount,
        payment,
        commission,
        photoId,
        saleDate, shift.id
    );

    const s = shifts.stats(shift.id);

    const savedSale = db.prepare(`
        SELECT id FROM transactions
        WHERE chat_id = ?
        AND message_id = ?
    `).get(String(ctx.chat.id), ctx.message.message_id);

    const paymentKeyboard = saleVoid.keyboard(savedSale.id);

    const receipt =
        `✅ ПРОДАЖ №${number}\n\n` +
        `👤 ${employee}\n` +
        `💰 Сума: ${money(amount)}\n` +
        `Спосіб оплати: ${cash ? "💵 Готівка" : "💳 Картка"}\n\n` +
        `📊 ПІДСУМОК ЗМІНИ\n` +
        `💵 Готівка: ${money(s.cash)}\n` +
        `💳 Картка: ${money(s.card)}\n` +
        `💰 Усього: ${money(s.total)}`;
    if (photoId) {
        rememberReceipt(savedSale.id, await ctx.replyWithPhoto(photoId, { caption: receipt, reply_markup: paymentKeyboard }));

        if (pendingPhoto) {
            photoSales.clear(ctx, pendingPhoto);

            if (ctx.chat.type === "group" || ctx.chat.type === "supergroup") {
                try {
                    await ctx.api.deleteMessage(
                        ctx.chat.id,
                        pendingPhoto.messageId
                    );
                } catch (error) {
                    console.error("Photo cleanup:", error.message);
                }
            }
        }
    } else {
        rememberReceipt(savedSale.id, await ctx.reply(receipt, { reply_markup: paymentKeyboard }));
    }
    if (ctx.chat.type === "group" || ctx.chat.type === "supergroup") {
        try { await ctx.deleteMessage(); }
        catch (error) { console.error("Не вдалося видалити повідомлення:", error.message); }
    }

});

bot.catch(error => {
    console.error("Помилка:", error.error?.message);
});

bot.start({
    onStart: info => {
        console.log(`CASHPILOT ONLINE: @${info.username}`);
    }
});

