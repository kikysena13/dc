const Discord = require("discord.js");
const { 
    joinVoiceChannel, 
    createAudioPlayer, 
    createAudioResource, 
    AudioPlayerStatus,
    VoiceConnectionStatus,
    entersState,
    getVoiceConnection,
    StreamType,
    NoSubscriberBehavior
} = require("@discordjs/voice");
const play = require("play-dl");
const SpotifyWebApi = require("spotify-web-api-node");
const { parsePrefixedCommand } = require("./prefix");
const {
    stopStay,
    isStayActive,
    getStayTarget,
    pauseStayForMusic,
    resumeStayAfterMusic
} = require("./stay");
const {
    formatDuration,
    cleanSearchTitle,
    extractYouTubeVideoId,
    extractYouTubePlaylistId,
    isSoundCloudUrl,
    isDirectAudioUrl,
    getYouTubeVideoMetadata,
    getYouTubePlaylistTracks,
    resolveSoundCloudUrl,
    getSpotifyOEmbedTitle,
    searchTrackMultiSource,
    resolvePlayableResource,
    cleanupMusicSourcesCache
} = require("./musicSources");

// Track connections that already have music lifecycle listeners attached so
// reusing a long-lived 24/7 stay connection never leaks duplicate listeners.
const attachedMusicConnections = new WeakSet();
const IDLE_DISCONNECT_DELAY_MS = 60_000;

// ===== SPOTIFY CONFIGURATION =====
// Ganti dengan Spotify Client ID dan Secret Anda dari https://developer.spotify.com
const SPOTIFY_CLIENT_ID = process.env.SPOTIFY_CLIENT_ID || "";
const SPOTIFY_CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET || "";
const SPOTIFY_ENABLED = process.env.SPOTIFY_ENABLED !== "false"; // Set ke "false" di .env untuk disable

const spotifyApi = new SpotifyWebApi({
    clientId: SPOTIFY_CLIENT_ID,
    clientSecret: SPOTIFY_CLIENT_SECRET,
    redirectUri: process.env.SPOTIFY_REDIRECT_URI || "http://127.0.0.1:8000/callback"
});

// Variable untuk menyimpan access token Spotify
let spotifyAccessToken = null;
let spotifyTokenExpiresAt = null;
let spotifyAuthFailed = false; // Flag jika auth gagal

// Queue per server (guild)
const queues = new Map();

// ===== SPOTIFY HELPER FUNCTIONS =====

// Authenticate dengan Spotify API menggunakan Client Credentials (Fixed)
async function authenticateSpotify() {
    try {
        // Jika Spotify disabled atau auth sudah failed, jangan coba lagi
        if (!SPOTIFY_ENABLED || spotifyAuthFailed) {
            return false;
        }
        
        // Cek apakah token masih valid
        if (spotifyTokenExpiresAt && Date.now() < spotifyTokenExpiresAt) {
            spotifyApi.setAccessToken(spotifyAccessToken);
            return true;
        }

        console.log("🔐 Authenticating with Spotify...");
        
        // Validate credentials
        if (!SPOTIFY_CLIENT_ID || !SPOTIFY_CLIENT_SECRET) {
            console.error("❌ Spotify credentials not set!");
            spotifyAuthFailed = true;
            return false;
        }
        
        // Get new token dari Spotify OAuth endpoint
        const authString = Buffer.from(`${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`).toString('base64');
        
        const response = await fetch('https://accounts.spotify.com/api/token', {
            method: 'POST',
            headers: {
                'Authorization': `Basic ${authString}`,
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: 'grant_type=client_credentials'
        });

        if (!response.ok) {
            const status = response.status;
            const errorBody = await response.text();
            console.error(`❌ Spotify OAuth failed (${status}):`, errorBody.substring(0, 100));
            
            // Mark as failed jika 403 (Invalid credentials)
            if (status === 403) {
                console.error("⚠️ Spotify credentials appear to be invalid. Disabling Spotify search.");
                console.error("   To fix: Update credentials di .env atau set SPOTIFY_ENABLED=false");
                spotifyAuthFailed = true;
            }
            
            return false;
        }

        const data = await response.json();
        spotifyApi.setAccessToken(data.access_token);
        spotifyAccessToken = data.access_token;
        spotifyTokenExpiresAt = Date.now() + (data.expires_in * 1000);
        console.log("✅ Spotify authentication successful");
        return true;
    } catch (error) {
        console.error("Spotify authentication error:", error.message);
        return false;
    }
}

// Parse Spotify URL/URI
function parseSpotifyUrl(url) {
    // Format: https://open.spotify.com/track/{id} atau spotify:track:{id}
    const trackMatch = url.match(/(?:spotify:track:|open\.spotify\.com\/track\/)([a-zA-Z0-9]+)/);
    const playlistMatch = url.match(/(?:spotify:playlist:|open\.spotify\.com\/playlist\/)([a-zA-Z0-9]+)/);
    
    if (trackMatch) return { type: 'track', id: trackMatch[1] };
    if (playlistMatch) return { type: 'playlist', id: playlistMatch[1] };
    return null;
}

// Validasi apakah URL adalah Spotify
function isSpotifyUrl(query) {
    return /spotify:|(open\.spotify\.com)/.test(query);
}

// Dapatkan info track dari Spotify - IMPROVED
async function getSpotifyTrackInfo(trackId) {
    try {
        if (!await authenticateSpotify()) return null;
        
        console.log(`📥 Getting Spotify track info: ${trackId}`);
        const data = await spotifyApi.getTrack(trackId);
        
        if (!data.body) {
            console.error("No track data received from Spotify");
            return null;
        }
        
        const track = data.body;
        
        return {
            title: `${track.name} - ${track.artists[0].name}`,
            artist: track.artists[0].name,
            duration: Math.floor(track.duration_ms / 1000),
            url: track.external_urls.spotify,
            thumbnail: track.album.images[0]?.url || "",
            channel: track.artists[0].name
        };
    } catch (error) {
        console.error("Error getting Spotify track info:", error.message || error);
        return null;
    }
}

// Dapatkan info playlist dari Spotify
async function getSpotifyPlaylistInfo(playlistId) {
    try {
        if (!await authenticateSpotify()) return null;
        
        const data = await spotifyApi.getPlaylistTracks(playlistId, { limit: 50 });
        const playlist = await spotifyApi.getPlaylist(playlistId);
        
        const tracks = [];
        for (const item of data.body.items) {
            if (item.track) {
                tracks.push({
                    title: `${item.track.name} - ${item.track.artists[0].name}`,
                    artist: item.track.artists[0].name,
                    duration: Math.floor(item.track.duration_ms / 1000),
                    url: item.track.external_urls.spotify,
                    thumbnail: item.track.album.images[0]?.url || "",
                    channel: item.track.artists[0].name
                });
            }
        }
        
        return { name: playlist.body.name, tracks };
    } catch (error) {
        console.error("Error getting Spotify playlist:", error.message);
        return null;
    }
}

// Search di Spotify - DENGAN BETTER ERROR HANDLING & LOGGING
async function searchSpotify(query) {
    // Skip jika Spotify disabled atau auth failed
    if (!SPOTIFY_ENABLED || spotifyAuthFailed) {
        return null;
    }
    
    try {
        if (!await authenticateSpotify()) {
            console.log("🔄 Spotify auth failed, falling back to YouTube search");
            return null;
        }
        
        console.log(`🔍 Searching Spotify for: ${query}`);
        
        try {
            const data = await spotifyApi.searchTracks(query, { limit: 1 });
            
            if (!data || !data.body || !data.body.tracks) {
                console.log("Invalid response from Spotify search");
                return null;
            }
            
            if (!data.body.tracks.items || data.body.tracks.items.length === 0) {
                console.log(`No Spotify results found for: ${query}`);
                return null;
            }
            
            const track = data.body.tracks.items[0];
            console.log(`✅ Found on Spotify: ${track.name} - ${track.artists[0].name}`);
            
            return {
                title: `${track.name} - ${track.artists[0].name}`,
                artist: track.artists[0].name,
                duration: Math.floor(track.duration_ms / 1000),
                url: track.external_urls.spotify,
                thumbnail: track.album.images[0]?.url || "",
                channel: track.artists[0].name,
                spotifyId: track.id
            };
        } catch (spotifyError) {
            console.error("Spotify search API error:", spotifyError.message);
            return null;
        }
    } catch (error) {
        console.error("searchSpotify error:", error.message || error);
        return null;
    }
}

// Search stream for Spotify track via cookie-free multi-source search
async function getAudioTrackForTitle(trackTitle) {
    try {
        console.log(`🔍 Resolving audio for Spotify track: ${trackTitle}`);
        const found = await searchTrackMultiSource(trackTitle);
        if (!found) {
            console.log(`❌ No playable track found for: ${trackTitle}`);
            return null;
        }
        return found;
    } catch (error) {
        console.error("Error finding audio track for Spotify title:", error.message);
        return null;
    }
}

function getQueue(guildId) {
    if (!queues.has(guildId)) {
        queues.set(guildId, {
            songs: [],
            nowPlaying: null,
            player: null,
            connection: null,
            textChannel: null,
            activeCleanup: null,
            idleTimer: null,
            playing: false,
            loop: false,
            loopQueue: false,
            volume: 100
        });
    }
    return queues.get(guildId);
}

function clearQueueIdleTimer(queue) {
    if (!queue?.idleTimer) return;
    clearTimeout(queue.idleTimer);
    queue.idleTimer = null;
}

function scheduleIdleDisconnect(guildId, queue) {
    clearQueueIdleTimer(queue);
    queue.idleTimer = setTimeout(() => {
        const currentQueue = queues.get(guildId);
        if (!currentQueue) return;
        currentQueue.idleTimer = null;
        if (currentQueue.playing || currentQueue.songs.length > 0) return;

        if (isStayActive(guildId)) {
            queues.delete(guildId);
            resumeStayAfterMusic(guildId);
            return;
        }

        runQueueResourceCleanup(currentQueue);
        const conn = currentQueue.connection || getVoiceConnection(guildId);
        if (conn) {
            try {
                conn.destroy();
            } catch (error) {
                // Ignore destroy errors.
            }
        }
        queues.delete(guildId);
    }, IDLE_DISCONNECT_DELAY_MS);
    queue.idleTimer.unref?.();
}

function runQueueResourceCleanup(queue) {
    if (!queue || typeof queue.activeCleanup !== "function") return;
    const cleanup = queue.activeCleanup;
    queue.activeCleanup = null;
    try {
        cleanup();
    } catch (error) {
        // Ignore stream/ffmpeg cleanup errors.
    }
}

// Embed untuk Now Playing - DENGAN SOURCE MUSIC
function createNowPlayingEmbed(song) {
    const embed = new Discord.MessageEmbed()
        .setColor("#e91e63")
        .setTitle("🎵 Now Playing")
        .setDescription(`**[${song.title}](${song.url})**`)
        .setThumbnail(song.thumbnail)
        .addFields(
            { name: "👤 Channel", value: song.channel || "Unknown", inline: true },
            { name: "⏱️ Duration", value: song.duration || "Unknown", inline: true },
            { name: "📻 Source", value: song.source || "Unknown", inline: true },
            { name: "🎧 Requested by", value: `<@${song.requestedBy}>`, inline: true }
        )
        .setFooter({ text: "Use r!musichelp untuk melihat semua commands" });

    if (song.requestedTitle && song.requestedTitle.toLowerCase() !== String(song.title || "").toLowerCase()) {
        const truncated = song.requestedTitle.length > 100
            ? `${song.requestedTitle.slice(0, 97)}...`
            : song.requestedTitle;
        embed.addFields({ name: "🔎 Dari Link / Pencarian", value: truncated, inline: false });
    }

    return embed;
}

// Embed untuk Added to Queue
function createAddedEmbed(song, position) {
    return new Discord.MessageEmbed()
        .setColor("#2ecc71")
        .setTitle("✅ Added to Queue")
        .setDescription(`**[${song.title}](${song.url})**`)
        .setThumbnail(song.thumbnail)
        .addFields(
            { name: "⏱️ Duration", value: song.duration, inline: true },
            { name: "📍 Position", value: `#${position}`, inline: true }
        );
}

// Embed untuk Queue
function createQueueEmbed(queue, page = 0) {
    const songsPerPage = 10;
    const totalPages = Math.ceil(queue.songs.length / songsPerPage) || 1;
    const start = page * songsPerPage;
    const current = queue.songs[0];
    
    let description = "";
    
    if (current) {
        description += `**Now Playing:**\n🎵 [${current.title}](${current.url}) \`${current.duration}\`\n\n`;
    }
    
    if (queue.songs.length > 1) {
        description += "**Up Next:**\n";
        const upcoming = queue.songs.slice(1).slice(start, start + songsPerPage);
        description += upcoming.map((song, i) => 
            `\`${start + i + 1}.\` [${song.title}](${song.url}) \`${song.duration}\``
        ).join("\n");
    } else if (queue.songs.length === 1) {
        description += "\n*No more songs in queue*";
    } else {
        description = "*Queue is empty*";
    }
    
    const embed = new Discord.MessageEmbed()
        .setColor("#3498db")
        .setTitle("📋 Music Queue")
        .setDescription(description)
        .setFooter({ 
            text: `Page ${page + 1}/${totalPages} • ${queue.songs.length} songs • Loop: ${queue.loop ? '🔂 Song' : queue.loopQueue ? '🔁 Queue' : '❌ Off'}` 
        });
    
    return embed;
}

// Play song - COOKIE-FREE MULTI-SOURCE (YouTube anonymous -> SoundCloud -> Audius)
async function playSong(guildId, song) {
    const queue = getQueue(guildId);
    runQueueResourceCleanup(queue);
    clearQueueIdleTimer(queue);
    
    if (!song) {
        queue.playing = false;
        queue.nowPlaying = null;
        if (isStayActive(guildId)) {
            queues.delete(guildId);
            resumeStayAfterMusic(guildId);
            return;
        }
        // Keep the bot in voice briefly (60s) so users can queue another track without
        // immediately getting kicked out if a song finishes or fails to resolve.
        scheduleIdleDisconnect(guildId, queue);
        return;
    }
    
    try {
        if (!song.url && !song.searchQuery) {
            console.error("Song URL is missing:", song.title);
            if (queue.textChannel) {
                await queue.textChannel.send(`❌ Error: URL untuk lagu "${song.title}" tidak ada!`).catch(() => {});
            }
            queue.songs.shift();
            if (queue.songs.length > 0) {
                await playSong(guildId, queue.songs[0]);
            } else {
                queue.playing = false;
                await playSong(guildId, null);
            }
            return;
        }

        console.log(`▶️ Playing: ${song.title} | URL: ${song.url} | Source: ${song.source}`);
        queue.playing = true;

        const resolved = await resolvePlayableResource(song);
        if (!resolved || !resolved.resource) {
            console.error("Failed to get verified audio stream from all cookie-free sources:", song.title);
            if (queue.textChannel) {
                await queue.textChannel.send(`⚠️ Gagal memuat audio untuk **"${song.title}"** dari YouTube, SoundCloud, maupun Audius. Coba judul lain atau link SoundCloud langsung.`).catch(() => {});
            }

            queue.songs.shift();
            if (queue.songs.length > 0) {
                await playSong(guildId, queue.songs[0]);
            } else {
                queue.playing = false;
                await playSong(guildId, null);
            }
            return;
        }

        // Guard against stop/leave happening while resolvePlayableResource was running.
        if (queues.get(guildId) !== queue || !queue.player) {
            resolved.cleanup?.();
            return;
        }

        queue.activeCleanup = resolved.cleanup;
        const displaySong = resolved.isFallbackMatch
            ? {
                ...song,
                title: resolved.resolvedTitle || song.title,
                url: resolved.resolvedUrl || song.url,
                duration: (resolved.resolvedDuration && resolved.resolvedDuration !== "Unknown")
                    ? resolved.resolvedDuration
                    : song.duration,
                channel: resolved.resolvedChannel || song.channel,
                thumbnail: song.thumbnail || resolved.resolvedThumbnail || "",
                source: resolved.resolvedSource || song.source,
                requestedTitle: song.title
            }
            : {
                ...song,
                source: resolved.resolvedSource || song.source
            };
        queue.nowPlaying = displaySong;

        resolved.resource.volume?.setVolume(queue.volume / 100);
        
        queue.player.play(resolved.resource);
        queue.playing = true;
        
        if (queue.textChannel) {
            await queue.textChannel.send({ embeds: [createNowPlayingEmbed(displaySong)] }).catch(() => {});
        }
        
    } catch (error) {
        runQueueResourceCleanup(queue);
        console.error("Error playing song:", error.message);
        if (queue.textChannel) {
            await queue.textChannel.send(`❌ Error playing: ${song.title}\n(${error.message})`).catch(() => {});
        }
        queue.songs.shift();
        if (queue.songs.length > 0) {
            await playSong(guildId, queue.songs[0]);
        } else {
            queue.playing = false;
            await playSong(guildId, null);
        }
    }
}

// Search dan play - 100% BEBAS COOKIES (YouTube anonim -> SoundCloud -> Audius)
async function searchAndPlay(message, rawQuery) {
    const query = String(rawQuery || "").trim().replace(/^<(https?:\/\/[^\s>]+)>$/i, "$1").trim();
    const queue = getQueue(message.guild.id);
    const voiceChannel = message.member.voice.channel;
    
    queue.textChannel = message.channel;
    clearQueueIdleTimer(queue);
    
    if (!voiceChannel) {
        return message.reply("❌ Kamu harus join voice channel dulu!");
    }

    const stayTarget = getStayTarget(message.guild.id);
    if (stayTarget && stayTarget.channelId !== voiceChannel.id) {
        return message.reply(`❌ Bot sedang aktif **Stay 24/7** di <#${stayTarget.channelId}>. Masuk ke channel tersebut untuk memutar musik, atau ketik \`r!stay off\` terlebih dahulu.`);
    }
    
    const permissions = voiceChannel.permissionsFor(message.guild.me || message.client.user);
    if (!permissions.has("CONNECT") || !permissions.has("SPEAK")) {
        return message.reply("❌ Bot tidak punya permission untuk join dan berbicara di voice channel!");
    }
    
    const loadingMsg = await message.reply("🔍 Mencari musik...");
    
    try {
        let songInfo = null;
        const youtubeVideoId = extractYouTubeVideoId(query);
        const youtubePlaylistId = extractYouTubePlaylistId(query);

        // ===== 1. SPOTIFY LINK / URI =====
        if (isSpotifyUrl(query)) {
            const parsed = parseSpotifyUrl(query);
            
            if (parsed && parsed.type === 'track') {
                let spotifyInfo = await getSpotifyTrackInfo(parsed.id);
                if (!spotifyInfo) {
                    const oembed = await getSpotifyOEmbedTitle(`https://open.spotify.com/track/${parsed.id}`);
                    if (oembed) {
                        spotifyInfo = {
                            title: oembed.title,
                            artist: "Spotify",
                            duration: 0,
                            url: `https://open.spotify.com/track/${parsed.id}`,
                            thumbnail: oembed.thumbnail,
                            channel: "Spotify"
                        };
                    }
                }
                if (!spotifyInfo) {
                    return loadingMsg.edit("❌ Gagal mendapatkan info dari link Spotify tersebut. Coba ketik judul lagunya langsung!");
                }
                
                const resolvedTrack = await getAudioTrackForTitle(spotifyInfo.title);
                if (!resolvedTrack) {
                    return loadingMsg.edit("❌ Tidak dapat menemukan audio untuk lagu Spotify tersebut.");
                }
                
                songInfo = {
                    ...resolvedTrack,
                    title: spotifyInfo.title,
                    duration: spotifyInfo.duration ? formatDuration(spotifyInfo.duration) : resolvedTrack.duration,
                    thumbnail: spotifyInfo.thumbnail || resolvedTrack.thumbnail,
                    channel: spotifyInfo.channel || resolvedTrack.channel,
                    requestedBy: message.author.id,
                    searchQuery: spotifyInfo.title
                };
                
            } else if (parsed && parsed.type === 'playlist') {
                const playlistInfo = await getSpotifyPlaylistInfo(parsed.id);
                if (!playlistInfo) {
                    return loadingMsg.edit("❌ Gagal membaca playlist Spotify (butuh Spotify Client Credentials di Railway, atau ketik judul lagunya langsung).");
                }
                
                let addedCount = 0;
                for (const track of playlistInfo.tracks) {
                    const resolvedTrack = await getAudioTrackForTitle(track.title);
                    if (resolvedTrack) {
                        queue.songs.push({
                            ...resolvedTrack,
                            title: track.title,
                            duration: track.duration ? formatDuration(track.duration) : resolvedTrack.duration,
                            thumbnail: track.thumbnail || resolvedTrack.thumbnail,
                            channel: track.channel || resolvedTrack.channel,
                            requestedBy: message.author.id,
                            searchQuery: track.title
                        });
                        addedCount++;
                    }
                }
                
                await loadingMsg.edit(`✅ Added **${addedCount}** lagu dari playlist Spotify **${playlistInfo.name}**`);
                
                if (!queue.playing && queue.songs.length > 0) {
                    try {
                        await setupConnection(message, voiceChannel);
                        await playSong(message.guild.id, queue.songs[0]);
                    } catch (err) {
                        console.error("Playlist connection error:", err.message);
                        await message.channel.send(`❌ Gagal connect ke voice: ${err.message}`).catch(() => {});
                    }
                }
                return;
            }
            
        // ===== 2. SOUNDCLOUD LINK =====
        } else if (isSoundCloudUrl(query)) {
            const resolved = await resolveSoundCloudUrl(query);
            if (!resolved) {
                return loadingMsg.edit("❌ Gagal mengambil lagu/playlist dari link SoundCloud tersebut.");
            }
            if (resolved.type === "playlist") {
                for (const track of resolved.tracks) {
                    queue.songs.push({ ...track, requestedBy: message.author.id });
                }
                await loadingMsg.edit(`✅ Added **${resolved.tracks.length}** lagu dari SoundCloud playlist **${resolved.name}**`);
                if (!queue.playing && queue.songs.length > 0) {
                    try {
                        await setupConnection(message, voiceChannel);
                        await playSong(message.guild.id, queue.songs[0]);
                    } catch (err) {
                        console.error("Playlist connection error:", err.message);
                        await message.channel.send(`❌ Gagal connect ke voice: ${err.message}`).catch(() => {});
                    }
                }
                return;
            }
            songInfo = { ...resolved.track, requestedBy: message.author.id };

        // ===== 3. DIRECT AUDIO URL =====
        } else if (isDirectAudioUrl(query)) {
            const fileName = query.split("/").pop()?.split("?")[0] || "Direct Audio";
            songInfo = {
                title: decodeURIComponent(fileName),
                url: query,
                duration: "Unknown",
                thumbnail: "",
                channel: "Direct Stream",
                requestedBy: message.author.id,
                source: "Direct",
                searchQuery: ""
            };

        // ===== 4. YOUTUBE VIDEO URL =====
        } else if (youtubeVideoId) {
            const meta = await getYouTubeVideoMetadata(youtubeVideoId);
            if (meta) {
                songInfo = { ...meta, requestedBy: message.author.id };
            } else {
                const info = await play.video_info(query);
                songInfo = {
                    title: info.video_details.title,
                    url: info.video_details.url,
                    videoId: youtubeVideoId,
                    duration: formatDuration(info.video_details.durationInSec),
                    thumbnail: info.video_details.thumbnails[0]?.url || "",
                    channel: info.video_details.channel?.name || "Unknown",
                    requestedBy: message.author.id,
                    source: "YouTube",
                    searchQuery: cleanSearchTitle(info.video_details.title)
                };
            }
            
        // ===== 5. YOUTUBE PLAYLIST URL =====
        } else if (youtubePlaylistId) {
            let playlistData = await getYouTubePlaylistTracks(youtubePlaylistId);
            if (!playlistData || playlistData.tracks.length === 0) {
                const playlist = await play.playlist_info(query, { incomplete: true });
                const videos = await playlist.all_videos();
                playlistData = {
                    title: playlist.title,
                    tracks: videos.map(video => ({
                        title: video.title,
                        url: video.url,
                        videoId: extractYouTubeVideoId(video.url),
                        duration: formatDuration(video.durationInSec),
                        thumbnail: video.thumbnails[0]?.url || "",
                        channel: video.channel?.name || "Unknown",
                        source: "YouTube",
                        searchQuery: cleanSearchTitle(video.title)
                    }))
                };
            }

            if (!playlistData.tracks.length) {
                return loadingMsg.edit("❌ Playlist YouTube kosong atau tidak bisa dibaca.");
            }
            
            for (const track of playlistData.tracks) {
                queue.songs.push({ ...track, requestedBy: message.author.id });
            }
            
            await loadingMsg.edit(`✅ Added **${playlistData.tracks.length}** songs from playlist **${playlistData.title}**`);
            
            if (!queue.playing) {
                try {
                    await setupConnection(message, voiceChannel);
                    await playSong(message.guild.id, queue.songs[0]);
                } catch (err) {
                    console.error("Playlist connection error:", err.message);
                    await message.channel.send(`❌ Gagal connect ke voice: ${err.message}`).catch(() => {});
                }
            }
            return;
            
        // ===== 6. PENCARIAN JUDUL LANGSUNG (100% BEBAS COOKIES: YouTube -> SoundCloud -> Audius) =====
        } else {
            console.log(`🔍 Searching cookie-free multi-source for: ${query}`);
            const found = await searchTrackMultiSource(query);
            if (!found) {
                return loadingMsg.edit("❌ Tidak ditemukan lagu untuk pencarian tersebut. Coba pakai judul/artis yang lebih spesifik.");
            }
            songInfo = {
                ...found,
                requestedBy: message.author.id,
                searchQuery: query
            };
        }

        if (!songInfo) {
            return loadingMsg.edit("❌ Lagu tidak ditemukan.");
        }
        
        queue.songs.push(songInfo);
        
        if (!queue.playing) {
            try {
                console.log(`✅ About to setup connection for guild: ${message.guild.id}`);
                loadingMsg.edit(`⏳ Memuat audio **${songInfo.title}**...`).catch(() => {});
                await setupConnection(message, voiceChannel);
                console.log(`✅ Connection setup successful, playing song...`);
                await playSong(message.guild.id, queue.songs[0]);
                await loadingMsg.delete().catch(() => {});
            } catch (connectionError) {
                console.error("Connection error:", connectionError.message);
                queue.songs.shift();
                const errorMsg = connectionError.message.includes('abort') 
                    ? "❌ Koneksi ke Discord voice server failed! Coba lagi atau hubungi support Discord."
                    : `❌ Gagal connect ke voice channel: ${connectionError.message}`;
                await loadingMsg.edit(errorMsg).catch(() => {});
            }
        } else {
            await loadingMsg.edit({ 
                content: null,
                embeds: [createAddedEmbed(songInfo, queue.songs.length)] 
            });
        }
        
    } catch (error) {
        console.error("Search error:", error.message || error);
        const errorMsg = error.message.includes('socket') 
            ? "❌ Network error! Firewall UDP mungkin diblok."
            : "❌ Gagal mencari atau memutar musik. Coba lagi nanti.";
        await loadingMsg.edit(errorMsg).catch(() => {});
    }
}

// Setup voice connection - DENGAN RETRY LOGIC
async function setupConnection(message, voiceChannel) {
    const guildId = message.guild.id;
    const queue = getQueue(guildId);
    clearQueueIdleTimer(queue);
    
    try {
        console.log(`🎤 Attempting to connect to voice channel: ${voiceChannel.name}`);

        const staying = isStayActive(guildId);
        if (staying) {
            pauseStayForMusic(guildId);
        }

        const existingConnection = getVoiceConnection(guildId);
        const reuseExisting = Boolean(
            existingConnection
            && existingConnection.joinConfig.channelId === voiceChannel.id
            && existingConnection.state.status === VoiceConnectionStatus.Ready
        );
        
        const connection = reuseExisting
            ? existingConnection
            : joinVoiceChannel({
                channelId: voiceChannel.id,
                guildId,
                adapterCreator: message.guild.voiceAdapterCreator,
                selfDeaf: true
            });
        
        if (!reuseExisting) {
            try {
                await entersState(connection, VoiceConnectionStatus.Ready, 30000);
                console.log('✅ Connected to voice channel');
            } catch (error) {
                console.error("Connection state error:", error.message);
                if (staying) {
                    resumeStayAfterMusic(guildId);
                } else {
                    connection.destroy();
                }
                
                if (queue.textChannel) {
                    await queue.textChannel.send("❌ Gagal connect ke voice channel! Error: " + error.message).catch(() => {});
                }
                throw new Error("Failed to connect to voice channel: " + error.message);
            }
        }
        
        const player = createAudioPlayer({
            behaviors: {
                noSubscriber: NoSubscriberBehavior.Play
            }
        });
        
        player.on(AudioPlayerStatus.Idle, () => {
            const currentQueue = queues.get(guildId);
            if (!currentQueue || currentQueue.player !== player) return;
            runQueueResourceCleanup(currentQueue);
            if (currentQueue.loop) {
                playSong(guildId, currentQueue.songs[0]);
            } else {
                if (currentQueue.loopQueue && currentQueue.songs.length > 0) {
                    currentQueue.songs.push(currentQueue.songs.shift());
                } else {
                    currentQueue.songs.shift();
                }
                playSong(guildId, currentQueue.songs[0]);
            }
        });
        
        player.on('error', error => {
            console.error('Player error:', error.message);
            const currentQueue = queues.get(guildId);
            runQueueResourceCleanup(currentQueue);
            if (currentQueue?.textChannel) {
                currentQueue.textChannel.send(`❌ Audio player error: ${error.message}`).catch(() => {});
            }
        });
        
        if (!attachedMusicConnections.has(connection)) {
            attachedMusicConnections.add(connection);

            connection.on(VoiceConnectionStatus.Disconnected, async () => {
                const currentQueue = queues.get(guildId);
                if (!currentQueue) return;
                console.warn('⚠️ Voice connection disconnected, attempting to reconnect...');
                try {
                    await Promise.race([
                        entersState(connection, VoiceConnectionStatus.Signalling, 5000),
                        entersState(connection, VoiceConnectionStatus.Connecting, 5000),
                    ]);
                } catch (error) {
                    console.error('Reconnection failed:', error.message);
                    clearQueueIdleTimer(currentQueue);
                    runQueueResourceCleanup(currentQueue);
                    queues.delete(guildId);
                    if (isStayActive(guildId)) {
                        resumeStayAfterMusic(guildId);
                    } else {
                        connection.destroy();
                        if (currentQueue.textChannel) {
                            await currentQueue.textChannel.send("❌ Bot terputus dari voice channel dan tidak bisa reconnect.").catch(() => {});
                        }
                    }
                }
            });

            connection.on(VoiceConnectionStatus.Destroyed, () => {
                console.log('🔴 Voice connection destroyed');
                const currentQueue = queues.get(guildId);
                clearQueueIdleTimer(currentQueue);
                runQueueResourceCleanup(currentQueue);
                queues.delete(guildId);
            });
        }
        
        connection.subscribe(player);
        
        queue.connection = connection;
        queue.player = player;
        
    } catch (error) {
        console.error("setupConnection error:", error.message);
        throw error;
    }
}

// Help embed - MULTI-SOURCE COOKIE-FREE (Prefix r! / R!)
function createMusicHelpEmbed() {
    return new Discord.MessageEmbed()
        .setColor("#9b59b6")
        .setTitle("🎵 Music Bot Commands")
        .setDescription("Daftar perintah music bot (prefix `r!` atau `R!`) — 100% tanpa cookies/akun pribadi!")
        .addFields(
            { 
                name: "▶️ Play", 
                value: "`r!play <judul/url>` - Cari lagu langsung atau putar link YouTube / SoundCloud / Spotify / audio langsung\n`r!p <judul/url>` - Shortcut\n\n**Auto-Fallback Bebas Cookies:**\n• Cari judul: YouTube anonim dulu, otomatis fallback ke SoundCloud & Audius jika server diblokir." 
            },
            { 
                name: "⏸️ Pause & Resume", 
                value: "`r!pause` - Pause musik\n`r!resume` - Lanjutkan musik" 
            },
            { 
                name: "⏭️ Skip & Stop", 
                value: "`r!skip` / `r!s` - Skip lagu saat ini\n`r!stop` - Stop dan hapus queue" 
            },
            { 
                name: "📋 Queue", 
                value: "`r!queue` / `r!q` - Lihat daftar antrian\n`r!nowplaying` / `r!np` - Lagu yang sedang diputar" 
            },
            { 
                name: "🔁 Loop", 
                value: "`r!loop` - Loop lagu saat ini\n`r!loopqueue` / `r!lq` - Loop seluruh queue" 
            },
            { 
                name: "🔀 Other", 
                value: "`r!shuffle` - Acak urutan queue\n`r!remove <nomor>` - Hapus lagu dari queue\n`r!clear` - Hapus semua queue\n`r!stay` - Stay di voice 24/7 selamanya\n`r!stay status` - Cek status stay 24/7\n`r!stay off` / `r!unstay` - Matikan stay & keluar\n`r!leave` / `r!dc` - Bot keluar dari voice" 
            }
        )
        .setFooter({ text: "🎧 Prefix: r! atau R! | Cookie-Free YouTube, SoundCloud, Audius & Spotify" });
}

// Handle all music commands (Prefix r! or R! ONLY)
async function handlePlayMusicCommand(message) {
    const parsed = parsePrefixedCommand(message.content);
    if (!parsed) return false;

    const { command, args, rest: query } = parsed;
    
    // Play command
    if (["play", "p"].includes(command)) {
        if (!query) {
            return message.reply("❌ Masukkan judul lagu atau URL (YouTube / SoundCloud / Spotify)!\nContoh: `r!play never gonna give you up`");
        }
        await searchAndPlay(message, query);
        return true;
    }
    
    // Pause
    if (command === "pause") {
        const queue = getQueue(message.guild.id);
        if (!queue.player || !queue.playing) {
            return message.reply("❌ Tidak ada musik yang sedang diputar!");
        }
        queue.player.pause();
        message.reply("⏸️ Musik di-pause!");
        return true;
    }
    
    // Resume
    if (command === "resume") {
        const queue = getQueue(message.guild.id);
        if (!queue.player) {
            return message.reply("❌ Tidak ada musik yang sedang diputar!");
        }
        queue.player.unpause();
        message.reply("▶️ Musik dilanjutkan!");
        return true;
    }
    
    // Skip
    if (["skip", "s"].includes(command)) {
        const queue = getQueue(message.guild.id);
        if (!queue.songs.length) {
            return message.reply("❌ Tidak ada lagu untuk di-skip!");
        }
        const skipped = queue.songs[0];
        clearQueueIdleTimer(queue);
        runQueueResourceCleanup(queue);
        queue.player?.stop();
        message.reply(`⏭️ Skipped: **${skipped.title}**`);
        return true;
    }
    
    // Stop
    if (command === "stop") {
        const queue = getQueue(message.guild.id);
        if (queue.connection) {
            queue.songs = [];
            queue.nowPlaying = null;
            queue.playing = false;
            clearQueueIdleTimer(queue);
            runQueueResourceCleanup(queue);
            queue.player?.stop();
            if (isStayActive(message.guild.id)) {
                queues.delete(message.guild.id);
                resumeStayAfterMusic(message.guild.id);
                message.reply("⏹️ Musik dihentikan dan queue dihapus! Bot tetap stay 24/7 di voice channel.");
            } else {
                queue.connection.destroy();
                queues.delete(message.guild.id);
                message.reply("⏹️ Musik dihentikan dan queue dihapus!");
            }
        } else {
            message.reply("❌ Bot tidak sedang di voice channel!");
        }
        return true;
    }
    
    // Queue
    if (["queue", "q"].includes(command)) {
        const queue = getQueue(message.guild.id);
        if (!queue.songs.length) {
            return message.reply("📋 Queue kosong! Gunakan `r!play` untuk menambah lagu.");
        }
        message.reply({ embeds: [createQueueEmbed(queue)] });
        return true;
    }
    
    // Now Playing
    if (["nowplaying", "np"].includes(command)) {
        const queue = getQueue(message.guild.id);
        if (!queue.songs.length || !queue.playing) {
            return message.reply("❌ Tidak ada musik yang sedang diputar!");
        }
        message.reply({ embeds: [createNowPlayingEmbed(queue.nowPlaying || queue.songs[0])] });
        return true;
    }
    
    // Loop song
    if (command === "loop") {
        const queue = getQueue(message.guild.id);
        queue.loop = !queue.loop;
        if (queue.loop) queue.loopQueue = false;
        message.reply(queue.loop ? "🔂 Loop lagu: **ON**" : "🔂 Loop lagu: **OFF**");
        return true;
    }
    
    // Loop queue
    if (["loopqueue", "lq"].includes(command)) {
        const queue = getQueue(message.guild.id);
        queue.loopQueue = !queue.loopQueue;
        if (queue.loopQueue) queue.loop = false;
        message.reply(queue.loopQueue ? "🔁 Loop queue: **ON**" : "🔁 Loop queue: **OFF**");
        return true;
    }
    
    // Shuffle
    if (command === "shuffle") {
        const queue = getQueue(message.guild.id);
        if (queue.songs.length < 3) {
            return message.reply("❌ Butuh minimal 3 lagu untuk shuffle!");
        }
        const current = queue.songs.shift();
        for (let i = queue.songs.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [queue.songs[i], queue.songs[j]] = [queue.songs[j], queue.songs[i]];
        }
        queue.songs.unshift(current);
        message.reply("🔀 Queue telah di-shuffle!");
        return true;
    }
    
    // Remove
    if (command === "remove") {
        const queue = getQueue(message.guild.id);
        const index = parseInt(args[0]);
        if (isNaN(index) || index < 1 || index >= queue.songs.length) {
            return message.reply("❌ Masukkan nomor lagu yang valid! Gunakan `r!queue` untuk melihat daftar.");
        }
        const removed = queue.songs.splice(index, 1)[0];
        message.reply(`🗑️ Removed: **${removed.title}**`);
        return true;
    }
    
    // Clear queue
    if (command === "clear") {
        const queue = getQueue(message.guild.id);
        if (queue.songs.length <= 1) {
            return message.reply("❌ Queue sudah kosong!");
        }
        const current = queue.songs[0];
        queue.songs = [current];
        message.reply("🗑️ Queue telah dihapus! (lagu yang sedang diputar tetap berjalan)");
        return true;
    }
    
    // Leave
    if (["leave", "dc", "disconnect"].includes(command)) {
        const queue = getQueue(message.guild.id);
        const connection = queue.connection || getVoiceConnection(message.guild.id);
        clearQueueIdleTimer(queue);
        runQueueResourceCleanup(queue);
        const wasStaying = stopStay(message.guild.id, { persist: true });
        if (connection) {
            connection.destroy();
            queues.delete(message.guild.id);
            message.reply(wasStaying
                ? "👋 Mode stay 24/7 dimatikan. Bot keluar dari voice channel!"
                : "👋 Bot keluar dari voice channel!");
        } else if (wasStaying) {
            queues.delete(message.guild.id);
            message.reply("👋 Mode stay 24/7 dimatikan. Bot keluar dari voice channel!");
        } else {
            message.reply("❌ Bot tidak sedang di voice channel!");
        }
        return true;
    }
    
    // Music help
    if (command === "musichelp" || (command === "help" && args[0] === "music")) {
        message.reply({ embeds: [createMusicHelpEmbed()] });
        return true;
    }
    
    return false;
}

function cleanupMusicCache(options = {}) {
    const { resetSpotifyAuth = false, now = Date.now() } = options;
    let clearedQueues = 0;

    for (const [guildId, queue] of queues.entries()) {
        const isIdleEmpty = !queue.playing && queue.songs.length === 0 && !queue.connection;
        if (isIdleEmpty) {
            clearQueueIdleTimer(queue);
            runQueueResourceCleanup(queue);
            queues.delete(guildId);
            clearedQueues += 1;
        }
    }

    let clearedSpotifyToken = false;
    if (resetSpotifyAuth || (spotifyTokenExpiresAt && now >= spotifyTokenExpiresAt)) {
        if (spotifyAccessToken || spotifyTokenExpiresAt || spotifyAuthFailed) {
            clearedSpotifyToken = true;
        }
        spotifyAccessToken = null;
        spotifyTokenExpiresAt = null;
        if (resetSpotifyAuth) {
            spotifyAuthFailed = false;
            cleanupMusicSourcesCache();
        }
    }

    return { clearedQueues, clearedSpotifyToken };
}

module.exports = {
    handlePlayMusicCommand,
    getQueue,
    cleanupMusicCache
};
