import express from "express";
import path from "path";
import crypto from "crypto";
import fs from "fs";
import { Bot, InlineKeyboard, InputFile } from "grammy";
import { prisma } from "./db.js";

export const mcpSessions = new Map<string, string>();
export const pendingMcpLinks = new Map<string, { sessionId: string; createdAt: number }>();

const mcpTasksByUser = new Map<
  string,
  Array<{
    id: string;
    prompt: string;
    style: string;
    imageUrl?: string | null;
    channelIds?: string[];
    createdAt: string;
  }>
>();

function toTelegramMedia(media: string | null | undefined): string | InputFile | null {
  if (!media) return null;
  if (media.startsWith("data:image/")) {
    const match = media.match(/^data:image\/([a-zA-Z0-9+]+);base64,(.+)$/);
    if (!match) return null;
    const ext = match[1] === "jpeg" ? "jpg" : match[1];
    return new InputFile(Buffer.from(match[2], "base64"), `post.${ext}`);
  }
  return media;
}

const getChatId = (ch: any): string =>
  String(ch.telegramChatId ?? ch.telegramId ?? ch.chatId ?? "");

const isPublishableChannel = (ch: any): boolean => {
  const st = String(ch?.status || "ACTIVE").toUpperCase();
  return st !== "DISCONNECTED" && st !== "INACTIVE" && st !== "LEFT" && st !== "KICKED";
};

function parseBigIntSafe(val: unknown): bigint | null {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  if (!/^\d+$/.test(s)) return null;
  try {
    return BigInt(s);
  } catch {
    return null;
  }
}

function stripHtmlForPlain(html: string): string {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .trim();
}

async function resolveUserAndProjects(uidBig: bigint) {
  let dbUser: any = await prisma.user.findFirst({
    where: { telegramUserId: uidBig } as any,
  });

  if (!dbUser) {
    dbUser = await prisma.user.findFirst({
      where: { telegramUserId: String(uidBig) } as any,
    });
  }

  if (!dbUser) return { dbUser: null, projects: [] as any[] };

  let projects: any[] = await prisma.project.findMany({
    where: { ownerId: dbUser.id } as any,
    include: { channels: true },
  });

  if (projects.length === 0) {
    try {
      const created = await prisma.project.create({
        data: {
          name: "Основний проєкт",
          owner: { connect: { id: dbUser.id } },
        } as any,
        include: { channels: true },
      });
      projects = [created];
    } catch {}
  }

  return { dbUser, projects };
}

async function sendFormattedToChat(
  bot: Bot,
  chatId: string,
  text: string,
  media: string | InputFile | null,
  replyMarkup?: InlineKeyboard
) {
  const clean = text || "";
  const hasHtmlTags = /<\/?(b|strong|i|em|u|ins|s|strike|del|code|pre|tg-spoiler|a)\b/i.test(clean);

  const sendWithMode = async (parseMode?: "HTML") => {
    if (media) {
      return await bot.api.sendPhoto(chatId, media, {
        caption: clean.slice(0, 1024),
        parse_mode: parseMode,
        reply_markup: replyMarkup,
      });
    }
    return await bot.api.sendMessage(chatId, clean, {
      parse_mode: parseMode,
      reply_markup: replyMarkup,
    });
  };

  if (hasHtmlTags) {
    try {
      return await sendWithMode("HTML");
    } catch {
      const fallbackText = stripHtmlForPlain(clean);
      if (media) {
        return await bot.api.sendPhoto(chatId, media, {
          caption: fallbackText.slice(0, 1024),
          reply_markup: replyMarkup,
        });
      }
      return await bot.api.sendMessage(chatId, fallbackText, {
        reply_markup: replyMarkup,
      });
    }
  }

  return await sendWithMode(undefined);
}

export function startWebServer(bot: Bot) {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;
  const publicDir = path.join(process.cwd(), "public");

  app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id");
    if (req.method === "OPTIONS") return res.status(204).end();
    next();
  });

  app.use(express.json({ limit: "25mb" }));
  app.use(express.static(publicDir));

  app.get("/health", (_req, res) => {
    res.json({ ok: true, time: new Date().toISOString() });
  });

  app.get("/", (_req, res) => {
    const indexPath = path.join(publicDir, "index.html");
    if (fs.existsSync(indexPath)) {
      return res.sendFile(indexPath);
    }
    res.status(404).send("public/index.html не знайдено");
  });

  // --- OAUTH / MCP DISCOVERY ДЛЯ CHATGPT ---
  app.get("/.well-known/oauth-authorization-server", (req, res) => {
    const baseUrl = (process.env.MINI_APP_URL || `https://${req.get("host")}`).replace(/\/$/, "");
    res.json({
      issuer: baseUrl,
      authorization_endpoint: `${baseUrl}/oauth/authorize`,
      token_endpoint: `${baseUrl}/oauth/token`,
      registration_endpoint: `${baseUrl}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256", "plain"],
    });
  });

  app.post("/oauth/register", (req, res) => {
    res.status(201).json({
      client_id: "publisher-bot-chatgpt",
      client_secret: "public-mcp-client",
      redirect_uris: req.body?.redirect_uris || [],
    });
  });

  app.get("/oauth/authorize", async (req, res) => {
    const { redirect_uri, state } = req.query as Record<string, string>;
    const code = crypto.randomBytes(16).toString("hex");
    if (redirect_uri) {
      const url = new URL(redirect_uri);
      url.searchParams.set("code", code);
      if (state) url.searchParams.set("state", state);
      return res.redirect(url.toString());
    }
    res.send("Авторизацію підтверджено. Можете закрити вікно.");
  });

  app.post("/oauth/token", (req, res) => {
    const accessToken = crypto.randomBytes(24).toString("hex");
    res.json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 86400 * 30,
    });
  });

  // --- MCP ENDPOINT ДЛЯ CHATGPT (/mcp) ---
  app.post("/mcp", async (req, res) => {
    const { id, method, params } = req.body || {};
    const authHeader = req.headers.authorization || "";
    const sessionKey =
      (req.headers["mcp-session-id"] as string) ||
      authHeader.replace(/^Bearer\s+/i, "").trim() ||
      "default-chatgpt-session";

    const replyRpc = (result: any) => res.json({ jsonrpc: "2.0", id: id ?? null, result });
    const replyErr = (code: number, message: string) =>
      res.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

    try {
      if (method === "initialize") {
        res.setHeader("Mcp-Session-Id", sessionKey);
        return replyRpc({
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "Publisher Bot", version: "2.0.0" },
        });
      }

      if (method === "notifications/initialized") {
        return res.status(204).end();
      }

      if (method === "tools/list") {
        return replyRpc({
          tools: [
            {
              name: "get_projects_and_channels",
              description: "Отримати список проєктів та підключених Telegram-каналів користувача",
              inputSchema: { type: "object", properties: {} },
            },
            {
              name: "get_pending_miniapp_tasks",
              description: "Отримати задачі/брифінги, передані користувачем з Mini App",
              inputSchema: { type: "object", properties: {} },
            },
            {
              name: "get_content_plan",
              description: "Переглянути чернетки, заплановані та опубліковані пости в базі бота",
              inputSchema: { type: "object", properties: {} },
            },
            {
              name: "create_post",
              description:
                "Зберегти пост у чернетку (publishNow: false), запланувати на час (scheduledAtText) або опублікувати одразу в канал (publishNow: true)",
              inputSchema: {
                type: "object",
                properties: {
                  text: { type: "string", description: "Текст поста (підтримує HTML-теги Telegram)" },
                  channelIds: { type: "array", items: { type: "string" } },
                  imageUrl: { type: "string" },
                  scheduledAtText: { type: "string", description: "Час у форматі ДД.ММ ГГ:ХХ" },
                  publishNow: {
                    type: "boolean",
                    description: "true — опублікувати в канал зараз, false — зберегти в чернетку",
                  },
                },
                required: ["text"],
              },
            },
            {
              name: "delete_post",
              description: "Видалити пост за його publicId",
              inputSchema: {
                type: "object",
                properties: { publicId: { type: "string" } },
                required: ["publicId"],
              },
            },
          ],
        });
      }

      if (method === "tools/call") {
        const toolName = params?.name;
        const args = params?.arguments || {};

        let telegramUserId = mcpSessions.get(sessionKey);
        if (!telegramUserId && mcpSessions.size >= 1) {
          telegramUserId = Array.from(mcpSessions.values())[mcpSessions.size - 1];
        }

        if (!telegramUserId) {
          const linkCode = crypto.randomBytes(8).toString("hex");
          pendingMcpLinks.set(linkCode, { sessionId: sessionKey, createdAt: Date.now() });

          let botUsername = process.env.BOT_USERNAME || "";
          if (!botUsername) {
            try {
              const me = await bot.api.getMe();
              botUsername = me.username || "";
            } catch {}
          }

          const confirmUrl = `https://t.me/${botUsername}?start=mcp_${linkCode}`;
          return replyRpc({
            content: [
              {
                type: "text",
                text:
                  `🔐 Потрібно підтвердити підключення до Telegram.\n\n` +
                  `Відкрийте посилання та натисніть «Start» у боті:\n${confirmUrl}\n\n` +
                  `Після підтвердження поверніться сюди й повторіть запит.`,
              },
            ],
          });
        }

        const uidBig = parseBigIntSafe(telegramUserId);
        if (!uidBig) {
          return replyRpc({ content: [{ type: "text", text: "Некоректний Telegram ID." }] });
        }

        const { dbUser, projects } = await resolveUserAndProjects(uidBig);
        if (!dbUser) {
          return replyRpc({
            content: [{ type: "text", text: "Користувача не знайдено. Натисніть /start у боті." }],
          });
        }

        if (toolName === "get_projects_and_channels") {
          const summary = projects.map((p) => ({
            projectId: p.id,
            name: p.name,
            channels: (p.channels || []).map((c: any) => ({
              id: c.id,
              title: c.title,
              status: c.status,
            })),
          }));
          return replyRpc({ content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] });
        }

        if (toolName === "get_pending_miniapp_tasks") {
          const queue = mcpTasksByUser.get(String(telegramUserId)) || [];
          return replyRpc({ content: [{ type: "text", text: JSON.stringify(queue, null, 2) }] });
        }

        if (toolName === "get_content_plan") {
          const posts = await prisma.post.findMany({
            where: { authorId: dbUser.id } as any,
            orderBy: { createdAt: "desc" } as any,
            take: 40,
          });
          const formatted = posts.map((p: any) => ({
            publicId: p.publicId,
            status: p.status,
            scheduledAt: p.options?.scheduledAtText || null,
            publishedAt: p.options?.publishedAtText || null,
            text: stripHtmlForPlain(p.text || "").slice(0, 140),
          }));
          return replyRpc({ content: [{ type: "text", text: JSON.stringify(formatted, null, 2) }] });
        }

        if (toolName === "create_post") {
          const project = projects[0];
          if (!project) {
            return replyRpc({ content: [{ type: "text", text: "Проєкт не знайдено." }] });
          }

          const activeChannels = projects.flatMap((p) =>
            (p.channels || []).filter(isPublishableChannel)
          );
          const targetChannels =
            Array.isArray(args.channelIds) && args.channelIds.length > 0
              ? activeChannels.filter((c: any) => args.channelIds.includes(String(c.id)))
              : activeChannels;

          const cleanText = String(args.text || "").trim();
          const publicId = Math.random().toString(36).substring(2, 10);
          const hasImage = Boolean(args.imageUrl);

          if (args.scheduledAtText) {
            await prisma.post.create({
              data: {
                publicId,
                text: cleanText,
                contentType: hasImage ? "PHOTO" : "TEXT",
                status: "SCHEDULED",
                options: {
                  scheduledAtText: String(args.scheduledAtText).trim(),
                  photoUrl: args.imageUrl || null,
                  channelIds: targetChannels.map((c: any) => String(c.id)),
                  source: "mcp",
                },
                project: { connect: { id: project.id } },
                author: { connect: { id: dbUser.id } },
              } as any,
            });

            return replyRpc({
              content: [
                {
                  type: "text",
                  text: `⏰ Пост заплановано на ${args.scheduledAtText} (ID: ${publicId}).`,
                },
              ],
            });
          }

          if (args.publishNow === true) {
            if (targetChannels.length === 0) {
              return replyRpc({
                content: [{ type: "text", text: "⚠️ Немає активних каналів для публікації." }],
              });
            }

            let count = 0;
            for (const ch of targetChannels) {
              try {
                await sendFormattedToChat(
                  bot,
                  getChatId(ch),
                  cleanText,
                  args.imageUrl ? toTelegramMedia(args.imageUrl) : null
                );
                count++;
              } catch (e) {
                console.error("MCP publish error:", e);
              }
            }

            await prisma.post.create({
              data: {
                publicId,
                text: cleanText,
                contentType: hasImage ? "PHOTO" : "TEXT",
                status: "PUBLISHED",
                options: {
                  photoUrl: args.imageUrl || null,
                  source: "mcp",
                  channelIds: targetChannels.map((c: any) => String(c.id)),
                  publishedAtText: new Date().toLocaleString("uk-UA", {
                    day: "2-digit",
                    month: "2-digit",
                    hour: "2-digit",
                    minute: "2-digit",
                  }),
                },
                project: { connect: { id: project.id } },
                author: { connect: { id: dbUser.id } },
              } as any,
            });

            return replyRpc({
              content: [{ type: "text", text: `✅ Пост опубліковано у ${count} канал(ів).` }],
            });
          }

          await prisma.post.create({
            data: {
              publicId,
              text: cleanText,
              contentType: hasImage ? "PHOTO" : "TEXT",
              status: "DRAFT",
              options: {
                photoUrl: args.imageUrl || null,
                channelIds: targetChannels.map((c: any) => String(c.id)),
                source: "mcp",
              },
              project: { connect: { id: project.id } },
              author: { connect: { id: dbUser.id } },
            } as any,
          });

          return replyRpc({
            content: [{ type: "text", text: `📝 Чернетку збережено в базу бота (ID: ${publicId}).` }],
          });
        }

        if (toolName === "delete_post") {
          const post: any = await prisma.post.findFirst({
            where: { publicId: String(args.publicId) } as any,
          });
          if (!post) {
            return replyRpc({ content: [{ type: "text", text: "Пост не знайдено." }] });
          }
          await prisma.post.delete({ where: { id: post.id } as any });
          return replyRpc({ content: [{ type: "text", text: "🗑 Пост видалено." }] });
        }

        return replyErr(-32601, `Невідомий інструмент: ${toolName}`);
      }

      return replyErr(-32601, `Метод не підтримується: ${method}`);
    } catch (err: any) {
      console.error("MCP error:", err);
      return replyErr(-32603, err.message);
    }
  });

  // --- MINI APP API ---
  app.get("/api/mcp-status", async (req, res) => {
    try {
      const uidBig = parseBigIntSafe(req.query.userId);
      const baseUrl = (process.env.MINI_APP_URL || `https://${req.get("host")}`).replace(/\/$/, "");
      const mcpUrl = `${baseUrl}/mcp`;

      let connectedSessions = 0;
      if (uidBig) {
        const targetUid = String(uidBig);
        for (const [, mappedUid] of mcpSessions.entries()) {
          if (String(mappedUid) === targetUid) connectedSessions++;
        }
      }

      const pendingTasks = uidBig ? mcpTasksByUser.get(String(uidBig)) || [] : [];

      res.json({
        ok: true,
        connected: connectedSessions > 0,
        mcpUrl,
        authType: "OAuth",
        clientId: "publisher-bot-chatgpt",
        clientSecret: "public-mcp-client",
        connectedSessions,
        pendingTasksCount: pendingTasks.length,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/mcp-task", async (req, res) => {
    try {
      const { userId, prompt, style, imageUrl, channelIds } = req.body || {};
      const cleanPrompt = String(prompt || "").trim();
      if (!cleanPrompt) {
        return res.status(400).json({ error: "Введи задачу для ChatGPT" });
      }
      const key = String(userId || "anon");
      const list = mcpTasksByUser.get(key) || [];
      const task = {
        id: crypto.randomBytes(5).toString("hex"),
        prompt: cleanPrompt,
        style: String(style || "hype"),
        imageUrl: imageUrl || null,
        channelIds: Array.isArray(channelIds) ? channelIds : [],
        createdAt: new Date().toISOString(),
      };
      list.unshift(task);
      mcpTasksByUser.set(key, list.slice(0, 20));
      res.json({ ok: true, task });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/ai-image", async (req, res) => {
    try {
      const prompt = String(req.body?.prompt || "").trim();
      if (!prompt) {
        return res.status(400).json({ error: "Введи ідею для фото" });
      }

      const seed = Math.floor(Math.random() * 100000);
      const encoded = encodeURIComponent(
        `${prompt}, minimalist high contrast editorial photography, clean composition`
      );
      const photoUrl = `https://image.pollinations.ai/prompt/${encoded}?seed=${seed}&width=1024&height=1024&nologo=true`;

      res.json({ ok: true, photoUrl });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/init", async (req, res) => {
    try {
      const rawUserId = String(req.query.userId || "");
      const uidBig = parseBigIntSafe(rawUserId);

      let botUsername = process.env.BOT_USERNAME || "";
      if (!botUsername) {
        try {
          const me = await Promise.race([
            bot.api.getMe(),
            new Promise<any>((_, reject) => setTimeout(() => reject(new Error("timeout")), 2500)),
          ]);
          botUsername = me?.username || "";
        } catch {}
      }

      if (!uidBig) {
        return res.json({
          botUsername,
          telegramUserId: rawUserId || null,
          mcpConnected: false,
          projects: [],
          channels: [],
          scheduledPosts: [],
          draftPosts: [],
          publishedPosts: [],
        });
      }

      let mcpConnected = false;
      for (const [, mappedUid] of mcpSessions.entries()) {
        if (String(mappedUid) === String(uidBig)) {
          mcpConnected = true;
          break;
        }
      }

      const { dbUser, projects: rawProjects } = await resolveUserAndProjects(uidBig);
      if (!dbUser) {
        return res.json({
          botUsername,
          telegramUserId: rawUserId,
          mcpConnected,
          projects: [],
          channels: [],
          scheduledPosts: [],
          draftPosts: [],
          publishedPosts: [],
        });
      }

      const projects = rawProjects.map((p: any) => ({
        id: String(p.id),
        name: p.name || "Основний проєкт",
        channelsCount: (p.channels || []).filter(isPublishableChannel).length,
      }));

      const seenChannelIds = new Set<string>();
      const channels = rawProjects.flatMap((p: any) =>
        (p.channels || [])
          .filter((ch: any) => String(ch?.status || "").toUpperCase() !== "DISCONNECTED")
          .filter((ch: any) => {
            const cid = String(ch.id);
            if (seenChannelIds.has(cid)) return false;
            seenChannelIds.add(cid);
            return true;
          })
          .map((ch: any) => ({
            id: String(ch.id),
            projectId: String(p.id),
            chatId: getChatId(ch),
            title: ch.title || getChatId(ch) || "Канал",
            status: ch.status || "ACTIVE",
            canPublish: isPublishableChannel(ch),
          }))
      );

      const allPosts = await prisma.post.findMany({
        where: { authorId: dbUser.id } as any,
        orderBy: { createdAt: "desc" } as any,
        take: 80,
      });

      const mapPost = (p: any) => ({
        publicId: p.publicId,
        text: p.text || "",
        status: String(p.status || "").toUpperCase(),
        scheduledAtText: (p.options as any)?.scheduledAtText || "Без часу",
        publishedAtText: (p.options as any)?.publishedAtText || "",
        source: (p.options as any)?.source || "bot",
        projectId: String(p.projectId),
        channelIds: Array.isArray((p.options as any)?.channelIds)
          ? (p.options as any).channelIds.map((id: any) => String(id))
          : [],
        hasPhoto: Boolean(
          (p.options as any)?.photoId ||
            (p.options as any)?.photoBase64 ||
            (p.options as any)?.photoUrl
        ),
        photoUrl: (p.options as any)?.photoUrl || null,
        buttons: Array.isArray((p.options as any)?.buttons)
          ? (p.options as any).buttons
          : [],
      });

      const scheduledPosts = allPosts
        .filter((p: any) => String(p.status || "").toUpperCase() === "SCHEDULED")
        .map(mapPost);
      const draftPosts = allPosts
        .filter((p: any) => String(p.status || "").toUpperCase() === "DRAFT")
        .map(mapPost);
      const publishedPosts = allPosts
        .filter((p: any) => String(p.status || "").toUpperCase() === "PUBLISHED")
        .slice(0, 30)
        .map(mapPost);

      res.json({
        botUsername,
        telegramUserId: rawUserId,
        mcpConnected,
        projects,
        channels,
        scheduledPosts,
        draftPosts,
        publishedPosts,
      });
    } catch (err: any) {
      console.error("API /init error:", err);
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/test-post", async (req, res) => {
    try {
      const uidBig = parseBigIntSafe(req.body?.userId);
      const { channelIds } = req.body || {};
      if (!uidBig) return res.status(400).json({ error: "Не передано userId" });

      const { dbUser, projects } = await resolveUserAndProjects(uidBig);
      if (!dbUser) return res.status(404).json({ error: "Натисни /start у боті" });

      const allActive = projects.flatMap((p) => (p.channels || []).filter(isPublishableChannel));
      const targets =
        Array.isArray(channelIds) && channelIds.length > 0
          ? allActive.filter((ch) => channelIds.includes(String(ch.id)))
          : allActive;

      if (targets.length === 0) {
        return res.status(400).json({ error: "Немає активних каналів. Підключи канал у боті" });
      }

      let success = 0;
      let lastError = "";
      for (const ch of targets) {
        try {
          await bot.api.sendMessage(
            getChatId(ch),
            "🛠 <b>PUBLISHER // MONO</b> — тестова публікація пройшла успішно.",
            { parse_mode: "HTML" }
          );
          success++;
        } catch (e: any) {
          lastError = e.description || e.message;
        }
      }

      if (success === 0) {
        return res.status(500).json({ error: `Telegram не прийняв тест: ${lastError}` });
      }
      res.json({ ok: true, successCount: success });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/posts", async (req, res) => {
    try {
      const {
        userId,
        projectId,
        text,
        photoBase64,
        photoUrl,
        buttons,
        channelIds,
        action,
        scheduledAtText,
      } = req.body || {};

      const uidBig = parseBigIntSafe(userId);
      if (!uidBig) return res.status(400).json({ error: "Відкрий застосунок через Telegram" });
      if (!String(text || "").trim() && !photoBase64 && !photoUrl) {
        return res.status(400).json({ error: "Додай текст або фото" });
      }

      const { dbUser, projects } = await resolveUserAndProjects(uidBig);
      if (!dbUser) return res.status(404).json({ error: "Спочатку натисни /start у боті" });

      const project =
        projects.find((p) => String(p.id) === String(projectId)) || projects[0];
      if (!project) return res.status(404).json({ error: "Проєкт не знайдено" });

      const cleanButtons = Array.isArray(buttons)
        ? buttons.filter((b: any) => b.text?.trim() && b.url?.startsWith("http"))
        : [];

      const publicId = Math.random().toString(36).substring(2, 10);
      const hasMedia = Boolean(photoBase64 || photoUrl);
      const normalizedAction = String(action || "publish").toLowerCase();

      if (normalizedAction === "draft") {
        await prisma.post.create({
          data: {
            publicId,
            text: text || "",
            contentType: hasMedia ? "PHOTO" : "TEXT",
            status: "DRAFT",
            options: {
              buttons: cleanButtons,
              channelIds: channelIds || [],
              photoBase64: photoBase64 || null,
              photoUrl: photoUrl || null,
              source: "mono-app",
            },
            project: { connect: { id: project.id } },
            author: { connect: { id: dbUser.id } },
          } as any,
        });
        return res.json({ ok: true, publicId, status: "DRAFT" });
      }

      if (normalizedAction === "schedule") {
        await prisma.post.create({
          data: {
            publicId,
            text: text || "",
            contentType: hasMedia ? "PHOTO" : "TEXT",
            status: "SCHEDULED",
            options: {
              scheduledAtText: String(scheduledAtText || "").trim() || "Без часу",
              buttons: cleanButtons,
              channelIds: channelIds || [],
              photoBase64: photoBase64 || null,
              photoUrl: photoUrl || null,
              source: "mono-app",
            },
            project: { connect: { id: project.id } },
            author: { connect: { id: dbUser.id } },
          } as any,
        });
        return res.json({ ok: true, publicId, status: "SCHEDULED" });
      }

      const allPublishable = projects.flatMap((p) =>
        (p.channels || []).filter(isPublishableChannel)
      );
      const targetChannels =
        Array.isArray(channelIds) && channelIds.length > 0
          ? allPublishable.filter((ch) => channelIds.includes(String(ch.id)))
          : allPublishable;

      if (targetChannels.length === 0) {
        return res.status(400).json({ error: "Немає активних каналів для публікації" });
      }

      const channelKb = new InlineKeyboard();
      cleanButtons.forEach((b: any) => channelKb.url(b.text, b.url).row());

      let successCount = 0;
      let savedPhotoId: string | null = null;
      let lastError = "";

      for (const ch of targetChannels) {
        try {
          const media = savedPhotoId || toTelegramMedia(photoUrl || photoBase64);
          const sent: any = await sendFormattedToChat(
            bot,
            getChatId(ch),
            text || "",
            hasMedia ? media : null,
            cleanButtons.length > 0 ? channelKb : undefined
          );
          if (!savedPhotoId && sent?.photo?.length) {
            savedPhotoId = sent.photo[sent.photo.length - 1].file_id;
          }
          successCount++;
        } catch (err: any) {
          console.error("Помилка відправки в канал:", ch.title, err);
          lastError = err.description || err.message || "Помилка Telegram";
        }
      }

      if (successCount === 0) {
        return res.status(500).json({ error: `Telegram не прийняв пост: ${lastError}` });
      }

      await prisma.post.create({
        data: {
          publicId,
          text: text || "",
          contentType: hasMedia ? "PHOTO" : "TEXT",
          status: "PUBLISHED",
          options: {
            buttons: cleanButtons,
            photoId: savedPhotoId,
            channelIds: targetChannels.map((ch: any) => String(ch.id)),
            source: "mono-app",
            publishedAtText: new Date().toLocaleString("uk-UA", {
              day: "2-digit",
              month: "2-digit",
              hour: "2-digit",
              minute: "2-digit",
            }),
          },
          project: { connect: { id: project.id } },
          author: { connect: { id: dbUser.id } },
        } as any,
      });

      res.json({ ok: true, publicId, successCount, status: "PUBLISHED" });
    } catch (err: any) {
      console.error("API /posts error:", err);
      res.status(500).json({ error: err.message });
    }
  });

  app.patch("/api/posts/:publicId", async (req, res) => {
    try {
      const { publicId } = req.params;
      const { text, scheduledAtText } = req.body || {};

      const post: any = await prisma.post.findFirst({ where: { publicId } as any });
      if (!post) return res.status(404).json({ error: "Пост не знайдено" });

      const currentOptions =
        typeof post.options === "object" && post.options !== null ? post.options : {};

      await prisma.post.update({
        where: { id: post.id } as any,
        data: {
          text: text !== undefined ? text : post.text,
          options: {
            ...currentOptions,
            scheduledAtText:
              scheduledAtText !== undefined
                ? scheduledAtText
                : currentOptions.scheduledAtText,
          },
        } as any,
      });

      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/posts/:publicId/publish", async (req, res) => {
    try {
      const { publicId } = req.params;
      const uidBig = parseBigIntSafe(req.body?.userId);

      const post: any = await prisma.post.findFirst({ where: { publicId } as any });
      if (!post) return res.status(404).json({ error: "Пост не знайдено" });

      const { projects } = uidBig
        ? await resolveUserAndProjects(uidBig)
        : { projects: [] as any[] };

      const activeChannels = projects.flatMap((p) =>
        (p.channels || []).filter(isPublishableChannel)
      );
      if (activeChannels.length === 0) {
        return res.status(400).json({ error: "Немає активних каналів" });
      }

      const options: any = post.options || {};
      const targetIds: string[] = Array.isArray(options.channelIds) ? options.channelIds : [];
      const targets =
        targetIds.length > 0
          ? activeChannels.filter((ch) => targetIds.includes(String(ch.id)))
          : activeChannels;

      const channelKb = new InlineKeyboard();
      if (Array.isArray(options.buttons)) {
        options.buttons.forEach((b: any) => channelKb.url(b.text, b.url).row());
      }

      let successCount = 0;
      let lastError = "";
      for (const ch of targets) {
        try {
          const media = options.photoId || toTelegramMedia(options.photoUrl || options.photoBase64);
          await sendFormattedToChat(
            bot,
            getChatId(ch),
            post.text || "",
            media ? (media as string | InputFile) : null,
            options.buttons?.length ? channelKb : undefined
          );
          successCount++;
        } catch (err: any) {
          lastError = err.description || err.message;
        }
      }

      if (successCount === 0) {
        return res.status(500).json({ error: `Не вдалося опублікувати: ${lastError}` });
      }

      await prisma.post.update({
        where: { id: post.id } as any,
        data: {
          status: "PUBLISHED",
          options: {
            ...options,
            channelIds: targets.map((ch: any) => String(ch.id)),
            publishedAtText: new Date().toLocaleString("uk-UA", {
              day: "2-digit",
              month: "2-digit",
              hour: "2-digit",
              minute: "2-digit",
            }),
          },
        } as any,
      });

      res.json({ ok: true, successCount });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/posts/:publicId", async (req, res) => {
    try {
      const { publicId } = req.params;
      const post: any = await prisma.post.findFirst({ where: { publicId } as any });
      if (!post) return res.status(404).json({ error: "Пост не знайдено" });

      await prisma.post.delete({ where: { id: post.id } as any });
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.listen(PORT, () => {
    console.log(`🌐 Mini App + MCP сервер запущено на http://localhost:${PORT}`);
  });
}