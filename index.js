/**
 * index.js (updated)
 * WhatsApp Group Bot (Baileys) - handle QR from connection.update (printQRInTerminal deprecated)
 */

const {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason
} = require("@whiskeysockets/baileys");
const qrcode = require("qrcode-terminal");
const fs = require("fs");
const path = require("path");
const pino = require("pino");
const schedule = require("node-schedule");
const sharp = require("sharp");
const autoCooldown = new Map();
const AUTO_COOLDOWN_TIME = 40000; // 1 menit
const antiSpam = new Map(); // simpan data aktivitas user
const SPAM_WINDOW = 30000; // waktu dalam ms (5 detik)
const SPAM_LIMIT = 1; // batas pesan per window
let botActive = true; // default bot nyala


// File paths
const JADWAL_FILE = path.join(__dirname, "jadwal.json");
const REMINDER_FILE = path.join(__dirname, "reminder.json");

const { downloadContentFromMessage } = require("@whiskeysockets/baileys");
const streamToBuffer = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};

// Helpers
function readJSON(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    console.error("Gagal baca JSON:", file, e);
    return null;
  }
}
function writeJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
}

// Scheduler map
const scheduledJobs = new Map();
async function sendReminder(reminder, sock) {
  try {
    const metadata = await sock.groupMetadata(reminder.groupId);
    const mentions = (metadata.participants || []).map(p => p.id);

    const text = `🔔 *Reminder*\n${reminder.text}\n⏰ ${new Date(reminder.datetime).toLocaleString("id-ID")}`;
    await sock.sendMessage(reminder.groupId, { text, mentions });

    const all = readJSON(REMINDER_FILE) || [];
    const idx = all.findIndex(r => r.id === reminder.id);
    if (idx !== -1) {
      all[idx].sent = true;
      writeJSON(REMINDER_FILE, all);
    }

    if (scheduledJobs.has(reminder.id)) {
      scheduledJobs.get(reminder.id).cancel();
      scheduledJobs.delete(reminder.id);
    }
  } catch (e) {
    console.error("Gagal kirim reminder:", e);
  }
}
function scheduleReminder(reminder, sock) {
  const dt = new Date(reminder.datetime);
  if (isNaN(dt)) return;
  if (dt <= new Date() && !reminder.sent) {
    sendReminder(reminder, sock);
    return;
  }
  const job = schedule.scheduleJob(dt, async () => {
    await sendReminder(reminder, sock);
  });
  scheduledJobs.set(reminder.id, job);
}

const ACTIVITY_FILE = path.join(__dirname, "activity.json");

function readActivity() {
  try {
    if (!fs.existsSync(ACTIVITY_FILE)) return {};
    return JSON.parse(fs.readFileSync(ACTIVITY_FILE, "utf8"));
  } catch (e) {
    console.error("Gagal baca activity.json:", e);
    return {};
  }
}

function writeActivity(data) {
  fs.writeFileSync(ACTIVITY_FILE, JSON.stringify(data, null, 2), "utf8");
}


// Main
async function startBot() {
  const sessionPath = path.join(__dirname, "session");
  if (!fs.existsSync(sessionPath)) fs.mkdirSync(sessionPath);

  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
  const { version } = await fetchLatestBaileysVersion();

  // NOTE: printQRInTerminal is removed (deprecated). We handle update.qr manually below.
  const sock = makeWASocket({
    version,
    logger: pino({ level: "silent" }),
    auth: state
  });

  // save creds
  sock.ev.on("creds.update", saveCreds);

  // connection updates (handle QR here)
  sock.ev.on("connection.update", update => {
    const { connection, lastDisconnect, qr } = update;

    // Handle QR - generate and show it
    if (qr) {
      qrcode.generate(qr, { small: true });
      console.log("QR code generated — scan using WhatsApp (Linked Devices > Link a device).");
    }

    if (connection === "close") {
      const reason = lastDisconnect?.error?.output?.statusCode;
      console.log("Koneksi ditutup. Reason:", reason);
      if (reason !== DisconnectReason.loggedOut) {
        console.log("Mencoba reconnect...");
        startBot();
      } else {
        console.log("Terjadi logout. Hapus folder session kalau ingin login ulang.");
      }
    } else if (connection === "open") {
      console.log("✅ Bot terhubung ke WhatsApp!");
      // schedule pending reminders
      const reminders = readJSON(REMINDER_FILE) || [];
      reminders.forEach(r => { if (!r.sent) scheduleReminder(r, sock); });
    }
  });

  // message handler
  sock.ev.on("messages.upsert", async ({ messages }) => {
    try {
      const m = messages[0];
      if (!m.message || m.key.fromMe) return;

      const from = m.key.remoteJid;
      const isGroup = from.endsWith("@g.us");

      const text =
        m.message.conversation ||
        m.message.extendedTextMessage?.text ||
        m.message.imageMessage?.caption ||
        "";

      if (!text) return;
      const trimmedText = text.trim();
      const prefix = "/";
      const isCommand = trimmedText.startsWith(prefix);
      const args = isCommand ? trimmedText.slice(1).trim().split(" ") : [];
      const command = isCommand ? args.shift().toLowerCase() : null;
      const content = args.join(" ").trim();

      if (!m.key.fromMe && isGroup && m.message) {
        const metadata = await sock.groupMetadata(from);
        const senderId = m.key.participant || m.key.remoteJid;
        const activity = readActivity();
      
        activity[senderId] = (activity[senderId] || 0) + 1;
      
        // simpan ke file
        writeActivity(activity);
      }      

      // Ambil isi pesan
      const msg = m.message?.conversation 
      || m.message?.extendedTextMessage?.text 
      || "";
      const isCmd = msg.startsWith("/"); // hanya hitung command
      const sender = m.key.participant || m.key.remoteJid;
      const now = Date.now();

      // Kalau BUKAN command → jangan dihitung
      if (isCmd) {

        // Inisialisasi data sender jika belum ada
        if (!antiSpam.has(sender)) {
            antiSpam.set(sender, []);
        }

        // Simpan waktu pesan user
        const timestamps = antiSpam.get(sender);
        timestamps.push(now);

        // Hapus data yg sudah lebih dari window (25 detik)
        const recent = timestamps.filter(ts => now - ts < SPAM_WINDOW);
        antiSpam.set(sender, recent);

        // Deteksi spam khusus command
        if (recent.length > SPAM_LIMIT) {
            console.log(`🚨 Deteksi spam command dari ${sender}`);
            return; // hentikan perintah bot
        }
      }

      // Jika bot off dan user bukan menjalankan /bot, abaikan pesan
      if (!botActive && command !== "bot") return;

      // === kalau bukan perintah, masuk ke auto responder ===
      if (!isCommand) {
        const now = Date.now();
        const last = autoCooldown.get(sender) || 0;

        // Jika masih cooldown → bot diam, tidak balas
        if (now - last < AUTO_COOLDOWN_TIME) {
            // console.log(`🚨 Deteksi spam command dari ${sender}`);
            return;
        }

        // Update cooldown (tandai user)
        autoCooldown.set(sender, now);
        const msg = trimmedText.toLowerCase();

        if (msg.trim() === "bot sayang") {
          await sock.sendMessage(from, { text: "iya sayang kenapa manggil?" },{ quoted: m });
        } else if (msg.trim() === "siapa kamu") {
          await sock.sendMessage(from, { text: "oiya kenalin aku bot buatan aa *raihan ganteng*, hehe salken yaa" },{ quoted: m });
        } else if (msg.trim() === "tes") {
          await sock.sendMessage(from, { text: "tas tes tas tes, brisik" },{ quoted: m });
        } else if (msg.includes("stres")) {
          await sock.sendMessage(from, { text: "lu yang stres" },{ quoted: m });
        } else if (msg.includes("kerjakan kerjain soal")) {
          await sock.sendMessage(from, { text: "kerjain sendiri blok" },{ quoted: m });
        } else if (msg.trim() === "p") {
          await sock.sendMessage(from, { text: "pa pe pa pe, to the point plis" },{ quoted: m }); 
        } else if (msg.trim() === "terimakasih bot") {
          await sock.sendMessage(from, { text: "sama-sama sayangku" },{ quoted: m });
        } else if (msg.trim() === "otw") {
          await sock.sendMessage(from, { text: "bismillahi majreha wamursaha inna robi lagofurrahim, OTW BRAYYY" },{ quoted: m });
        } else if (msg.trim() === "mandi") {
          await sock.sendMessage(from, { text: "nawaitu ghusla lirafil hadatsi akbari fardho lilahi taala" },{ quoted: m });
        } else if (msg.trim() === "bacot") {
          await sock.sendMessage(from, { text: "kumaha aing we" },{ quoted: m }); 
        } else if (msg.trim() === "aamiin") {
            await sock.sendMessage(from, { text: "aamiin ya allah semoga tuhan memberkati" },{ quoted: m });
        } else if (
          msg.includes("anjing") ||
          msg.includes("babi") ||
          msg.includes("fuck") ||
          msg.includes("ngentot") ||
          msg.includes("asu") ||
          msg.includes("kontol") ||
          msg.includes("memek") ||
          msg.includes("goblok") ||
          msg.includes("tolol")
        ) {
          await sock.sendMessage(from, { text: "tolong dijaga bahasanya ya ganteng" },{ quoted: m });
        }
        return;
      }

      // /tagall
      if (command === "tagall") {
        if (!isGroup) return await sock.sendMessage(from, { text: "Perintah /tagall hanya di grup." });
        try {
          const metadata = await sock.groupMetadata(from);
          const mentions = (metadata.participants || []).map(p => p.id);
          await sock.sendMessage(from, { text: "baca grup woy", mentions });
        } catch (e) {
          console.error("/tagall error", e);
          await sock.sendMessage(from, { text: "Gagal melakukan tagall (tidak bisa ambil metadata)." });
        }
        return;
      }

      if (command === "bot") {
        const mode = args[0];
    
        if (mode === "off") {
            botActive = false;
            return sock.sendMessage(from, { text: "🔴 Bot dimatikan." });
        }
    
        if (mode === "on") {
            botActive = true;
            return sock.sendMessage(from, { text: "🟢 Bot diaktifkan." });
        }
    
        return sock.sendMessage(from, { text: "⚙️ Gunakan:\n/bot on\n/bot off" });
    }
    
      // /reminder <text> <DD-MM-YYYY> <HH.MM>
      if (command === "reminder") {
        if (!isGroup)
          return await sock.sendMessage(from, {
            text: "Perintah /reminder hanya bisa digunakan di grup.",
          });

        // Contoh input: /reminder Tugas logmat 30-10-2025 08.00
        const match = content.match(/(.+)\s+(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2})[:\.](\d{2})$/);
        if (!match)
          return await sock.sendMessage(from, {
            text: "Format salah! Contoh:\n/reminder Tugas logmat 30-10-2025 08.00",
          },{ quoted: m });

        const [, reminderText, d, mth, y, h, min] = match;
        const date = new Date(y, mth - 1, d, h, min);

        // validasi waktu
        if (isNaN(date.getTime()))
          return await sock.sendMessage(from, {
            text: "Tanggal atau jam tidak valid. Gunakan format DD-MM-YYYY HH.MM",
          });

        const reminder = {
          id: Date.now().toString(),
          groupId: from,
          text: reminderText.trim(),
          datetime: date.toISOString(),
          createdAt: new Date().toISOString(),
          sent: false,
        };

        const all = readJSON(REMINDER_FILE) || [];
        all.push(reminder);
        writeJSON(REMINDER_FILE, all);
        scheduleReminder(reminder, sock);

        await sock.sendMessage(from, {
          text: `✅ Reminder disimpan!\n🕒 Akan dikirim pada ${date.toLocaleString(
            "id-ID"
          )}\n📌 Pesan: ${reminderText.trim()}`,
        },{ quoted: m });
        return;
      }

      // reminder list
      if (command === "reminderlist") {
        const all = readJSON(REMINDER_FILE) || [];
        const active = all.filter(r => !r.sent && r.groupId === from);
      
        if (active.length === 0)
          return await sock.sendMessage(from, { text: "📭 Tidak ada reminder aktif di grup ini." },{ quoted: m });
      
        let msg = "📅 *Daftar Reminder Aktif:*\n\n";
        active.forEach((r, i) => {
          const dt = new Date(r.datetime).toLocaleString("id-ID");
          msg += `${i + 1}. ${r.text} — ${dt}\n`;
        },{ quoted: m });
      
        await sock.sendMessage(from, { text: msg });
        return;
      }

      // reminder hapus
      if (command === "reminderhapus") {
        const index = parseInt(content.trim());
        if (isNaN(index)) 
          return await sock.sendMessage(from, { text: "⚠️ Gunakan format: /reminderhapus <nomor>" },{ quoted: m });
      
        const all = readJSON(REMINDER_FILE) || [];
        const active = all.filter(r => !r.sent && r.groupId === from);
      
        if (index < 1 || index > active.length)
          return await sock.sendMessage(from, { text: "❌ Nomor reminder tidak valid." },{ quoted: m });
      
        const target = active[index - 1];
        const updated = all.filter(r => r.id !== target.id);
        writeJSON(REMINDER_FILE, updated);
      
        await sock.sendMessage(from, { text: `🗑️ Reminder "${target.text}" berhasil dihapus.` },{ quoted: m });
        return;
      }
      

      // /jadwal <hari>
      if (command === "jadwal") {
        const day = content.toLowerCase();
        const jadwal = readJSON(JADWAL_FILE);
        if (!jadwal) return await sock.sendMessage(from, { text: "File jadwal.json belum dibuat." },{ quoted: m });
        const list = jadwal[day];
        if (!list || list.length === 0) return await sock.sendMessage(from, { text: `Tidak ada jadwal untuk hari ${day}.` },{ quoted: m });

        let msg = `📚 Jadwal ${day.toUpperCase()}:\n\n`;
        list.forEach((item, i) => {
          msg += `${i + 1}. ${item.mata_kuliah}\n   Jam: ${item.jam}\n   Dosen: ${item.dosen}\n ruangan: ${item.ruang}\n\n`;
        },{ quoted: m });
        await sock.sendMessage(from, { text: msg });
        return;
      }

      // jadwal minggu
      if (command === "alljadwal") {
        const jadwal = readJSON(JADWAL_FILE);
        if (!jadwal) return await sock.sendMessage(from, { text: "⚠️ File jadwal.json belum dibuat." });
      
        let msg = "📘 *Jadwal Minggu Ini:*\n\n";
        for (const [hari, list] of Object.entries(jadwal)) {
          msg += `📅 *${hari.toUpperCase()}*\n`;
          list.forEach((item, i) => {
            msg += `- ${item.mata_kuliah} (${item.jam}) — ${item.dosen} ${item.ruang}\n`;
          },{ quoted: m });
          msg += "\n";
        }
        await sock.sendMessage(from, { text: msg.trim() });
        return;
      }

      // nanya siapa fun game
      if (command === "siapa") {
        if (!isGroup) return await sock.sendMessage(from, { text: "Perintah ini hanya bisa digunakan di grup." });
        if (!content) return await sock.sendMessage(from, { text: "Format: /siapa <teks>" });
      
        try {
          const metadata = await sock.groupMetadata(from);
          const participants = metadata.participants;
      
          // pilih satu random
          const randomMember = participants[Math.floor(Math.random() * participants.length)];
      
          const replyText = `${content}🤔\ndia @${randomMember.id.split("@")[0]}`;
      
          await sock.sendMessage(from, {
            text: replyText,
            mentions: [randomMember.id],
            contextInfo: { mentionedJid: [randomMember.id] }
          },{ quoted: m });
        } catch (e) {
          console.error("/siapa error", e);
          await sock.sendMessage(from, { text: "Gagal memilih anggota." });
        }
        return;
      }

      // cari pacar
      if (command === "caripacar") {
        try {
          if (!from.endsWith('@g.us'))
            return await sock.sendMessage(from, { text: "❌ Fitur ini hanya bisa digunakan di grup." });
      
          const groupMetadata = await sock.groupMetadata(from);
          const participants = groupMetadata.participants.map(p => p.id);
      
          const mention = m.message?.extendedTextMessage?.contextInfo?.mentionedJid?.[0];
          if (!mention)
            return await sock.sendMessage(from, { text: "Tag seseorang dulu, contoh: /caripacar @nama" });
      
          // ambil id bot
          const botNumber = sock.user.id.split(":")[0];
      
          // filter supaya gak keambil bot atau orang yang ditag sendiri
          const filtered = participants.filter(p => p !== mention && !p.includes(botNumber));
      
          if (filtered.length < 1)
            return await sock.sendMessage(from, { text: "😅 Grupnya sepi banget, ga ada yang bisa dijodohin." });
      
          // pilih pasangan random
          const randomPartner = filtered[Math.floor(Math.random() * filtered.length)];
      
          // kirim balasan
          await sock.sendMessage(from, {
            text: `@${mention.split('@')[0]} ❤️ @${randomPartner.split('@')[0]} cieee cocok banget 💞`,
            mentions: [mention, randomPartner],
            
          }, { quoted: m });
      
        } catch (err) {
          console.error("Error di /caripacar:", err);
          await sock.sendMessage(from, { text: "⚠️ Terjadi error waktu nyari pasangan." });
        }
      }

      // /apakah <pertanyaan>
      if (command === "apakah") {
        const question = content.trim();
        if (!question)
          return await sock.sendMessage(from, { text: "❓ Contoh: /apakah saya ganteng?" }, { quoted: m });

        const answers = ["iya 😏", "ngga 😬"];
        const randomAnswer = answers[Math.floor(Math.random() * answers.length)];

        await sock.sendMessage(from, { text: randomAnswer }, { quoted: m });
        return;
      }

      // ====== /rate ======
      if (command === "rate") {
        const query = text.replace(/^\/?rate\s*/i, "").trim(); // hapus "/rate" dari text

        if (!query)
          return await sock.sendMessage(from, {
            text: "💬 Contoh: /rate <sesuatu>\nMisal: /rate kegantengan kamu",
          });

        const rating = Math.floor(Math.random() * 100) + 1; // random 1–100
        let emoji = "🙂";
        let komentar = "";

        if (rating < 30) {
          emoji = "💀";
        } else if (rating < 60) {
          emoji = "😅";
        } else if (rating < 85) {
          emoji = "😏";
        } else {
          emoji = "😎";
        }

        const pesan = `Tingkat *${query}* adalah *${rating}%*!${emoji}`;

        await sock.sendMessage(from, { text: pesan }, { quoted: m });
        return;
      }

      if (command === "saran") {
        // Ambil teks setelah command
        let query = args.join(" ");
    
        // Kalau user tidak memberi pilihan
        if (!query.includes("atau"))
            return sock.sendMessage(from, { text: "❌ Format salah!\nContoh:\n/saran kopi atau teh" });
    
        // Pisahkan berdasarkan kata "atau"
        let pilihan = query.split("atau").map(p => p.trim()).filter(p => p);
    
        // Batas 2–5 pilihan
        if (pilihan.length < 2)
            return sock.sendMessage(from, { text: "❌ Minimal harus ada 2 pilihan." });
    
        if (pilihan.length > 5)
            return sock.sendMessage(from, { text: "❌ Maksimal hanya 5 pilihan." });
    
        // Random pilih salah satu
        let hasil = pilihan[Math.floor(Math.random() * pilihan.length)];
    
        await sock.sendMessage(from, {
            text: `hmm.. mending *${hasil}* sih`
        }, {quoted: m});
    
        return;
      }    

      // /roast [@tag]  => roast ringan & lucu
      if (command === "roasting") {
        try {
          // ambil mention kalau ada (first mentioned)
          const mention = m.message?.extendedTextMessage?.contextInfo?.mentionedJid?.[0];
          // target = mention kalau ada, kalau nggak target = pengirim
          const sender = m.key.participant || m.key.remoteJid;
          const target = mention || sender;

          // beberapa roast ringan (jaga supaya nggak melecehkan)
          const roasts = [
            "Kalau malas itu olahraga, @TAG udah juara dunia.",
            "@TAG, kalau tugas bisa lari, pasti dia kabur dari kamu.",
            "@TAG Tidurmu lebih banyak dari jam kuliah",
            "@TAG Kalo tugas bisa ngomong, pasti dia nangis liat kamu"
          ];

          // pilih random roast dan ganti placeholder
          const pick = roasts[Math.floor(Math.random() * roasts.length)].replace(/@TAG/g, `@${target.split('@')[0]}`);

          // kirim dengan mention supaya orang ke-tag, reply ke pesan pengirim
          await sock.sendMessage(from, { text: pick, mentions: [target] }, { quoted: m });
        } catch (e) {
          console.error("/roasting error", e);
          await sock.sendMessage(from, { text: "⚠️ Gagal roasting, coba lagi nanti." }, { quoted: m });
        }
        return;
      }

      if (command === "spin") {
        try {
          // pesan loading
          await sock.sendMessage(from, { 
            text: "🎰 Spin..." 
          }, { quoted: m });
      
          // kirim suara singkat
          // await sock.sendMessage(from, {
          //   audio: { url: "./sounds/fart.mp3" },
          //   mimetype: "audio/mp4",
          //   ptt: false
          // });
      
          // delay 1 detik sebelum hasil
          await new Promise(resolve => setTimeout(resolve, 1000));
      
          // simbol slot
          const symbols = ["🍒","⭐", "🍇","7️⃣"];
      
          const a = symbols[Math.floor(Math.random() * symbols.length)];
          const b = symbols[Math.floor(Math.random() * symbols.length)];
          const c = symbols[Math.floor(Math.random() * symbols.length)];
      
          const line = `${a} | ${b} | ${c}`;
      
          // logika hasil
          let resultText = "";
          if (a === b && b === c) {
            resultText = "🎉 GACOR KANGG!!! Hadiah ditanggung admin.🎉";
          } else if (a === b || b === c || a === c) {
            resultText = "TIPISSS!";
          } else {
            resultText = "NT BANG NT, coba lagi!";
          }
      
          const finalMsg = `${line}\n\n${resultText}\n\nadmin: jangan main yg asli yaa!`;
      
          // kirim hasil final
          await sock.sendMessage(from, { text: finalMsg });
      
        } catch (e) {
          console.error("/slot error", e);
          await sock.sendMessage(from, { 
            text: "⚠️ Slot error bang, coba lagi nanti." 
          }, { quoted: m });
        }
        return;
      }
      

      // ====== /hoki ======
      if (command === "hoki") {
        const angka = Math.floor(Math.random() * 100) + 1;

        let komentar = "";
        if (angka >= 90) komentar = "🔥 Hokimu dewa hari ini!";
        else if (angka >= 70) komentar = "✨ Lagi hoki banget nih!";
        else if (angka >= 50) komentar = "🙂 Lumayan lah, jangan sia-siakan.";
        else if (angka >= 30) komentar = "😕 Hoki standar, coba lagi besok.";
        else komentar = "💀 Waduh... mending tidur lagi deh.";

        const teks = `🎲 *Hoki mu Hari Ini: ${angka}%*\n${komentar}`;

        await sock.sendMessage(from, { text: teks }, { quoted: m });
      }

      // /quote - kirim motivasi/lucu untuk anak kuliah
      if (command === "katakata") {
        const quotes = [
          "Belajar itu penting, tapi tidur itu lebih penting",
          "Hidup tanpa matematika jauh lebih bahagia",
          "Jangan lupa belajar, bentar lagi UTS loh",
          "Bilangin ke frank jangan galau",
          "Ngoding moal? lamun moal bejaken siah ka pa asep",
          "Males-malesan terus, kapan ngodingnya?",
          "Cukup ya scroll nya, yuk ngoding",
          "Nasgor jawa dihati",
          "Kata pa asep ngoding itu gampang kok",
          "Kata bu mira matematika itu gampang kok",
          "Menurut Sapri, tidur lebih enak daripada ngerjain tugas",
          "3 kata, jangan blunder yahhhhhhhh",
          "Kalau mau makan makan aja, jangan nunggu kata ayang",
          "Galau boleh, capek juga boleh, nyerah jangan dongs",
          "sarua keneh logmat ge lieurnya, malah lebih lieu"
        ];

        const randomIndex = Math.floor(Math.random() * quotes.length);
        const selectedQuote = quotes[randomIndex];

        await sock.sendMessage(from, { text: `*Kata kata hari ini:*\n${selectedQuote}` });
        return;
      }

      // buat stiker
      if (command === "stiker") {
        try {
          const quotedMsg = m.message.extendedTextMessage?.contextInfo?.quotedMessage;
          const imageMessage = m.message.imageMessage || quotedMsg?.imageMessage;
      
          if (!imageMessage) {
            await sock.sendMessage(from, { text: "Kirim atau balas gambar dengan /stiker ya!" });
            return;
          }
      
          // Download media
          const stream = await downloadContentFromMessage(imageMessage, "image");
          const chunks = [];
          for await (const chunk of stream) chunks.push(chunk);
          const buffer = Buffer.concat(chunks);
      
          // Convert ke WebP
          const webpBuffer = await sharp(buffer)
            .webp({ quality: 80 })
            .toBuffer();
      
          // Kirim stiker
          await sock.sendMessage(from, { sticker: webpBuffer });
        } catch (err) {
          console.error("Stiker error:", err);
          await sock.sendMessage(from, { text: "Gagal membuat stiker 😓" });
        }
        return;
      }

      // help
      if (command.toLowerCase() === 'help') {
        const helpMessage = `
        *📋 Daftar Perintah:* 
- */tagall* _tag semua_
- */reminder* <teks> DD-MM-YYYY HH.MM
- */reminderlist*
- */reminderhapus* <nomor list>
- */jadwal* <hari> _cek jadwal_
- */alljadwal*
- */caripacar* <@tag>
- */siapa* <pertanyaan>
- */rate* <sesuatu>
- */saran* <a> atau <b> _max 5_
- */spin* 
- */hoki*
- */katakata*
- */stiker* _<gambar>_
- */help*
- */fitur*
- */rules*
              `;
        await sock.sendMessage(from, { text: helpMessage.trim() },{ quoted: m });
        return;
      }

      // help
      if (command.toLowerCase() === 'fitur') {
        const fiturBot = `
        *Daftar Fitur* 
- Ngetag semua orang
- Ngingetin kegiatan/tugas
- cek jadwal
- nyari jodoh
- fun game nanya siapa
- manggil bot
- sapa (pagi,siang,malam)
- nanya (siapa kamu)
- minta saran dari bot
- rate sesuatu
              `;
        await sock.sendMessage(from, { text: fiturBot.trim() },{ quoted: m });
        return;
      }

      if (command === "rules") {
        const teks = `
1. Jangan spam command.
2. Gunakan command sesuai fungsi.
3. Bot bisa ignore jika spam terdeteksi.
4. no kasar kasar yh.
              `;      
        await sock.sendMessage(from, { text: teks }, { quoted: m });
        return;
      }
      
      
      await sock.sendMessage(from, { text: "Perintah tidak dikenal, gunakan /help untuk mencari tau" });
    } catch (e) {
      console.error("message handler error", e);
    }
  });
}

startBot().catch(e => console.error("startBot error", e));