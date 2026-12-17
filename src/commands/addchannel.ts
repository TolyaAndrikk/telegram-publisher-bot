import type { Bot } from "grammy";
import { InlineKeyboard } from "grammy";

export function registerAddChannelCommand(bot: Bot) {
  bot.command("addchannel", async (ctx) => {
    const username = process.env.BOT_USERNAME;
    
    // Тепер бот не крашиться втиху, а прямо в чат пише, якщо щось забули
    if (!username || username.trim() === "" || username === "впиши_сюди_username_свого_бота") {
      await ctx.reply("❌ Помилка: ти забув вписати реальний BOT_USERNAME у файлі .env (або не перезапустив термінал після цього).");
      return;
    }

    // Генеруємо правильне посилання для Telegram
    const url = `https://t.me/${username.replace("@", "")}?startchannel&admin=post_messages+edit_messages+delete_messages`;

    const keyboard = new InlineKeyboard()
      .url("Підключити канал", url)
      .row()
      .text("Перевірити підключення", "channels:refresh");

    await ctx.reply(
      "Натисни кнопку нижче, вибери свій канал і підтвердь права публікації, редагування та видалення.",
      { reply_markup: keyboard },
    );
  });
}