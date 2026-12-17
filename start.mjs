import { spawn } from "child_process";
import fs from "fs";
import path from "path";

const envPath = path.join(process.cwd(), ".env");
let botProcess = null;

console.log("⏳ Піднімаю HTTPS-тунель...");

const tunnel = spawn("npx", ["cloudflared", "tunnel", "--url", "http://localhost:3000"], {
  shell: true,
});

const handleOutput = (data) => {
  const text = data.toString();
  const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);

  if (match && !botProcess) {
    const url = match[0];
    console.log(`🌐 Тунель готовий: ${url}`);

    // Автоматично оновлюємо MINI_APP_URL у .env
    let envContent = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
    if (/^MINI_APP_URL=.*/m.test(envContent)) {
      envContent = envContent.replace(/^MINI_APP_URL=.*/m, `MINI_APP_URL=${url}`);
    } else {
      envContent += `\nMINI_APP_URL=${url}\n`;
    }
    fs.writeFileSync(envPath, envContent, "utf8");

    console.log("🚀 Запускаю бота...");
    botProcess = spawn("npx", ["tsx", "watch", "src/bot.ts"], {
      shell: true,
      stdio: "inherit",
      env: { ...process.env, MINI_APP_URL: url },
    });
  }
};

tunnel.stdout.on("data", handleOutput);
tunnel.stderr.on("data", handleOutput);

process.on("SIGINT", () => {
  tunnel.kill();
  if (botProcess) botProcess.kill();
  process.exit();
});