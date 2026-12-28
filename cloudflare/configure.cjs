const fs = require("node:fs");
const path = require("node:path");
const {endpoint} = require("../desktop/cloud-session.cjs");
const file = path.join(__dirname,"../desktop/worker.json");
const current = JSON.parse(fs.readFileSync(file,"utf8"));
const supplied = process.argv[2] || process.env.DSTREAM_WORKER_URL;
try {
  const url = (supplied || current.url).trim().replace(/\/$/,"");
  endpoint(url);
  if (["seunome","seu-subdominio"].includes(new URL(url).hostname.split(".")[1])) {
    console.error("Essa URL é um exemplo. Copie a URL https://...workers.dev impressa pelo Wrangler após o deploy.");
    process.exitCode = 1;
    return;
  }
  if (supplied) fs.writeFileSync(file,JSON.stringify({url},null,2)+"\n");
  console.log("Sinalização Cloudflare:",url);
} catch {
  console.error("Configure o endereço público do Worker antes de empacotar. Exemplo: npm run cloudflare:configure -- https://dstream-signal.seu-subdominio.workers.dev");
  process.exitCode = 1;
}
