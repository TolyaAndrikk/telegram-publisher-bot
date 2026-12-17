import { prisma } from "../db.js";  
  
interface TelegramUser {  
 id: number;  
 first_name: string;  
 last_name?: string;  
 username?: string;  
 language_code?: string;  
}  
  
export async function registerUserAndProject(from: TelegramUser) {  
 try {  
 const db = prisma as any;  
  
 const user = await db.user.upsert({  
 where: {  
 telegramUserId: BigInt(from.id),  
 },  
 update: {  
 username: from.username || null,  
 firstName: from.first_name,  
 lastName: from.last_name || null,  
 language: from.language_code ?? "uk",  
 },  
 create: {  
 telegramUserId: BigInt(from.id),  
 username: from.username || null,  
 firstName: from.first_name,  
 lastName: from.last_name || null,  
 language: from.language_code ?? "uk",  
 },  
 });  
  
 const ownedCount = await db.project.count({  
 where: {  
 ownerId: user.id,  
 },  
 });  
  
 if (ownedCount === 0) {  
 await db.project.create({  
 data: {  
 name: "Мій перший проєкт",  
 timezone: process.env.DEFAULT_TIMEZONE ?? "Europe/Kyiv",  
 ownerId: user.id,  
 members: {  
 create: { userId: user.id, role: "OWNER" },  
 },  
 },  
 });  
 console.log(`Створено перший проєкт для користувача ${from.id}`);  
 }  
  
 return user;  
 } catch (error) {  
 console.error("ПОМИЛКА ПРИ РЕЄСТРАЦІЇ ТА СТВОРЕННІ ПРОЄКТУ:", error);  
 }  
}
