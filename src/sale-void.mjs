export function installSaleVoid(bot, db, InlineKeyboard, shifts) {

    db.exec(`
        CREATE TABLE IF NOT EXISTS sale_void_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            transaction_id INTEGER NOT NULL,
            changed_by TEXT NOT NULL,
            changed_at INTEGER NOT NULL
        )
    `);

    const money = n => (n / 100).toFixed(2) + " грн";

    function keyboard(id) {
        return new InlineKeyboard()
            .text("💵 Готівка", `pay:${id}:cash`)
            .text("💳 Картка", `pay:${id}:card`)
            .row()
            .text("🗑️ Анулювати продаж", `sv:ask:${id}`);
    }

    async function allowed(ctx, shift) {
        if (!shift) return false;
        if (shifts.own(ctx, shift)) return true;
        if (ctx.chat.type === "private") return false;

        const member = await ctx.api.getChatMember(
            ctx.chat.id,
            ctx.from.id
        );

        return ["administrator", "creator"].includes(member.status);
    }

    function find(ctx, shift, id) {
        return db.prepare(`
            SELECT * FROM transactions
            WHERE id = ?
            AND chat_id = ?
            AND shift_id = ?
            AND canceled = 0
        `).get(id, String(ctx.chat.id), shift.id);
    }

    async function ask(ctx, id) {
        const shift = shifts.active(ctx);

        if (!(await allowed(ctx, shift))) {
            return ctx.reply("❌ Недостатньо прав.");
        }

        const sale = find(ctx, shift, id);

        if (!sale) {
            return ctx.reply("Продаж вже анульовано або зміну закрито.");
        }

        if (ctx.callbackQuery?.message) {
            const msg = ctx.callbackQuery.message;
            db.prepare("INSERT OR IGNORE INTO sale_receipts VALUES (?, ?, ?)")
                .run(sale.id, String(msg.chat.id), msg.message_id);
        }
        await ctx.reply(
            `⚠️ Анулювати продаж №${sale.sale_number}?\n` +
            `Сума: ${money(sale.amount)}\n` +
            `Працівник: ${sale.employee}`,
            {
                reply_markup: new InlineKeyboard()
                    .text("Так, анулювати", `sv:confirm:${id}`)
                    .text("Скасувати", "sv:cancel")
            }
        );
    }

    bot.callbackQuery(/^sv:ask:(\d+)$/, async ctx => {
        await ctx.answerCallbackQuery();
        await ask(ctx, Number(ctx.match[1]));
    });

    bot.callbackQuery("sv:cancel", async ctx => {
        await ctx.answerCallbackQuery("Скасовано");
        await ctx.editMessageReplyMarkup({
            reply_markup: new InlineKeyboard()
        }).catch(() => {});
    });

    bot.callbackQuery(/^sv:confirm:(\d+)$/, async ctx => {

        await ctx.answerCallbackQuery();

        const shift = shifts.active(ctx);
        const id = Number(ctx.match[1]);

        if (!(await allowed(ctx, shift))) {
            return ctx.reply("❌ Недостатньо прав.");
        }

        let sale;
        let changed = false;

        db.exec("BEGIN IMMEDIATE");

        try {
            const current = shifts.active(ctx);

            if (current?.id === shift.id) {
                sale = find(ctx, shift, id);

                if (sale) {
                    const result = db.prepare(`
                        UPDATE transactions
                        SET canceled = 1
                        WHERE id = ? AND canceled = 0
                    `).run(id);

                    changed = result.changes > 0;

                    if (changed) {
                        const audit = db.prepare(`
                            INSERT INTO sale_void_log
                            (transaction_id, changed_by, changed_at)
                            VALUES (?, ?, ?)
                        `).run(
                            id,
                            String(ctx.from.id),
                            Date.now()
                        );
                        if (audit.changes !== 1) throw new Error("Sale void audit mismatch");
                    }
                }
            }

            db.exec("COMMIT");

        } catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }

        if (!changed) {
            return ctx.reply("Продаж вже недоступний.");
        }

        const receipts = db.prepare("SELECT message_id FROM sale_receipts WHERE transaction_id=? AND chat_id=?")
            .all(id, String(ctx.chat.id));
        let failed = 0;
        for (const r of receipts) {
            try {
                await ctx.api.deleteMessage(ctx.chat.id, r.message_id);
            } catch (error) {
                if (!String(error.message).includes("message to delete not found")) {
                    failed++;
                    console.error("Receipt cleanup:", error.message);
                }
            }
        }
        const cleanup = !receipts.length ? "\n⚠️ Старий чек: видаліть вручну." : failed ? "\n⚠️ Не всі чеки вдалося видалити." : "\nЧек видалено.";
        const s = shifts.stats(shift.id);

        await ctx.editMessageText(
            `🗑️ ПРОДАЖ №${sale.sale_number} АНУЛЬОВАНО\n\n` +
            `Списано: ${money(sale.amount)}\n\n` +
            `📊 ОНОВЛЕНИЙ ПІДСУМОК\n` +
            `💵 Готівка: ${money(s.cash)}\n` +
            `💳 Картка: ${money(s.card)}\n` +
            `💰 Усього: ${money(s.total)}\n` +
            (ctx.chat.type === "private" ?
                `📈 Комісія: ${money(s.commission)}\nДо виплати: ${money(shift.rate + s.commission)}\n` : "") + "\n" +
            `Номер ${sale.sale_number} доступний повторно.` + cleanup,
            { reply_markup: new InlineKeyboard() }
        ).catch(async () => {
            await ctx.reply(
                `Продаж №${sale.sale_number} анульовано. ` +
                `Усього: ${money(s.total)}` + cleanup
            );
        });
    });

    bot.command("voidsale", async ctx => {

        const number = Number(ctx.match.trim());
        const shift = shifts.active(ctx);

        if (!Number.isSafeInteger(number) || number <= 0) {
            return ctx.reply("Формат: /voidsale 7");
        }

        if (!(await allowed(ctx, shift))) {
            return ctx.reply("❌ Недостатньо прав.");
        }

        const sale = db.prepare(`
            SELECT id FROM transactions
            WHERE chat_id = ?
            AND shift_id = ?
            AND sale_number = ?
            AND canceled = 0
        `).get(String(ctx.chat.id), shift.id, number);

        if (!sale) {
            return ctx.reply("Продаж не знайдено.");
        }

        await ask(ctx, sale.id);
    });

    return { keyboard };
}