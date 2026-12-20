// SQLite amounts are integer kopiyky. Format them without converting to floats.
function money(amount) {
    const sign = amount < 0n ? '-' : '';
    const absolute = amount < 0n ? -amount : amount;
    return sign + absolute / 100n + '.' + String(absolute % 100n).padStart(2, '0') + ' грн';
}

export function installDayPayments(bot, db, currentDate) {
    const payments = db.prepare(`
        SELECT payment, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS sum
        FROM transactions
        WHERE chat_id = ? AND user_id = ? AND sale_date = ? AND canceled = 0
          AND payment IN ('cash', 'card')
        GROUP BY payment
    `);
    payments.setReadBigInts(true);

    const report = async ctx => {
        if (!ctx.from || ctx.from.is_bot || ctx.senderChat) return;
        if (!['private', 'group', 'supergroup'].includes(ctx.chat?.type)) return;

        const day = currentDate();
        const rows = payments.all(String(ctx.chat.id), String(ctx.from.id), day);
        const line = (label, key) => {
            const row = rows.find(entry => entry.payment === key);
            return `${label}: ${row?.count ?? 0n} · ${money(row?.sum ?? 0n)}`;
        };
        const text = [
            `📊 МОЇ ОПЛАТИ ЗА ${day.split('-').reverse().join('.')} (Київ)`,
            line('Готівка', 'cash'),
            line('Картка', 'card'),
        ].join('\n');

        if (ctx.chat.type === 'private') return ctx.reply(text);

        // A group command only reports the caller's own sales from that group.
        // Never fall back to publishing the numbers if the private chat is unavailable.
        try {
            await ctx.api.sendMessage(ctx.from.id, text);
        } catch {
            return ctx.reply('Не вдалося надіслати звіт приватно. Відкрийте бот в особистому чаті, натисніть /start і повторіть команду в групі.');
        }
        return ctx.reply('Звіт надіслано в особистий чат.');
    };
    bot.command('day', report);
    bot.callbackQuery('report:day', async ctx => {
        await ctx.answerCallbackQuery();
        return report(ctx);
    });
}
