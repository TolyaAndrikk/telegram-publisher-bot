import { prisma } from "../db.js";  
  
// 1. Отримати проєкти, де користувач має доступ (OWNER, ADMIN, EDITOR)  
export async function getUserProjects(telegramUserId: bigint) {  
 const db = prisma as any;  
   
const user = await db.user.findUnique({  
 where: { telegramUserId: telegramUserId },  
 include: {  
 memberships: {  
 include: {  
 project: {  
 include: {  
 channels: {  
 where: {  
 status: { in: ["ACTIVE", "ACTIVE_LIMITED"] }  
 }  
 }  
 }  
 }  
 }  
 },  
 ownedProjects: {  
 include: {  
 channels: {  
 where: {  
 status: { in: ["ACTIVE", "ACTIVE_LIMITED"] }  
 }  
 }  
 }  
 }  
 }  
 });  
  
 if (!user) return [];  
  
 // Збираємо проєкти власника та ті, де він є учасником з відповідною роллю  
 const projectsMap = new Map();  
  
 user.ownedProjects.forEach((p: any) => projectsMap.set(p.id, p));  
 user.memberships.forEach((m: any) => {  
 if (["OWNER", "ADMIN", "EDITOR"].includes(m.role)) {  
 projectsMap.set(m.project.id, m.project);  
 }  
 });  
  
 return Array.from(projectsMap.values());  
}
