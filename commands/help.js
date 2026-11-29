const { MessageEmbed } = require("discord.js");

const HELP_PAGES = [
	{
		title: "🤖 AI Chat",
		description: [
			"`r!ai <pertanyaan>` — Bertanya atau mengobrol dengan AI.",
			"Reply ke pesan **Reysie-Chan** untuk melanjutkan percakapan.",
			"Mention bot + pesan untuk memulai obrolan."
		].join("\n")
	},
	{
		title: "🎵 Musik",
		description: [
			"`r!play <judul/url>` / `r!p <judul/url>` — Cari lagu langsung atau putar link YouTube, SoundCloud, Audius, dan Spotify (100% tanpa cookies/akun pribadi).",
			"`r!pause`, `r!resume`, `r!skip` / `r!s`, `r!stop` — Kontrol playback.",
			"`r!queue` / `r!q`, `r!nowplaying` / `r!np` — Lihat queue atau lagu aktif.",
			"`r!loop`, `r!loopqueue` / `r!lq` — Atur loop lagu atau seluruh queue.",
			"`r!shuffle`, `r!remove <nomor>`, `r!clear` — Atur isi queue.",
			"`r!leave` / `r!dc` / `r!disconnect` — Keluar dari voice channel.",
			"`r!musichelp` / `r!help music` — Bantuan musik lebih lengkap."
		].join("\n")
	},
	{
		title: "🧰 Informasi & Utility",
		description: [
			"`r!help` / `r!commands` — Tampilkan daftar semua command bot (prefix `r!` atau `R!`).",
			"`r!stay` (alias: `r!jaga`) — Stay 24/7 di voice channel selamanya (auto-reconnect & auto-rejoin setelah restart). Mendukung `r!stay <#channel|ID>`, `r!stay status`, dan `r!stay off` / `r!unstay`.",
			"`r!clearcache` / `r!clearcache all` — Bersihkan cache RAM bot (pesan, AI chat, queue idle). Memerlukan izin **Manage Server**.",
			"`r!ban @member` / `r!unban @member` — Blokir atau izinkan member masuk voice (Manage Server; bot perlu Move Members).",
			"`r!music` — Daftar lagu.",
			"`r!randomcode [panjang] [jumlah] [tipe]` — Membuat kode acak; panjang 1–50, jumlah 1–10. Tipe: `alphanumeric`, `uppercase`, `lowercase`, `numbers`, `hex`.",
			"`r!randomcode help` — Bantuan generator kode. Alias: `r!code`, `r!gencode`, `r!buatcode`.",
			"`r!rules` / `r!rule` — Peraturan server. `r!rules help` — Bantuan rules.",
			"`r!roleml` — Informasi role server.",
			"`r!task` / `r!tasks` / `r!todo` — Daftar tugas dan informasi profil.",
			"`r!jadwal` / `r!schedule` — Jadwal belajar mingguan.",
			"`r!website` / `r!web` / `r!rank` — Link dashboard leaderboard.",
			"`r!spenderlb` — Link Top WHELL & LEVIA. `r!arenalb` — Link Arena.",
			"`r!input` / `r!format` — Contoh format member manual.",
			"`r!list` — Daftar member manual dengan pagination.",
			"`r!test` — Tes respons bot."
		].join("\n")
	},
	{
		title: "📢 Pengumuman & Arena",
		description: [
			"`r!annoucnment <isi>` — Pengumuman SERVER UPDATE.",
			"`r!arenaannouncmnet <isi>` — Pengumuman ARENA UPDATE.",
			"`r!arenaevent <detail event>` — Umumkan event Arena dimulai.",
			"Ketiga command ini menyebut `@everyone` dan memerlukan izin **Manage Messages**."
		].join("\n")
	},
	{
		title: "💰 Spending WHELL / LEVIA",
		description: [
			"`r!whellevi add @member <nominal> [RP/$] <WHELL/LEVIA>` — Tambahkan spending.",
			"`r!whellevi set @member <nominal> [RP/$] <WHELL/LEVIA>` — Atur total spending.",
			"`r!whellevi cek @member` — Lihat spending.",
			"`r!whellevi reset @member <WHELL/LEVIA>` — Reset salah satu role.",
			"`r!whellevi resetall @member` — Reset kedua role.",
			"Alias: `r!whelevi`, `r!spending`.",
			"Memerlukan izin **Manage Server**."
		].join("\n")
	},
	{
		title: "🖼️ Profil Member",
		description: [
			"`r!addinputbio <bio>` — Simpan bio (1–120 karakter).",
			"`r!addinput <url> [crop=posisi]` — Atur background profil.",
			"Crop: `center`, `top`, `bottom`, `left`, `right`, `top-left`, `top-right`, `bottom-left`, `bottom-right`, `center-left`, `center-right`.",
			"Background memerlukan spending minimal 10.000.000."
		].join("\n")
	}
];

function createHelpEmbeds() {
	return HELP_PAGES.map((page) => new MessageEmbed()
		.setColor("#5865F2")
		.setTitle(page.title)
		.setDescription(page.description)
		.setFooter({ text: "Prefix bot: r! atau R! • Reysie Bot" }));
}

async function handleHelpCommand(message) {
	const parts = message.content.trim().toLowerCase().split(/\s+/);
	const command = parts[0];

	if (!["r!help", "r!commands"].includes(command)) {
		return false;
	}

	// The music handler provides its own detailed help for this subcommand.
	if (command === "r!help" && parts[1] === "music") {
		return false;
	}

	await message.reply({
		content: "📚 **Daftar command Reysie bot ini** (prefix `r!` / `R!` • bantuan musik: `r!help music`)",
		embeds: createHelpEmbeds()
	});
	return true;
}

async function handleHelpInteraction(interaction) {
	if (!interaction.isCommand() || interaction.commandName !== "help") {
		return false;
	}

	await interaction.reply({
		content: "📚 **Daftar command Reysie bot ini** (prefix `r!` / `R!`)",
		embeds: createHelpEmbeds(),
		ephemeral: true
	});
	return true;
}

async function registerHelpSlashCommand(client) {
	const guildId = process.env.DISCORD_GUILD_ID || undefined;
	if (guildId && !client.guilds.cache.has(guildId)) {
		console.warn(`Cannot register /help: configured guild ${guildId} is not available to the bot.`);
		return;
	}

	const commandManager = client.application.commands;
	const commands = await commandManager.fetch({ guildId });
	const existing = Array.from(commands.values()).find((command) => command.name === "help");
	const commandData = {
		name: "help",
		description: "Lihat daftar command Reysie bot ini"
	};

	if (existing) {
		await commandManager.edit(existing.id, commandData, guildId);
	} else {
		await commandManager.create(commandData, guildId);
	}

	console.log(`Registered ${guildId ? "guild" : "global"} slash command /help.`);
}

module.exports = { handleHelpCommand, handleHelpInteraction, registerHelpSlashCommand };
