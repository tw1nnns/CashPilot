export function installPhotoSales(bot, shifts) {
    const pending = new Map();
    const ttl = 10 * 60 * 1000;

    function key(ctx) {
        return `${ctx.chat.id}:${ctx.from.id}`;
    }

    function get(ctx, shiftId) {
        const k = key(ctx);
        const item = pending.get(k);

        if (!item) return null;

        if (item.shiftId !== shiftId || Date.now() - item.createdAt > ttl) {
            pending.delete(k);
            return null;
        }

        return item;
    }

    function clear(ctx, item) {
        if (pending.get(key(ctx)) === item) {
            pending.delete(key(ctx));
        }
    }

    bot.on("message:photo", async (ctx, next) => {
        if (!ctx.from || ctx.from.is_bot) return next();

        if (ctx.message.caption?.trim()) return next();

        const photo = ctx.message.photo.at(-1);

        if (!photo) return next();

        const shift = shifts.active(ctx);
        if (!shift || !shifts.own(ctx, shift)) return next();

        for (const [k, item] of pending) {
            if (Date.now() - item.createdAt > ttl) {
                pending.delete(k);
            }
        }

        pending.set(key(ctx), {
            shiftId: shift.id,
            fileId: photo.file_id,
            messageId: ctx.message.message_id,
            createdAt: Date.now()
        });

        await ctx.reply(
            "\u{1F4F7} Фото отримано. Вкажіть номер продажу, суму та спосіб оплати.\nНаприклад: 1 - 450 нал"
        );
    });

    return { get, clear };
}
