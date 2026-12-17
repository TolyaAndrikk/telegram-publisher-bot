import "dotenv/config";
import { Bot, Keyboard, InlineKeyboard, InputFile } from "grammy";
import { registerUserAndProject } from "./services/users.service.js";
import { registerAddChannelCommand } from "./commands/addchannel.js";
import { prisma } from "./db.js";
import { startWebServer, mcpSessions, pendingMcpLinks } from "./server.js";

const token = process.env.BOT_TOKEN;
if (!token) {
  throw new Error("BOT_TOKEN is missing in .env");
}

export const bot = new Bot(token);

const userState = new Map<number, string>();
const draftSelectedChannels = new Map<number, string[]>();

const isPublishable = (ch: any) =>
  ch.status === "ACTIVE" || ch.status === "ACTIVE_LIMITED";

function toTelegramMedia(media: string) {
  if (media.startsWith("data:image/")) {
    const base64 = media.split(",")[1];
    return new InputFile(Buffer.from(base64, "base64"), "ai.png");
  }
  return media;
}

function formatNow(): string {
  return new Date().toLocaleString("uk-UA", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function parseScheduledDate(str?: string): Date | null {
  if (!str) return null;
  const m = str.trim().match(/^(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?\s+(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const day = Number(m[1]);
  const month = Number(m[2]) - 1;
  const year = m[3] ? Number(m[3]) : new Date().getFullYear();
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const d = new Date(year, month, day, hour, minute, 0, 0);
  return isNaN(d.getTime()) ? null : d;
}

function getTargetChannels(post: any, activeChannels: any[]) {
  const selectedIds: string[] | undefined = post.options?.channelIds;
  if (Array.isArray(selectedIds)) {
    return activeChannels.filter((ch) => selectedIds.includes(String(ch.id)));
  }
  return activeChannels;
}

async function getUserActiveChannels(telegramId: number) {
  const dbUser = await prisma.user.findFirst({
    where: { telegramUserId: BigInt(telegramId) } as any,
  });
  if (!dbUser) return { dbUser: null, project: null, activeChannels: [] };

  const projects: any[] = await prisma.project.findMany({
    where: { ownerId: (dbUser as any).id },
    include: { channels: true },
    orderBy: { createdAt: "asc" } as any,
  });
  const seen = new Set<string>();
  const activeChannels = projects.flatMap((project) => project.channels || [])
    .filter((channel: any) => {
      const id = String(channel.id);
      if (seen.has(id)) return false;
      seen.add(id);
      return isPublishable(channel);
    });
  return { dbUser, project: projects[0] || null, activeChannels };
}

// --- УНІВЕРСАЛЬНА ПУБЛІКАЦІЯ ПОСТА В КАНАЛИ ---

async function publishPostToChannels(post: any, targetChannels: any[]) {
  const options: any = post.options || {};
  const videoId = options.videoId || null;
  const photoMedia = options.photoId || options.photoUrl || options.photoBase64 || null;

  const channelKb = new InlineKeyboard();
  if (Array.isArray(options.buttons)) {
    options.buttons.forEach((btn: any) => channelKb.url(btn.text, btn.url).row());
  }
  const replyMarkup = options.buttons?.length ? channelKb : undefined;

  let successCount = 0;
  let savedPhotoId: string | null = options.photoId || null;

  for (const ch of targetChannels) {
    try {
      if (videoId) {
        await bot.api.sendVideo(ch.telegramChatId.toString(), videoId, {
          caption: (post.text || "").slice(0, 1024),
          reply_markup: replyMarkup,
        });
      } else if (photoMedia) {
        const sent = await bot.api.sendPhoto(
          ch.telegramChatId.toString(),
          savedPhotoId || toTelegramMedia(photoMedia),
          {
            caption: (post.text || "").slice(0, 1024),
            reply_markup: replyMarkup,
          }
        );
        if (!savedPhotoId && sent.photo?.length) {
          savedPhotoId = sent.photo[sent.photo.length - 1].file_id;
        }
      } else {
        await bot.api.sendMessage(ch.telegramChatId.toString(), post.text || "", {
          reply_markup: replyMarkup,
        });
      }
      successCount++;
    } catch (err) {
      console.error("Помилка публікації в канал:", ch.title, err);
    }
  }

  await prisma.post.update({
    where: { id: post.id } as any,
    data: {
      status: "PUBLISHED",
      options: {
        ...options,
        photoId: savedPhotoId,
        publishedAtText: formatNow(),
      },
    } as any,
  });

  return successCount;
}

// --- ЕКРАН ПІДКЛЮЧЕННЯ CHATGPT (MCP), ІНСТРУКЦІЯ ТА ПРИКЛАДИ ---

const CHATGPT_INSTRUCTIONS_AND_EXAMPLES =
  "📖 Інструкція та приклади роботи через ChatGPT\n\n" +
  "Як підключити:\n" +
  "1. Відкрий https://chatgpt.com/plugins → натисни «+» → «Додати власний MCP-сервер».\n" +
  "2. Вкажи параметри:\n" +
  "   • Назва: Publisher Bot\n" +
  "   • Адреса: твій URL із /mcp (можна скопіювати кнопкою в меню підключення)\n" +
  "   • Авторизація: OAuth\n" +
  "3. Створи сервер, натисни «Продовжити в Publisher Bot» і увійди.\n" +
  "4. У новому чаті ChatGPT вибери @Publisher Bot і напиши перший запит — бот видасть посилання для підтвердження прив'язки в Telegram.\n\n" +
  "Приклади запитів у ChatGPT:\n" +
  "• «Покажи мої проєкти та активні канали»\n" +
  "• «Напиши короткий пост про оновлення і опублікуй у мій канал зараз»\n" +
  "• «Склади 3 пости і заплануй їх на завтра о 12:00, 15:30 та 19:00»\n" +
  "• «Покажи мій контент-план»\n" +
  "• «Видали пост з ID abc12345»\n\n" +
  "Дані для OAuth (якщо форма запитає вручну):\n" +
  "Client ID: publisher-bot-chatgpt\n" +
  "Client Secret: public-mcp-client";

const handleConnectChatGPT = async (ctx: any) => {
  const baseUrl = (process.env.MINI_APP_URL || "https://localhost:3000").replace(/\/$/, "");
  const mcpUrl = `${baseUrl}/mcp`;

  const text =
    "⚡ ChatGPT × Publisher Bot (MCP)\n" +
    "Керуй каналами та контент-планом прямо з ChatGPT без платного OPENAI_API_KEY.\n\n" +
    "1. Відкрий https://chatgpt.com/plugins → натисни «+» → «Додати власний MCP-сервер».\n" +
    "2. Заповни параметри:\n" +
    "   • Назва: Publisher Bot\n" +
    `   • Адреса: ${mcpUrl}\n` +
    "   • Автентифікація: OAuth → «Продовжити в Publisher Bot».\n" +
    "3. У новому чаті ChatGPT обери @Publisher Bot, напиши «Покажи мої проєкти» і підтвердь доступ за посиланням у боті.";

  const kb = new InlineKeyboard()
    .url("🚀 Відкрити ChatGPT Plugins", "https://chatgpt.com/plugins")
    .row()
    .copyText("📋 Назва: Publisher Bot", "Publisher Bot")
    .copyText("🌐 Копіювати MCP URL", mcpUrl)
    .row()
    .text("📖 Інструкція та приклади", "chatgpt_how_to")
    .row()
    .text("🏠 Головне меню", "back_main_menu");

  await ctx.reply(text, {
    reply_markup: kb,
    link_preview_options: { is_disabled: true },
  });
};

const handleExamples = async (ctx: any) => {
  await ctx.reply(CHATGPT_INSTRUCTIONS_AND_EXAMPLES, {
    link_preview_options: { is_disabled: true },
  });
};

// --- ПОЧАТКОВИЙ ВИБІР КАНАЛІВ ПЕРЕД СТВОРЕННЯМ ПОСТА ---

const startPostCreationFlow = async (ctx: any) => {
  if (!ctx.from) return;
  const { activeChannels } = await getUserActiveChannels(ctx.from.id);

  if (activeChannels.length === 0) {
    return await ctx.reply(
      "⚠️ У тебе немає активних каналів. Спочатку підключи канал у розділі «Канали»."
    );
  }

  if (activeChannels.length === 1) {
    draftSelectedChannels.set(ctx.from.id, [String(activeChannels[0].id)]);
    userState.set(ctx.from.id, "WAITING_FOR_POST_TEXT");
    const kb = new InlineKeyboard().text("❌ Скасувати", "cancel_action");
    return await ctx.reply(
      `📡 Обраний канал: ${activeChannels[0].title}\n\n` +
        "✍️ Надішли текст, фото або відео (можна з підписом) для поста:",
      { reply_markup: kb }
    );
  }

  draftSelectedChannels.set(ctx.from.id, []);
  await renderInitialChannelPicker(ctx, activeChannels, false);
};

const renderInitialChannelPicker = async (
  ctx: any,
  activeChannels: any[],
  isEdit = false
) => {
  const selected = draftSelectedChannels.get(ctx.from.id) || [];
  const kb = new InlineKeyboard();

  activeChannels.forEach((ch: any) => {
    const isSelected = selected.includes(String(ch.id));
    kb.text(`${isSelected ? "✅" : "⬜"} ${ch.title}`, `init_ch_${ch.id}`).row();
  });

  kb.text("📢 Обрати всі", "init_ch_all")
    .text(`➡️ Далі (${selected.length})`, "init_ch_next")
    .row()
    .text("❌ Скасувати", "cancel_action");

  const text = "📡 Крок 1. Обери канал(и), для яких готуєш цей пост:";
  if (isEdit) {
    await ctx.editMessageText(text, { reply_markup: kb }).catch(() => {});
  } else {
    await ctx.reply(text, { reply_markup: kb });
  }
};

// --- РЕАЛЬНЕ ПРЕВ'Ю ПОСТА ---

type PreviewMode = "draft" | "plan" | "archive" | "published";

const showFinalPreview = async (
  ctx: any,
  publicId: string,
  mode: PreviewMode = "draft"
) => {
  const post: any = await prisma.post.findFirst({
    where: { publicId } as any,
    include: { project: { include: { channels: true } } } as any,
  });
  if (!post) return ctx.reply("⚠️ Пост не знайдено.");

  const options: any = post.options || {};
  const videoId = options.videoId || null;
  const photoMedia = options.photoId || options.photoUrl || options.photoBase64 || null;

  const activeChannels = (post.project?.channels || []).filter(isPublishable);
  const targets = getTargetChannels(post, activeChannels);
  const channelsLine =
    targets.length > 0
      ? `📡 Канали: ${targets.map((c: any) => c.title).join(", ")}\n`
      : `⚠️ Канали не обрано!\n`;

  const inlineKb = new InlineKeyboard();

  if (Array.isArray(options.buttons) && options.buttons.length > 0) {
    options.buttons.forEach((btn: any) => {
      inlineKb.url(btn.text, btn.url).row();
    });
  }

  inlineKb
    .text(`📡 Змінити канали (${targets.length}/${activeChannels.length})`, `pick_ch_${publicId}`)
    .row()
    .text(mode === "published" ? "🔁 Опублікувати ще раз" : "🔥 Пульнути зараз", `pub_${publicId}`)
    .text(mode === "plan" || mode === "archive" ? "⏰ Змінити час" : "⏰ На таймер", `sch_${publicId}`)
    .row()
    .text("✏️ Змінити текст", `edit_txt_${publicId}`)
    .text("📎 Фото/відео з пристрою", `upload_media_${publicId}`)
    .row()
    .text("🔗 Фото по URL", `url_img_${publicId}`)
    .row();

  if (mode === "plan") {
    inlineKb
      .text("🗑 Видалити з плану", `del_post_${publicId}`)
      .text("◀️ До активних", "back_to_plan");
  } else if (mode === "archive") {
    inlineKb
      .text("🗑 Видалити", `del_post_${publicId}`)
      .text("◀️ До архіву", "view_archive_list");
  } else if (mode === "published") {
    inlineKb
      .text("🗑 Видалити з історії", `del_post_${publicId}`)
      .text("◀️ До опублікованих", "view_published_list");
  } else {
    inlineKb.text("🗑 Викинути в смітник", `del_post_${publicId}`);
  }

  let statusBadge = channelsLine;
  if ((mode === "plan" || mode === "archive") && options.scheduledAtText) {
    statusBadge += `⏰ Заплановано на: ${options.scheduledAtText}\n`;
  } else if (mode === "published") {
    statusBadge += `✅ Опубліковано${options.publishedAtText ? `: ${options.publishedAtText}` : ""}\n`;
  }

  const fullText = `${statusBadge}\n${post.text || ""}`.trim() || "[Пост без тексту]";

  if (videoId) {
    await ctx.replyWithVideo(videoId, {
      caption: fullText.slice(0, 1024),
      reply_markup: inlineKb,
    });
  } else if (photoMedia) {
    try {
      await ctx.replyWithPhoto(toTelegramMedia(photoMedia), {
        caption: fullText.slice(0, 1024),
        reply_markup: inlineKb,
      });
    } catch (err: any) {
      await ctx.reply(
        `⚠️ Не вдалося завантажити фото (${err.description || err.message}).\n\n${fullText}`,
        { reply_markup: inlineKb }
      );
    }
  } else {
    await ctx.reply(fullText, {
      reply_markup: inlineKb,
    });
  }
};

const showChannelPicker = async (ctx: any, publicId: string, isEdit = false) => {
  const post: any = await prisma.post.findFirst({
    where: { publicId } as any,
    include: { project: { include: { channels: true } } } as any,
  });
  if (!post) return ctx.reply("⚠️ Пост не знайдено.");

  const activeChannels = (post.project?.channels || []).filter(isPublishable);
  if (activeChannels.length === 0) {
    return ctx.reply("⚠️ Немає активних каналів.");
  }

  const selectedIds: string[] = Array.isArray(post.options?.channelIds)
    ? post.options.channelIds
    : activeChannels.map((c: any) => String(c.id));

  const kb = new InlineKeyboard();
  activeChannels.forEach((ch: any) => {
    const isSelected = selectedIds.includes(String(ch.id));
    kb.text(`${isSelected ? "✅" : "⬜"} ${ch.title}`, `tgl_pch_${publicId}_${ch.id}`).row();
  });
  kb.text("◀️ Готово (до прев'ю)", `back_prev_${publicId}`);

  const text = "📡 Обери канали, у які потрібно опублікувати цей пост:";
  if (isEdit) {
    await ctx.editMessageText(text, { reply_markup: kb }).catch(async () => {
      await ctx.reply(text, { reply_markup: kb });
    });
  } else {
    await ctx.reply(text, { reply_markup: kb });
  }
};

// --- ОСНОВНІ ОБРОБНИКИ ---

const handleStart = async (ctx: any) => {
  if (!ctx.from) return;
  await registerUserAndProject(ctx.from);

  const payload = String(ctx.match || "").trim();
  if (payload.startsWith("mcp_")) {
    const linkCode = payload.replace("mcp_", "");
    const pending = pendingMcpLinks.get(linkCode);
    if (pending) {
      mcpSessions.set(pending.sessionId, String(ctx.from.id));
      pendingMcpLinks.delete(linkCode);
      await ctx.reply(
        "✅ ChatGPT успішно підключено до твого Publisher Bot!\n\nПовертайся в чат із ChatGPT та повтори свій запит."
      );
    } else {
      await ctx.reply(
        "⚠️ Посилання для прив'язки застаріло або вже використане. Напиши ще раз запит у ChatGPT, щоб отримати нове."
      );
    }
  }

  const keyboard = new Keyboard();
  if (process.env.MINI_APP_URL) {
    const baseUrl = process.env.MINI_APP_URL.replace(/\/$/, "");
    keyboard.webApp("◾ Відкрити MONO-студію", `${baseUrl}?uid=${ctx.from.id}`).row();
  }
  keyboard
    .text("Створити пост")
    .text("⚡ ChatGPT × Bot")
    .row()
    .text("Контент-план")
    .text("Канали")
    .row()
    .text("Налаштування")
    .resized();

  await ctx.reply(
    "👋 Привіт! Твій контент-хаб готовий до роботи.\n\nОбирай дію на клавіатурі або підключай ChatGPT для керування каналами та розкладом:",
    { reply_markup: keyboard }
  );
};

const handleNewPost = async (ctx: any) => startPostCreationFlow(ctx);

const handlePlan = async (ctx: any, isEdit = false, showArchive = false) => {
  if (!ctx.from) return;
  try {
    const dbUser = await prisma.user.findFirst({
      where: { telegramUserId: BigInt(ctx.from.id) } as any,
    });
    if (!dbUser) return;

    const allScheduled = await prisma.post.findMany({
      where: { authorId: (dbUser as any).id, status: "SCHEDULED" } as any,
      orderBy: { createdAt: "desc" } as any,
    });

    const now = new Date();
    const activeScheduled: any[] = [];
    const archiveScheduled: any[] = [];

    for (const p of allScheduled) {
      const dt = parseScheduledDate((p.options as any)?.scheduledAtText);
      if (dt && dt <= now) {
        archiveScheduled.push(p);
      } else {
        activeScheduled.push(p);
      }
    }

    const [draftPosts, publishedCount, projects] = await Promise.all([
      prisma.post.findMany({
        where: { authorId: (dbUser as any).id, status: "DRAFT" } as any,
        orderBy: { createdAt: "desc" } as any,
        take: 15,
      }),
      prisma.post.count({
        where: { authorId: (dbUser as any).id, status: "PUBLISHED" } as any,
      }),
      prisma.project.findMany({
        where: { ownerId: (dbUser as any).id },
        include: { channels: true },
      }),
    ]);
    const channelMap = new Map<string, string>();
    for (const project of projects as any[]) {
      for (const channel of project.channels || []) channelMap.set(String(channel.id), channel.title);
    }

    const list = showArchive ? archiveScheduled : activeScheduled;
    const kb = new InlineKeyboard();

    list.forEach((p: any) => {
      const time = (p.options as any)?.scheduledAtText || "Без часу";
      const opts = (p.options as any) || {};
      const icon = opts.videoId ? "🎬" : opts.photoId || opts.photoUrl || opts.photoBase64 ? "🖼" : "📝";
      const snippet = (p.text || "Пост").replace(/\n/g, " ").slice(0, 24);
      const prefix = showArchive ? "view_arch_" : "view_plan_";
      kb.text(`⏰ ${time} • ${icon} ${snippet}`, `${prefix}${p.publicId}`).row();
    });

    if (showArchive) {
      kb.text(`🟢 Активні заплановані (${activeScheduled.length})`, "back_to_plan").row();
    } else {
      kb.text(`🗂 Архівні заплановані (${archiveScheduled.length})`, "view_archive_list").row();
    }
    kb.text(`📝 Чернетки (${draftPosts.length})`, "view_drafts_list")
      .text(`✅ Опубліковані (${publishedCount})`, "view_published_list").row();
    for (const [channelId, channelTitle] of channelMap.entries()) {
      kb.text(`📢 ${channelTitle.slice(0, 30)}`, `view_channel_posts_${channelId}`).row();
    }

    const title = showArchive
      ? archiveScheduled.length > 0
        ? "🗂 Архівні заплановані (час уже минув).\nНатисни на пост, щоб перепланувати або опублікувати:"
        : "🗂 Архівних запланованих постів немає."
      : activeScheduled.length > 0
        ? "📅 Активні заплановані пости (найновіші зверху).\nВони опублікуються автоматично в зазначений час:"
        : "🌬 Активних запланованих постів поки немає.\\nНижче відкрий чернетки, опубліковані пости або контент окремого каналу.";

    if (isEdit) {
      await ctx.editMessageText(title, { reply_markup: kb });
    } else {
      await ctx.reply(title, { reply_markup: kb });
    }
  } catch (e) {
    console.error(e);
    await ctx.reply("❌ Помилка завантаження контент-плану.");
  }
};

const handlePublished = async (ctx: any, isEdit = false) => {
  if (!ctx.from) return;
  try {
    const dbUser = await prisma.user.findFirst({
      where: { telegramUserId: BigInt(ctx.from.id) } as any,
    });
    if (!dbUser) return;

    const publishedPosts = await prisma.post.findMany({
      where: { authorId: (dbUser as any).id, status: "PUBLISHED" } as any,
      orderBy: { createdAt: "desc" } as any,
      take: 15,
    });

    const kb = new InlineKeyboard();
    publishedPosts.forEach((p: any) => {
      const opts = (p.options as any) || {};
      const time = opts.publishedAtText || "";
      const icon = opts.videoId ? "🎬" : opts.photoId || opts.photoUrl || opts.photoBase64 ? "🖼" : "📝";
      const snippet = (p.text || "Пост").replace(/\n/g, " ").slice(0, 24);
      const label = time ? `✅ ${time} • ${icon} ${snippet}` : `✅ ${icon} ${snippet}`;
      kb.text(label, `view_pub_${p.publicId}`).row();
    });

    kb.text("◀️ До запланованих", "back_to_plan");

    const title =
      publishedPosts.length > 0
        ? "✅ Опубліковані пости (останні 15, найновіші зверху).\nНатисни на пост, щоб переглянути або повторити публікацію:"
        : "📭 Опублікованих постів ще немає.";

    if (isEdit) {
      await ctx.editMessageText(title, { reply_markup: kb });
    } else {
      await ctx.reply(title, { reply_markup: kb });
    }
  } catch (e) {
    console.error(e);
    await ctx.reply("❌ Помилка завантаження історії.");
  }
};

const handleDrafts = async (ctx: any, isEdit = false) => {
  if (!ctx.from) return;
  try {
    const dbUser = await prisma.user.findFirst({ where: { telegramUserId: BigInt(ctx.from.id) } as any });
    if (!dbUser) return;
    const posts = await prisma.post.findMany({
      where: { authorId: (dbUser as any).id, status: "DRAFT" } as any,
      orderBy: { createdAt: "desc" } as any, take: 20,
    });
    const kb = new InlineKeyboard();
    for (const p of posts as any[]) {
      const opts = p.options || {};
      const icon = opts.videoId ? "🎬" : opts.photoId || opts.photoUrl || opts.photoBase64 ? "🖼" : "📝";
      kb.text(`${icon} ${(p.text || "Пост").replace(/\\n/g, " ").slice(0, 30)}`, `view_draft_${p.publicId}`).row();
    }
    kb.text("◀️ До контент-плану", "back_to_plan");
    const title = posts.length ? "📝 Чернетки (зокрема створені через ChatGPT). Обери пост:" : "📭 Чернеток поки немає.";
    if (isEdit) await ctx.editMessageText(title, { reply_markup: kb });
    else await ctx.reply(title, { reply_markup: kb });
  } catch (e) {
    console.error("Помилка завантаження чернеток:", e);
    await ctx.reply("❌ Не вдалося завантажити чернетки.");
  }
};

const handleChannelPosts = async (ctx: any, channelId: string, isEdit = false) => {
  if (!ctx.from) return;
  try {
    const dbUser = await prisma.user.findFirst({ where: { telegramUserId: BigInt(ctx.from.id) } as any });
    if (!dbUser) return;
    const projects: any[] = await prisma.project.findMany({
      where: { ownerId: (dbUser as any).id }, include: { channels: true },
    });
    const ownerProject = projects.find(p => (p.channels || []).some((ch: any) => String(ch.id) === channelId));
    const channel = ownerProject?.channels?.find((ch: any) => String(ch.id) === channelId);
    if (!channel) return await ctx.reply("⚠️ Канал не знайдено.");
    const posts: any[] = await prisma.post.findMany({
      where: { authorId: (dbUser as any).id } as any,
      orderBy: { createdAt: "desc" } as any, take: 100,
    });
    const matched = posts.filter(p => Array.isArray(p.options?.channelIds)
      ? p.options.channelIds.map(String).includes(channelId)
      : String(p.projectId) === String(ownerProject.id));
    const kb = new InlineKeyboard();
    for (const p of matched.slice(0, 25)) {
      const opts = p.options || {};
      const icon = p.status === "PUBLISHED" ? "✅" : p.status === "SCHEDULED" ? "⏰" : "📝";
      const dt = parseScheduledDate(opts.scheduledAtText);
      const prefix = p.status === "PUBLISHED" ? "view_pub_" : p.status === "SCHEDULED"
        ? (dt && dt <= new Date() ? "view_arch_" : "view_plan_") : "view_draft_";
      kb.text(`${icon} ${(p.text || "Пост").replace(/\\n/g, " ").slice(0, 26)}`, `${prefix}${p.publicId}`).row();
    }
    kb.text("◀️ До контент-плану", "back_to_plan");
    const title = matched.length
      ? `📢 Пости каналу: ${channel.title}\\nЗнайдено: ${matched.length}. Обери пост:`
      : `📭 У каналу «${channel.title}» поки немає збережених постів.`;
    if (isEdit) await ctx.editMessageText(title, { reply_markup: kb });
    else await ctx.reply(title, { reply_markup: kb });
  } catch (e) {
    console.error("Помилка завантаження постів каналу:", e);
    await ctx.reply("❌ Не вдалося завантажити пости каналу.");
  }
};

const handleChannels = async (ctx: any, isEdit = false) => {
  if (!ctx.from) return;
  try {
    const dbUser = await prisma.user.findFirst({
      where: { telegramUserId: BigInt(ctx.from.id) } as any,
    });
    if (!dbUser) return;

    const projects: any[] = await prisma.project.findMany({
      where: { ownerId: (dbUser as any).id },
      include: { channels: true },
      orderBy: { createdAt: "asc" } as any,
    });

    const seenChannelIds = new Set<string>();
    const channels = projects.flatMap((project) => project.channels || [])
      .filter((channel: any) => {
        const id = String(channel.id);
        if (seenChannelIds.has(id)) return false;
        seenChannelIds.add(id);
        return true;
      });
    const botUsername = bot.botInfo?.username || process.env.BOT_USERNAME || "";
    const addUrl =
      "https://" +
      "t.me/" +
      botUsername +
      "?startchannel&admin=post_messages+edit_messages+delete_messages";

    const kb = new InlineKeyboard();
    channels.forEach((ch: any) => {
      const active = isPublishable(ch);
      kb.text(`${active ? "🟢" : "🔴"} ${ch.title}`, `view_ch_${ch.id}`).row();
    });

    if (botUsername) {
      kb.url("➕ Підключити канал", addUrl);
    }

    const text =
      channels.length > 0
        ? "📡 Твої канали.\nНатисни на канал, щоб увімкнути/вимкнути його або надіслати тест:"
        : "🙈 Підключених каналів ще немає.\nНатисни кнопку нижче, щоб додати бота адміном у свій канал:";

    if (isEdit) {
      await ctx.editMessageText(text, { reply_markup: kb });
    } else {
      await ctx.reply(text, { reply_markup: kb });
    }
  } catch (e) {
    console.error(e);
    await ctx.reply("❌ Помилка при отриманні списку каналів.");
  }
};

const handleSettings = async (ctx: any) => {
  await ctx.reply("⚙️ Налаштування профілю доступні у вкладці «ІНФО» в MONO-студії.");
};

const handleCancel = async (ctx: any) => {
  if (!ctx.from) return;
  userState.delete(ctx.from.id);
  draftSelectedChannels.delete(ctx.from.id);
  await ctx.reply("🧹 Дію скасовано. Обери наступний крок у меню 👇");
};

const handleHelp = async (ctx: any) => {
  await ctx.reply(
    "💡 Команди бота:\n\n" +
      "/start — Головне меню\n" +
      "/chatgpt — Підключити Publisher Bot до ChatGPT\n" +
      "/examples — Інструкція та приклади запитів для ChatGPT\n" +
      "/newpost — Створити пост\n" +
      "/plan — Контент-план та історія\n" +
      "/addchannel — Підключити канал\n" +
      "/channels — Керування каналами\n" +
      "/cancel — Скасувати дію"
  );
};

// --- РЕЄСТРАЦІЯ КОМАНД ---

bot.command("start", handleStart);
bot.command("chatgpt", handleConnectChatGPT);
bot.command("examples", handleExamples);
bot.command("newpost", handleNewPost);
bot.command("plan", (ctx) => handlePlan(ctx, false, false));
bot.command("channels", (ctx) => handleChannels(ctx, false));
bot.command("settings", handleSettings);
bot.command("cancel", handleCancel);
bot.command("help", handleHelp);

bot.hears("Створити пост", handleNewPost);
bot.hears("⚡ ChatGPT × Bot", handleConnectChatGPT);
bot.hears("🔗 Підключити ChatGPT", handleConnectChatGPT);
bot.hears("Контент-план", (ctx) => handlePlan(ctx, false, false));
bot.hears("Канали", (ctx) => handleChannels(ctx, false));
bot.hears("Налаштування", handleSettings);

registerAddChannelCommand(bot);

// --- ОБРОБКА ТЕКСТУ, ФОТО ТА ВІДЕО ---

bot.on(["message:text", "message:photo", "message:video"], async (ctx) => {
  if (!ctx.from) return;
  const state = userState.get(ctx.from.id);
  const inputMessage = ctx.message.text || ctx.message.caption || "";
  const photoId = ctx.message.photo
    ? ctx.message.photo[ctx.message.photo.length - 1].file_id
    : null;
  const videoId = ctx.message.video ? ctx.message.video.file_id : null;

  if (!state) {
    if (inputMessage.startsWith("/")) {
      await ctx.reply("🤷‍♂️ Невідома команда. Напиши /help.");
    }
    return;
  }

  try {
    if (state.startsWith("WAITING_FOR_MEDIA_")) {
      const publicId = state.replace("WAITING_FOR_MEDIA_", "");
      if (!photoId && !videoId) {
        return await ctx.reply("⚠️ Надішли саме фото або відео або натисни /cancel.");
      }

      const post: any = await prisma.post.findFirst({ where: { publicId } as any });
      if (post) {
        const currentOptions = typeof post.options === "object" && post.options ? post.options : {};
        await prisma.post.update({
          where: { id: post.id } as any,
          data: {
            contentType: videoId ? "VIDEO" : "PHOTO",
            options: {
              ...currentOptions,
              photoId: photoId || null,
              videoId: videoId || null,
              photoUrl: null,
              photoBase64: null,
            } as any,
          },
        });
        userState.delete(ctx.from.id);
        await ctx.reply(videoId ? "✅ Відео додано! Ось прев'ю:" : "✅ Фото додано! Ось прев'ю:");
        const mode: PreviewMode =
          post.status === "SCHEDULED" ? "plan" : post.status === "PUBLISHED" ? "published" : "draft";
        await showFinalPreview(ctx, publicId, mode);
      }
      return;
    }

    if (state.startsWith("WAITING_FOR_IMG_URL_")) {
      const publicId = state.replace("WAITING_FOR_IMG_URL_", "");
      const url = inputMessage.trim();
      if (!url.startsWith("http://") && !url.startsWith("https://")) {
        return await ctx.reply("⚠️ Посилання має починатися з https:// або http://. Спробуй ще раз або натисни /cancel.");
      }

      const post: any = await prisma.post.findFirst({ where: { publicId } as any });
      if (post) {
        const currentOptions = typeof post.options === "object" && post.options ? post.options : {};
        await prisma.post.update({
          where: { id: post.id } as any,
          data: {
            contentType: "PHOTO",
            options: {
              ...currentOptions,
              photoId: null,
              videoId: null,
              photoBase64: null,
              photoUrl: url,
            } as any,
          },
        });
        userState.delete(ctx.from.id);
        await ctx.reply("✅ Фото з інтернету додано! Ось прев'ю:");
        const mode: PreviewMode =
          post.status === "SCHEDULED" ? "plan" : post.status === "PUBLISHED" ? "published" : "draft";
        await showFinalPreview(ctx, publicId, mode);
      }
      return;
    }

    if (state.startsWith("WAITING_FOR_TIME_")) {
      const publicId = state.replace("WAITING_FOR_TIME_", "");
      const parsedDate = parseScheduledDate(inputMessage);
      if (!parsedDate) {
        return await ctx.reply(
          "⚠️ Невірний формат часу.\nВведи у форматі: 30.11 18:30 або 30.11.2026 18:30 (або /cancel)."
        );
      }

      const post: any = await prisma.post.findFirst({ where: { publicId } as any });
      if (post) {
        const currentOptions = typeof post.options === "object" && post.options ? post.options : {};
        await prisma.post.update({
          where: { id: post.id } as any,
          data: {
            status: "SCHEDULED",
            options: { ...currentOptions, scheduledAtText: inputMessage.trim() } as any,
          },
        });
        await ctx.reply(
          `⏳ Пост заплановано на: ${inputMessage.trim()}.\nВін автоматично опублікується в обрані канали в зазначений час.`
        );
      }
      userState.delete(ctx.from.id);
      return;
    }

    if (state.startsWith("EDIT_TEXT_")) {
      const publicId = state.replace("EDIT_TEXT_", "");
      const post: any = await prisma.post.findFirst({ where: { publicId } as any });
      if (post) {
        await prisma.post.update({
          where: { id: post.id } as any,
          data: { text: inputMessage } as any,
        });
        userState.delete(ctx.from.id);
        await ctx.reply("✅ Текст оновлено! Ось нове прев'ю:");
        const mode: PreviewMode =
          post.status === "SCHEDULED" ? "plan" : post.status === "PUBLISHED" ? "published" : "draft";
        await showFinalPreview(ctx, publicId, mode);
      }
      return;
    }

    if (state.startsWith("WAITING_FOR_BUTTONS_")) {
      const publicId = state.replace("WAITING_FOR_BUTTONS_", "");
      const post: any = await prisma.post.findFirst({ where: { publicId } as any });
      if (post) {
        const buttons = [];
        for (const line of inputMessage.split("\n")) {
          const parts = line.split("-");
          if (parts.length >= 2) {
            const btnText = parts[0].trim();
            const btnUrl = parts.slice(1).join("-").trim();
            if (btnText && btnUrl.startsWith("http")) {
              buttons.push({ text: btnText, url: btnUrl });
            }
          }
        }
        if (buttons.length > 0) {
          const currentOptions = typeof post.options === "object" && post.options ? post.options : {};
          await prisma.post.update({
            where: { id: post.id } as any,
            data: { options: { ...currentOptions, buttons } as any },
          });
        }
      }
      userState.delete(ctx.from.id);
      await showFinalPreview(ctx, publicId, "draft");
      return;
    }

    if (state === "WAITING_FOR_POST_TEXT") {
      const { dbUser, project, activeChannels } = await getUserActiveChannels(ctx.from.id);
      if (!dbUser) return await ctx.reply("⚠️ Натисни /start");
      if (!project) return await ctx.reply("⚠️ Проєкт не знайдено. Натисни /start");

      const chosenIds = draftSelectedChannels.get(ctx.from.id);
      const finalChannelIds =
        chosenIds && chosenIds.length > 0
          ? chosenIds
          : activeChannels.map((c: any) => String(c.id));

      draftSelectedChannels.delete(ctx.from.id);

      const publicId = Math.random().toString(36).substring(2, 10);
      const contentType = videoId ? "VIDEO" : photoId ? "PHOTO" : "TEXT";

      await prisma.post.create({
        data: {
          publicId,
          text: inputMessage,
          contentType,
          status: "DRAFT",
          options: {
            photoId: photoId || null,
            videoId: videoId || null,
            channelIds: finalChannelIds,
          },
          project: { connect: { id: project.id } },
          author: { connect: { id: (dbUser as any).id } },
        } as any,
      });

      userState.set(ctx.from.id, `WAITING_FOR_BUTTONS_${publicId}`);
      const kb = new InlineKeyboard()
        .text("⏭ Пропустити кнопки (показати прев'ю)", `skip_btn_${publicId}`)
        .row()
        .text("❌ Скасувати", "cancel_action");

      await ctx.reply(
        "✅ Матеріал готовий!\n\nХочеш додати URL-кнопки під пост? Напиши їх у форматі:\nНазва кнопки - https://site.com\n\nАбо натисни «Пропустити», щоб побачити прев'ю:",
        { reply_markup: kb }
      );
    }
  } catch (error: any) {
    console.error("Помилка обробки повідомлення:", error);
    await ctx.reply("❌ Технічна помилка: " + error.message);
  }
});

// --- ОБРОБКА ІНЛАЙН-КНОПОК ---

bot.on("callback_query:data", async (ctx) => {
  const data = ctx.callbackQuery.data;
  if (!ctx.from) return;

  try {
    if (data === "cancel_action") {
      userState.delete(ctx.from.id);
      draftSelectedChannels.delete(ctx.from.id);
      await ctx.answerCallbackQuery("Скасовано");
      return await ctx.editMessageText("🚫 Дію скасовано.").catch(() => {});
    }

    if (data === "back_main_menu") {
      await ctx.answerCallbackQuery();
      await ctx.deleteMessage().catch(() => {});
      return await handleStart(ctx);
    }

    if (data === "channels:refresh") {
      await ctx.answerCallbackQuery("Оновлюю список каналів...");
      return await handleChannels(ctx, true);
    }

    if (data === "chatgpt_how_to") {
      await ctx.answerCallbackQuery();
      return await ctx.reply(CHATGPT_INSTRUCTIONS_AND_EXAMPLES, {
        link_preview_options: { is_disabled: true },
      });
    }

    // Початковий вибір каналів (Крок 1)
    if (data === "init_ch_all") {
      const { activeChannels } = await getUserActiveChannels(ctx.from.id);
      draftSelectedChannels.set(
        ctx.from.id,
        activeChannels.map((c: any) => String(c.id))
      );
      await ctx.answerCallbackQuery("Обрано всі канали");
      return await renderInitialChannelPicker(ctx, activeChannels, true);
    }

    if (data === "init_ch_next") {
      const selected = draftSelectedChannels.get(ctx.from.id) || [];
      if (selected.length === 0) {
        return await ctx.answerCallbackQuery({
          text: "Обери хоча б один канал!",
          show_alert: true,
        });
      }
      const { activeChannels } = await getUserActiveChannels(ctx.from.id);
      const names = activeChannels
        .filter((c: any) => selected.includes(String(c.id)))
        .map((c: any) => c.title)
        .join(", ");

      userState.set(ctx.from.id, "WAITING_FOR_POST_TEXT");
      const kb = new InlineKeyboard().text("❌ Скасувати", "cancel_action");
      await ctx.answerCallbackQuery();
      return await ctx.editMessageText(
        `📡 Обрані канали: ${names}\n\n` +
          "✍️ Крок 2. Надішли текст, фото або відео (можна з підписом) для поста:",
        { reply_markup: kb }
      );
    }

    if (data.startsWith("init_ch_")) {
      const chId = data.replace("init_ch_", "");
      const { activeChannels } = await getUserActiveChannels(ctx.from.id);
      const current = [...(draftSelectedChannels.get(ctx.from.id) || [])];
      const idx = current.indexOf(chId);
      if (idx >= 0) current.splice(idx, 1);
      else current.push(chId);
      draftSelectedChannels.set(ctx.from.id, current);

      await ctx.answerCallbackQuery();
      return await renderInitialChannelPicker(ctx, activeChannels, true);
    }

    if (data.startsWith("skip_btn_")) {
      const publicId = data.replace("skip_btn_", "");
      userState.delete(ctx.from.id);
      await ctx.answerCallbackQuery("Готую прев'ю...");
      await ctx.deleteMessage().catch(() => {});
      return await showFinalPreview(ctx, publicId, "draft");
    }

    if (data.startsWith("pick_ch_")) {
      const publicId = data.replace("pick_ch_", "");
      await ctx.answerCallbackQuery();
      await ctx.deleteMessage().catch(() => {});
      return await showChannelPicker(ctx, publicId, false);
    }

    if (data.startsWith("tgl_pch_")) {
      const rest = data.replace("tgl_pch_", "");
      const sep = rest.indexOf("_");
      const publicId = rest.slice(0, sep);
      const chId = rest.slice(sep + 1);

      const post: any = await prisma.post.findFirst({
        where: { publicId } as any,
        include: { project: { include: { channels: true } } } as any,
      });
      if (!post) return await ctx.answerCallbackQuery("Пост не знайдено");

      const activeChannels = (post.project?.channels || []).filter(isPublishable);
      const currentIds: string[] = Array.isArray(post.options?.channelIds)
        ? [...post.options.channelIds]
        : activeChannels.map((c: any) => String(c.id));

      const idx = currentIds.indexOf(chId);
      if (idx >= 0) currentIds.splice(idx, 1);
      else currentIds.push(chId);

      const currentOptions = typeof post.options === "object" && post.options ? post.options : {};
      await prisma.post.update({
        where: { id: post.id } as any,
        data: { options: { ...currentOptions, channelIds: currentIds } as any },
      });

      await ctx.answerCallbackQuery();
      return await showChannelPicker(ctx, publicId, true);
    }

    if (data.startsWith("back_prev_")) {
      const publicId = data.replace("back_prev_", "");
      const post: any = await prisma.post.findFirst({ where: { publicId } as any });
      await ctx.answerCallbackQuery();
      await ctx.deleteMessage().catch(() => {});
      const mode: PreviewMode =
        post?.status === "SCHEDULED" ? "plan" : post?.status === "PUBLISHED" ? "published" : "draft";
      return await showFinalPreview(ctx, publicId, mode);
    }

    if (data.startsWith("view_plan_")) {
      const publicId = data.replace("view_plan_", "");
      await ctx.answerCallbackQuery();
      return await showFinalPreview(ctx, publicId, "plan");
    }

    if (data.startsWith("view_arch_")) {
      const publicId = data.replace("view_arch_", "");
      await ctx.answerCallbackQuery();
      return await showFinalPreview(ctx, publicId, "archive");
    }

    if (data.startsWith("view_pub_")) {
      const publicId = data.replace("view_pub_", "");
      await ctx.answerCallbackQuery();
      return await showFinalPreview(ctx, publicId, "published");
    }

    if (data === "view_drafts_list") {
      await ctx.answerCallbackQuery();
      await ctx.deleteMessage().catch(() => {});
      return await handleDrafts(ctx, false);
    }

    if (data.startsWith("view_channel_posts_")) {
      const channelId = data.replace("view_channel_posts_", "");
      await ctx.answerCallbackQuery();
      await ctx.deleteMessage().catch(() => {});
      return await handleChannelPosts(ctx, channelId, false);
    }

    if (data.startsWith("view_draft_")) {
      const publicId = data.replace("view_draft_", "");
      await ctx.answerCallbackQuery();
      return await showFinalPreview(ctx, publicId, "draft");
    }

    if (data === "view_archive_list") {
      await ctx.answerCallbackQuery();
      await ctx.deleteMessage().catch(() => {});
      return await handlePlan(ctx, false, true);
    }

    if (data === "view_published_list") {
      await ctx.answerCallbackQuery();
      await ctx.deleteMessage().catch(() => {});
      return await handlePublished(ctx, false);
    }

    if (data === "back_to_plan") {
      await ctx.answerCallbackQuery();
      await ctx.deleteMessage().catch(() => {});
      return await handlePlan(ctx, false, false);
    }

    if (data.startsWith("edit_txt_")) {
      const publicId = data.replace("edit_txt_", "");
      userState.set(ctx.from.id, `EDIT_TEXT_${publicId}`);
      await ctx.answerCallbackQuery();
      return await ctx.reply("✏️ Надішли новий текст для цього поста:");
    }

    if (data.startsWith("upload_media_")) {
      const publicId = data.replace("upload_media_", "");
      userState.set(ctx.from.id, `WAITING_FOR_MEDIA_${publicId}`);
      await ctx.answerCallbackQuery();
      return await ctx.reply("📎 Надішли фото або відео з пристрою, щоб прикріпити до цього поста:");
    }

    if (data.startsWith("url_img_")) {
      const publicId = data.replace("url_img_", "");
      userState.set(ctx.from.id, `WAITING_FOR_IMG_URL_${publicId}`);
      await ctx.answerCallbackQuery();
      return await ctx.reply(
        "🔗 Надішли пряме посилання на картинку з інтернету (наприклад, https://site.com/image.jpg):"
      );
    }

    if (data.startsWith("del_post_")) {
      const publicId = data.replace("del_post_", "");
      const post: any = await prisma.post.findFirst({ where: { publicId } as any });
      if (post) {
        await prisma.post.delete({ where: { id: post.id } as any });
      }
      await ctx.answerCallbackQuery("Пост видалено");
      await ctx.deleteMessage().catch(() => {});
      return await ctx.reply("🗑 Пост видалено.");
    }

    if (data.startsWith("sch_")) {
      const publicId = data.replace("sch_", "");
      userState.set(ctx.from.id, `WAITING_FOR_TIME_${publicId}`);
      await ctx.answerCallbackQuery();
      return await ctx.reply("⏰ Напиши дату і час публікації (наприклад: 30.11 18:30 або 30.11.2026 18:30):");
    }

    if (data.startsWith("pub_")) {
      const publicId = data.replace("pub_", "");
      const post: any = await prisma.post.findFirst({
        where: { publicId } as any,
        include: { project: { include: { channels: true } } } as any,
      });
      if (!post) return await ctx.answerCallbackQuery("Пост не знайдено");

      const activeChannels = (post.project?.channels || []).filter(isPublishable);
      const targets = getTargetChannels(post, activeChannels);

      if (targets.length === 0) {
        await ctx.answerCallbackQuery({
          text: "Обери хоча б один канал через кнопку «Змінити канали»!",
          show_alert: true,
        });
        return;
      }

      await ctx.answerCallbackQuery("Публікую...");
      const successCount = await publishPostToChannels(post, targets);
      return await ctx.reply(
        `🎉 Пост опубліковано у ${successCount} канал(ів) (${targets.map((c: any) => c.title).join(", ")}) та збережено в історії.`
      );
    }

    if (data.startsWith("view_ch_")) {
      const chId = data.replace("view_ch_", "");
      const ch: any = await prisma.channel.findFirst({ where: { id: chId } as any });
      if (!ch) return await ctx.answerCallbackQuery("Канал не знайдено");

      const active = isPublishable(ch);
      const kb = new InlineKeyboard()
        .text(active ? "🔴 Вимкнути канал" : "🟢 Увімкнути канал", `toggle_ch_${ch.id}`)
        .row()
        .text("🧪 Тестовий пост сюди", `test_ch_${ch.id}`)
        .row()
        .text("◀️ Назад до каналів", "back_to_channels");

      await ctx.answerCallbackQuery();
      return await ctx.editMessageText(
        `📢 Канал: ${ch.title}\nСтатус: ${active ? "🟢 Активний (публікації увімкнено)" : "🔴 Вимкнений"}`,
        { reply_markup: kb }
      );
    }

    if (data.startsWith("toggle_ch_")) {
      const chId = data.replace("toggle_ch_", "");
      const ch: any = await prisma.channel.findFirst({ where: { id: chId } as any });
      if (!ch) return await ctx.answerCallbackQuery("Канал не знайдено");

      const newStatus = isPublishable(ch) ? "DISCONNECTED" : "ACTIVE";
      await prisma.channel.update({
        where: { id: ch.id } as any,
        data: { status: newStatus } as any,
      });

      await ctx.answerCallbackQuery(newStatus === "ACTIVE" ? "Канал увімкнено" : "Канал вимкнено");
      return await handleChannels(ctx, true);
    }

    if (data.startsWith("test_ch_")) {
      const chId = data.replace("test_ch_", "");
      const ch: any = await prisma.channel.findFirst({ where: { id: chId } as any });
      if (!ch) return await ctx.answerCallbackQuery("Канал не знайдено");

      try {
        await ctx.api.sendMessage(
          ch.telegramChatId.toString(),
          "🛠 Тестова публікація! Канал налаштовано правильно."
        );
        await ctx.answerCallbackQuery("Тест надіслано!");
      } catch (e: any) {
        await ctx.answerCallbackQuery({
          text: "Помилка: бот не має прав у каналі",
          show_alert: true,
        });
      }
      return;
    }

    if (data === "back_to_channels") {
      await ctx.answerCallbackQuery();
      return await handleChannels(ctx, true);
    }
  } catch (error) {
    console.error("Помилка callback:", error);
  }
});

// --- ПІДКЛЮЧЕННЯ КАНАЛІВ ---

bot.on("my_chat_member", async (ctx) => {
  if (ctx.chat.type !== "channel") return;
  const status = ctx.myChatMember.new_chat_member.status;
  const chatId = ctx.chat.id;
  const title = ctx.chat.title;
  const from = ctx.from;
  if (!from) {
    console.error("my_chat_member: ctx.from не визначено, неможливо прив'язати канал до користувача");
    return;
  }

  try {
    // Переконайся, що користувач і проєкт існують — інакше канал не з'явиться в міні-застосунку
    const dbUser = await registerUserAndProject({
      id: from.id,
      first_name: from.first_name ?? "",
      last_name: from.last_name ?? null,
      username: from.username ?? null,
      language_code: from.language_code ?? "uk",
    } as any);
    if (!dbUser) return;

    const project: any = await prisma.project.findFirst({
      where: { ownerId: (dbUser as any).id },
    });
    if (!project) return;

    if (status === "administrator") {
      await prisma.channel.upsert({
        where: { telegramChatId: BigInt(chatId) } as any,
        update: {
          title,
          status: "ACTIVE",
          rights: JSON.stringify(ctx.myChatMember.new_chat_member),
          project: { connect: { id: project.id } },
        } as any,
        create: {
          telegramChatId: BigInt(chatId),
          title,
          status: "ACTIVE",
          rights: JSON.stringify(ctx.myChatMember.new_chat_member),
          project: { connect: { id: project.id } },
        } as any,
      });
      await ctx.api.sendMessage(
        from.id,
        `🎉 Канал "${title}" підключено! Тепер він з\'явився в міні-застосунку.`
      );
    } else if (status === "left" || status === "kicked") {
      const ch = await prisma.channel.findFirst({
        where: { telegramChatId: BigInt(chatId) } as any,
      });
      if (ch) {
        await prisma.channel.update({
          where: { id: ch.id } as any,
          data: { status: "DISCONNECTED" } as any,
        });
        await ctx.api.sendMessage(from.id, `⚠️ Канал "${title}" відключено.`);
      }
    }
  } catch (err) {
    console.error("Помилка збереження каналу в БД:", err);
    try {
      await ctx.api.sendMessage(
        from.id,
        "❌ Не вдалося зберегти канал. Натисни /start, а потім спробуй підключити канал ще раз через /addchannel."
      );
    } catch {}
  }
});

// --- ФОНОВИЙ АВТОПОСТИНГ ПО ТАЙМЕРУ (кожні 30 сек) ---

setInterval(async () => {
  try {
    const now = new Date();
    const scheduled = await prisma.post.findMany({
      where: { status: "SCHEDULED" } as any,
      include: {
        author: true,
        project: { include: { channels: true } },
      } as any,
    });

    for (const post of scheduled as any[]) {
      const dt = parseScheduledDate(post.options?.scheduledAtText);
      if (!dt) continue;

      const diffMs = now.getTime() - dt.getTime();
      if (diffMs >= 0 && diffMs <= 10 * 60 * 1000) {
        const activeChannels = (post.project?.channels || []).filter(isPublishable);
        const targets = getTargetChannels(post, activeChannels);
        if (targets.length > 0) {
          const count = await publishPostToChannels(post, targets);
          if (post.author?.telegramUserId) {
            await bot.api
              .sendMessage(
                post.author.telegramUserId.toString(),
                `⏰ Запланований пост автоматично опубліковано у ${count} канал(ів): ${targets.map((c: any) => c.title).join(", ")}`
              )
              .catch(() => {});
          }
        }
      }
    }
  } catch (err) {
    console.error("Помилка автопостингу:", err);
  }
}, 30_000);

bot.catch((error) => {
  console.error("Помилка бота:", error.error);
});

bot.api
  .setMyCommands([
    { command: "start", description: "Запустити бота" },
    { command: "chatgpt", description: "Підключити ChatGPT (MCP)" },
    { command: "examples", description: "Інструкція та приклади для ChatGPT" },
    { command: "newpost", description: "Створити пост" },
    { command: "plan", description: "Контент-план та історія" },
    { command: "addchannel", description: "Підключити канал" },
    { command: "channels", description: "Мої канали" },
    { command: "cancel", description: "Скасувати дію" },
    { command: "help", description: "Допомога" },
  ])
  .catch((err) => console.error("Не вдалося зареєструвати команди:", err));

startWebServer(bot);

bot.start({
  onStart: (botInfo) => {
    console.log(`✅ Бот @${botInfo.username} успішно запущено! MCP + автопостинг активні.`);
  },
});

process.once("SIGINT", () => bot.stop());
process.once("SIGTERM", () => bot.stop());