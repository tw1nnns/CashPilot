export function installPaymentCorrection(bot, db, InlineKeyboard, shifts) {

    db.exec(`
        CREATE TABLE IF NOT EXISTS payment_corrections (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            transaction_id INTEGER NOT NULL,
            chat_id TEXT NOT NULL,
            changed_by TEXT NOT NULL,
            old_payment TEXT NOT NULL,
            new_payment TEXT NOT NULL,
            changed_at INTEGER NOT NULL
        )
    `);

    const money = n => (n / 100).toFixed(2) + " \u0433\u0440\u043d";

    const label = p => p === "cash"
        ? "\u{1F4B5} \u0413\u043e\u0442\u0456\u0432\u043a\u0430"
        : "\u{1F4B3} \u041a\u0430\u0440\u0442\u043a\u0430";

    function keyboard(id) {
        return new InlineKeyboard()
            .text(label("cash"), `pay:${id}:cash`)
            .text(label("card"), `pay:${id}:card`).row()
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

    async function change(ctx, id, payment, callback = false) {

        const shift = shifts.active(ctx);

        if (!shift || !(await allowed(ctx, shift))) {
            return ctx.reply("\u274C \u041d\u0435\u043c\u0430\u0454 \u043f\u0440\u0430\u0432.");
        }

        const chatId = String(ctx.chat.id);

        db.exec("BEGIN IMMEDIATE");

        let sale;
        let changed = false;

        try {
            sale = db.prepare(`
                SELECT * FROM transactions
                WHERE id = ?
                AND chat_id = ?
                AND shift_id = ?
                AND canceled = 0
                AND EXISTS (
                    SELECT 1 FROM shifts
                    WHERE id = transactions.shift_id
                    AND closed_at IS NULL
                )
            `).get(id, chatId, shift.id);

            if (sale && sale.payment !== payment) {

                db.prepare(`
                    UPDATE transactions
                    SET payment = ?
                    WHERE id = ?
                `).run(payment, sale.id);

                db.prepare(`
                    INSERT INTO payment_corrections (
                        transaction_id,
                        chat_id,
                        changed_by,
                        old_payment,
                        new_payment,
                        changed_at
                    ) VALUES (?, ?, ?, ?, ?, ?)
                `).run(
                    sale.id,
                    chatId,
                    String(ctx.from.id),
                    sale.payment,
                    payment,
                    Date.now()
                );

                changed = true;
            }

            db.exec("COMMIT");

        } catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }

        if (!sale) {
            return ctx.reply("\u274C \u041f\u0440\u043e\u0434\u0430\u0436 \u043d\u0435 \u0437\u043d\u0430\u0439\u0434\u0435\u043d\u043e.");
        }

        const s = shifts.stats(shift.id);

        const receipt = [
            `\u2705 \u041f\u0420\u041e\u0414\u0410\u0416 \u2116${sale.sale_number}`,
            "",
            `\u{1F464} ${sale.employee}`,
            `\u{1F4B0} \u0421\u0443\u043c\u0430: ${money(sale.amount)}`,
            label(payment),
            "",
            "\u{1F4CA} \u041f\u0406\u0414\u0421\u0423\u041c\u041e\u041a \u0417\u041c\u0406\u041d\u0418",
            `${label("cash")}: ${money(s.cash)}`,
            `${label("card")}: ${money(s.card)}`,
            `\u{1F4B0} \u0423\u0441\u044c\u043e\u0433\u043e: ${money(s.total)}`,
            "",
            changed
                ? "\u2705 \u041e\u043f\u043b\u0430\u0442\u0443 \u0432\u0438\u043f\u0440\u0430\u0432\u043b\u0435\u043d\u043e"
                : "\u2139\uFE0F \u0411\u0435\u0437 \u0437\u043c\u0456\u043d"
        ].join("\n");

        const markup = keyboard(sale.id);
        const remember = msg => db.prepare("INSERT OR IGNORE INTO sale_receipts VALUES (?, ?, ?)")
            .run(sale.id, String(msg.chat.id), msg.message_id);
        if (callback && ctx.callbackQuery.message) remember(ctx.callbackQuery.message);

        if (callback) {
            try {
                if (ctx.callbackQuery.message?.photo) {
                    await ctx.editMessageCaption({
                        caption: receipt,
                        reply_markup: markup
                    });
                } else {
                    await ctx.editMessageText(receipt, {
                        reply_markup: markup
                    });
                }
                return;
            } catch (error) {
                if (error.message.includes("message is not modified")) return;
                console.error("Receipt edit:", error.message);
            }
        }

        if (sale.photo_id) {
            remember(await ctx.replyWithPhoto(sale.photo_id, {
                caption: receipt,
                reply_markup: markup
            }));
        } else {
            remember(await ctx.reply(receipt, {
                reply_markup: markup
            }));
        }
    }

    bot.callbackQuery(/^pay:(\d+):(cash|card)$/, async ctx => {
        await ctx.answerCallbackQuery();

        const id = Number(ctx.match[1]);
        const payment = ctx.match[2];

        await change(ctx, id, payment, true);
    });

    bot.command("payment", async ctx => {
        const args = ctx.match.trim().toLowerCase().split(/\s+/);

        const number = Number(args[0]);
        const method = args[1];

        const methods = {
            cash: "cash",
            card: "card",
            "\u043d\u0430\u043b": "cash",
            "\u0433\u043e\u0442\u0456\u0432\u043a\u0430": "cash",
            "\u043a\u0430\u0440\u0442\u0430": "card",
            "\u043a\u0430\u0440\u0442\u043a\u0430": "card"
        };

        const payment = Object.hasOwn(methods, method)
            ? methods[method]
            : null;

        if (!Number.isSafeInteger(number) || number <= 0 || !payment) {
            return ctx.reply("Format: /payment 7 cash | /payment 7 card");
        }

        const shift = shifts.active(ctx);

        if (!shift || !(await allowed(ctx, shift))) {
            return ctx.reply("\u274C \u041d\u0435\u043c\u0430\u0454 \u043f\u0440\u0430\u0432.");
        }

        const sale = db.prepare(`
            SELECT id FROM transactions
            WHERE chat_id = ?
            AND shift_id = ?
            AND sale_number = ?
            AND canceled = 0
        `).get(String(ctx.chat.id), shift.id, number);

        if (!sale) {
            return ctx.reply("\u274C \u041f\u0440\u043e\u0434\u0430\u0436 \u043d\u0435 \u0437\u043d\u0430\u0439\u0434\u0435\u043d\u043e.");
        }

        await change(ctx, sale.id, payment);
    });

    return { keyboard };
}