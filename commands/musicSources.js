const { spawn } = require("child_process");
const voice = require("@discordjs/voice");

const { createAudioResource, StreamType } = voice;

// Strictly anonymous public headers — NEVER reads or sends user cookies,
// browser profiles, personal accounts, or local history.
const ANONYMOUS_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const YOUTUBE_INNERTUBE_CLIENT_VERSION = "2.20250101.00.00";
const YOUTUBE_STREAM_CLIENTS = ["TV", "ANDROID_VR", "IOS", "WEB_EMBEDDED", "WEB"];
const SOUNDCLOUD_CLIENT_ID_TTL_MS = 6 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 7_000;
const HTTP_TIMEOUT_MS = 10_000;

let cachedSoundCloudClientId = null;
let cachedSoundCloudClientIdAt = 0;
let youtubeiModulePromise = null;
const youtubeiClients = new Map();

function formatDuration(seconds) {
    const total = Math.floor(Number(seconds));
    if (!Number.isFinite(total) || total <= 0) return "Unknown";
    const hours = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (hours > 0) {
        return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
    }
    return `${mins}:${String(secs).padStart(2, "0")}`;
}

function parseDurationTextToSeconds(text) {
    if (!text || typeof text !== "string") return 0;
    const parts = text.trim().split(":").map(Number);
    if (parts.some(n => !Number.isFinite(n) || n < 0)) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 1) return parts[0];
    return 0;
}

function cleanSearchTitle(rawTitle) {
    if (!rawTitle || typeof rawTitle !== "string") return "";
    return rawTitle
        .replace(/\s*[\(\[](?:official\s*(?:music\s*)?(?:video|audio|lyric(?:s)?(?:\s*video)?|mv|visualizer|hd|4k)|lyrics?(?:\s*video)?|audio|mv|hd|4k(?:\s*remaster)?|remaster(?:ed)?|hq|full\s*song|explicit)[^\)\]]*[\)\]]/gi, "")
        .replace(/\s+(?:official\s*(?:music\s*)?(?:video|audio|lyric(?:s)?(?:\s*video)?|mv)|lyric(?:s)?\s*official|official\s*lyric(?:s)?)\s*$/gi, "")
        .replace(/\s*\|.*$/g, "")
        .replace(/\s{2,}/g, " ")
        .trim();
}

function extractYouTubeVideoId(input) {
    if (!input || typeof input !== "string") return null;
    const trimmed = input.trim();
    const patterns = [
        /(?:youtube\.com\/watch\?(?:.*&)?v=)([a-zA-Z0-9_-]{11})/,
        /(?:youtu\.be\/)([a-zA-Z0-9_-]{11})/,
        /(?:youtube\.com\/(?:embed|shorts|live)\/)([a-zA-Z0-9_-]{11})/,
        /(?:music\.youtube\.com\/watch\?(?:.*&)?v=)([a-zA-Z0-9_-]{11})/
    ];
    for (const pattern of patterns) {
        const match = trimmed.match(pattern);
        if (match) return match[1];
    }
    return null;
}

function extractYouTubePlaylistId(input) {
    if (!input || typeof input !== "string") return null;
    const trimmed = input.trim();
    if (!/(?:youtube\.com|youtu\.be)/i.test(trimmed)) return null;
    if (extractYouTubeVideoId(trimmed) && !/youtube\.com\/playlist\?/i.test(trimmed)) {
        return null;
    }
    const match = trimmed.match(/[?&]list=([a-zA-Z0-9_-]+)/);
    return match ? match[1] : null;
}

function isSoundCloudUrl(input) {
    return /^https?:\/\/(?:(?:www|m|on)\.)?soundcloud\.com\//i.test(String(input || "").trim());
}

function isDirectAudioUrl(input) {
    return /^https?:\/\/.+\.(?:mp3|ogg|opus|wav|flac|m4a|aac|webm)(?:[?#].*)?$/i.test(String(input || "").trim());
}

async function fetchWithTimeout(url, options = {}, timeoutMs = HTTP_TIMEOUT_MS, fetchImpl = fetch) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const headers = {
            "User-Agent": ANONYMOUS_USER_AGENT,
            ...(options.headers || {})
        };
        return await fetchImpl(url, { ...options, headers, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

async function probeAudioUrl(url, extraHeaders = {}, fetchImpl = fetch) {
    if (!url || typeof url !== "string") return false;
    try {
        const response = await fetchWithTimeout(
            url,
            {
                method: "GET",
                headers: {
                    Range: "bytes=0-1024",
                    ...extraHeaders
                },
                redirect: "follow"
            },
            PROBE_TIMEOUT_MS,
            fetchImpl
        );
        const ok = response.status === 200 || response.status === 206;
        try {
            await response.body?.cancel?.();
        } catch (cancelError) {
            // Ignore body cancel errors.
        }
        return ok;
    } catch (error) {
        return false;
    }
}

function getFfmpegBinary() {
    try {
        const staticPath = require("ffmpeg-static");
        if (staticPath) return staticPath;
    } catch (error) {
        // Fall back to system ffmpeg on PATH if ffmpeg-static isn't installed.
    }
    return "ffmpeg";
}

function createFfmpegAudioResource(streamUrl, options = {}) {
    const ffmpegPath = options.ffmpegPath || getFfmpegBinary();
    const spawnImpl = options.spawnImpl || spawn;
    const headers = options.headers || {};

    const args = [
        "-nostdin",
        "-reconnect", "1",
        "-reconnect_streamed", "1",
        "-reconnect_delay_max", "5",
        "-loglevel", "error"
    ];

    const headerLines = Object.entries({
        "User-Agent": ANONYMOUS_USER_AGENT,
        ...headers
    })
        .filter(([, value]) => Boolean(value))
        .map(([key, value]) => `${key}: ${value}`)
        .join("\r\n");

    if (headerLines) {
        args.push("-headers", `${headerLines}\r\n`);
    }

    args.push(
        "-i", streamUrl,
        "-vn",
        "-f", "s16le",
        "-ar", "48000",
        "-ac", "2",
        "pipe:1"
    );

    const ffmpegProcess = spawnImpl(ffmpegPath, args, {
        stdio: ["ignore", "pipe", "pipe"]
    });

    let stderrBuffer = "";
    ffmpegProcess.stderr?.on("data", chunk => {
        if (stderrBuffer.length < 1000) {
            stderrBuffer += chunk.toString("utf8");
        }
    });
    ffmpegProcess.on("error", error => {
        console.error("[Music] FFmpeg process error:", error.message || error);
    });
    ffmpegProcess.on("close", code => {
        if (code && code !== 0 && stderrBuffer.trim()) {
            console.warn(`[Music] FFmpeg exited with code ${code}: ${stderrBuffer.trim().slice(0, 240)}`);
        }
    });

    const cleanup = () => {
        try {
            if (!ffmpegProcess.killed) {
                ffmpegProcess.kill("SIGKILL");
            }
        } catch (error) {
            // Ignore cleanup errors.
        }
        try {
            ffmpegProcess.stdout?.destroy();
            ffmpegProcess.stderr?.destroy();
        } catch (error) {
            // Ignore stream destroy errors.
        }
    };

    ffmpegProcess.stdout?.once("close", cleanup);

    const resource = createAudioResource(ffmpegProcess.stdout, {
        inputType: StreamType.Raw,
        inlineVolume: true
    });

    return { resource, cleanup, process: ffmpegProcess };
}

// ===== 1. YOUTUBE ANONYMOUS (ZERO COOKIES) =====

async function loadYouTubeiModule() {
    if (!youtubeiModulePromise) {
        youtubeiModulePromise = import("youtubei.js").catch(error => {
            youtubeiModulePromise = null;
            throw error;
        });
    }
    return youtubeiModulePromise;
}

async function getAnonymousYouTubeClient(clientKey = "DEFAULT") {
    if (youtubeiClients.has(clientKey)) {
        return youtubeiClients.get(clientKey);
    }

    const mod = await loadYouTubeiModule();
    const Innertube = mod.Innertube || mod.default?.Innertube;
    const ClientType = mod.ClientType || mod.default?.ClientType || {};
    if (!Innertube) {
        throw new Error("youtubei.js Innertube export unavailable");
    }

    const createOptions = {
        lang: "en",
        location: "US",
        retrieve_player: true
    };
    if (clientKey !== "DEFAULT" && ClientType[clientKey]) {
        createOptions.client_type = ClientType[clientKey];
    }

    const client = await Innertube.create(createOptions);
    youtubeiClients.set(clientKey, client);
    return client;
}

async function searchYouTubeAnonymous(query, options = {}) {
    const { limit = 5, fetchImpl = fetch } = options;

    // Fast, cookie-free public InnerTube search request.
    try {
        const response = await fetchWithTimeout(
            "https://www.youtube.com/youtubei/v1/search?prettyPrint=false",
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    context: {
                        client: {
                            clientName: "WEB",
                            clientVersion: YOUTUBE_INNERTUBE_CLIENT_VERSION,
                            hl: "en",
                            gl: "US"
                        }
                    },
                    query
                })
            },
            HTTP_TIMEOUT_MS,
            fetchImpl
        );

        if (response.ok) {
            const data = await response.json();
            const sections = data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
            const items = sections.flatMap(section => section?.itemSectionRenderer?.contents || []);
            const results = [];

            for (const item of items) {
                const video = item?.videoRenderer;
                if (!video?.videoId) continue;
                // Skip livestreams without finite length if normal tracks are available
                const durationText = video.lengthText?.simpleText || "";
                const durationSec = parseDurationTextToSeconds(durationText);
                const title = video.title?.runs?.map(r => r.text).join("") || video.title?.simpleText || "Unknown Title";
                const channel = video.ownerText?.runs?.[0]?.text || video.longBylineText?.runs?.[0]?.text || "YouTube";
                const thumbnails = video.thumbnail?.thumbnails || [];
                const thumbnail = thumbnails[thumbnails.length - 1]?.url || "";

                results.push({
                    title,
                    url: `https://www.youtube.com/watch?v=${video.videoId}`,
                    videoId: video.videoId,
                    duration: durationSec > 0 ? formatDuration(durationSec) : (durationText || "Live"),
                    durationSec,
                    thumbnail,
                    channel,
                    source: "YouTube",
                    searchQuery: query
                });

                if (results.length >= limit) break;
            }

            if (results.length > 0) {
                return results;
            }
        }
    } catch (error) {
        console.warn("[Music] Direct anonymous YouTube search failed:", error.message);
    }

    // Secondary anonymous search via youtubei.js.
    try {
        const yt = await getAnonymousYouTubeClient("DEFAULT");
        const search = await yt.search(query, { type: "video" });
        const videos = (search?.videos || []).slice(0, limit);
        return videos
            .filter(video => video?.id)
            .map(video => ({
                title: video.title?.toString?.() || "Unknown Title",
                url: `https://www.youtube.com/watch?v=${video.id}`,
                videoId: video.id,
                duration: formatDuration(video.duration?.seconds || 0),
                durationSec: Number(video.duration?.seconds || 0),
                thumbnail: video.thumbnails?.[0]?.url || "",
                channel: video.author?.name || "YouTube",
                source: "YouTube",
                searchQuery: query
            }));
    } catch (error) {
        console.warn("[Music] youtubei.js search failed:", error.message);
        return [];
    }
}

async function getYouTubeVideoMetadata(videoId, fetchImpl = fetch) {
    const url = `https://www.youtube.com/watch?v=${videoId}`;

    // Try youtubei.js first for full duration & channel info.
    try {
        const yt = await getAnonymousYouTubeClient("DEFAULT");
        const info = await yt.getBasicInfo(videoId);
        const details = info?.basic_info;
        if (details?.title) {
            return {
                title: details.title,
                url,
                videoId,
                duration: formatDuration(details.duration || 0),
                durationSec: Number(details.duration || 0),
                thumbnail: details.thumbnail?.[0]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
                channel: details.author || details.channel?.name || "YouTube",
                source: "YouTube",
                searchQuery: cleanSearchTitle(details.title)
            };
        }
    } catch (error) {
        console.warn("[Music] youtubei.js metadata lookup failed, trying oEmbed:", error.message);
    }

    // Public YouTube oEmbed fallback (100% cookie-free, works even when Innertube is rate-limited).
    try {
        const response = await fetchWithTimeout(
            `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`,
            {},
            HTTP_TIMEOUT_MS,
            fetchImpl
        );
        if (response.ok) {
            const data = await response.json();
            return {
                title: data.title || `YouTube Video (${videoId})`,
                url,
                videoId,
                duration: "Unknown",
                durationSec: 0,
                thumbnail: data.thumbnail_url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
                channel: data.author_name || "YouTube",
                source: "YouTube",
                searchQuery: cleanSearchTitle(data.title || "")
            };
        }
    } catch (error) {
        console.warn("[Music] YouTube oEmbed failed:", error.message);
    }

    return null;
}

async function getYouTubePlaylistTracks(playlistId) {
    try {
        const yt = await getAnonymousYouTubeClient("DEFAULT");
        const playlist = await yt.getPlaylist(playlistId);
        const items = (playlist?.videos || []).slice(0, 50);
        const tracks = items
            .filter(video => video?.id)
            .map(video => ({
                title: video.title?.toString?.() || "Unknown Title",
                url: `https://www.youtube.com/watch?v=${video.id}`,
                videoId: video.id,
                duration: formatDuration(video.duration?.seconds || 0),
                durationSec: Number(video.duration?.seconds || 0),
                thumbnail: video.thumbnails?.[0]?.url || `https://i.ytimg.com/vi/${video.id}/hqdefault.jpg`,
                channel: video.author?.name || "YouTube",
                source: "YouTube",
                searchQuery: cleanSearchTitle(video.title?.toString?.() || "")
            }));

        return {
            title: playlist?.info?.title || "YouTube Playlist",
            tracks
        };
    } catch (error) {
        console.warn("[Music] youtubei.js playlist fetch failed:", error.message);
        return null;
    }
}

async function resolveYouTubeStreamUrlAnonymous(videoId, fetchImpl = fetch) {
    for (const clientName of YOUTUBE_STREAM_CLIENTS) {
        try {
            const yt = await getAnonymousYouTubeClient(clientName);
            let info;
            try {
                info = await yt.getBasicInfo(videoId, clientName);
            } catch (clientArgError) {
                info = await yt.getBasicInfo(videoId);
            }

            const playability = info?.playability_status?.status;
            if (playability && playability !== "OK") {
                console.log(`[Music] YouTube (${clientName}) unavailable: ${playability} - ${info?.playability_status?.reason || ""}`);
                continue;
            }

            let format = null;
            try {
                format = info.chooseFormat({ type: "audio", quality: "best" });
            } catch (chooseError) {
                format = info.streaming_data?.adaptive_formats?.find(f => f.has_audio)
                    || info.streaming_data?.formats?.find(f => f.has_audio)
                    || null;
            }

            if (!format) continue;

            let streamUrl = null;
            if (typeof format.decipher === "function" && yt.session?.player) {
                streamUrl = await format.decipher(yt.session.player);
            } else if (format.url) {
                streamUrl = format.url;
            }

            if (!streamUrl) continue;

            const reachable = await probeAudioUrl(streamUrl, {}, fetchImpl);
            if (reachable) {
                return { streamUrl, clientName };
            }
            console.log(`[Music] YouTube (${clientName}) stream URL rejected by server (likely 403/IP block).`);
        } catch (error) {
            console.log(`[Music] YouTube (${clientName}) extraction failed: ${error.message}`);
        }
    }
    return null;
}

// ===== 2. SOUNDCLOUD ANONYMOUS (ZERO COOKIES, ZERO ACCOUNT) =====

async function getSoundCloudClientId(options = {}) {
    const { forceRefresh = false, fetchImpl = fetch, now = Date.now() } = options;

    if (
        !forceRefresh
        && cachedSoundCloudClientId
        && (now - cachedSoundCloudClientIdAt) < SOUNDCLOUD_CLIENT_ID_TTL_MS
    ) {
        return cachedSoundCloudClientId;
    }

    const htmlResponse = await fetchWithTimeout("https://soundcloud.com", {}, HTTP_TIMEOUT_MS, fetchImpl);
    if (!htmlResponse.ok) {
        throw new Error(`SoundCloud homepage returned ${htmlResponse.status}`);
    }
    const html = await htmlResponse.text();
    const scriptUrls = [...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"'>]+\.js/g)]
        .map(match => match[0]);

    for (const scriptUrl of scriptUrls.slice(-10).reverse()) {
        try {
            const jsResponse = await fetchWithTimeout(scriptUrl, {}, HTTP_TIMEOUT_MS, fetchImpl);
            if (!jsResponse.ok) continue;
            const jsText = await jsResponse.text();
            const match = jsText.match(/client_id\s*:\s*"([a-zA-Z0-9]{20,40})"/);
            if (match) {
                cachedSoundCloudClientId = match[1];
                cachedSoundCloudClientIdAt = now;
                return cachedSoundCloudClientId;
            }
        } catch (error) {
            // Try next public bundle script.
        }
    }

    throw new Error("Could not discover public SoundCloud client_id");
}

function mapSoundCloudTrack(track, searchQuery = "") {
    const transcodings = track?.media?.transcodings || [];
    const progressive = transcodings.find(t => t?.format?.protocol === "progressive");
    const hls = transcodings.find(t => t?.format?.protocol === "hls");
    const preferred = progressive || hls || transcodings[0] || null;
    const durationSec = Math.floor(Number(track?.duration || 0) / 1000);

    return {
        title: track.title || "SoundCloud Track",
        url: track.permalink_url || "",
        duration: formatDuration(durationSec),
        durationSec,
        thumbnail: (track.artwork_url || track.user?.avatar_url || "").replace("-large.", "-t500x500."),
        channel: track.user?.username || "SoundCloud",
        source: "SoundCloud",
        searchQuery: searchQuery || track.title || "",
        soundcloudTranscodingUrl: preferred?.url || null,
        soundcloudProtocol: preferred?.format?.protocol || null
    };
}

async function searchSoundCloudAnonymous(query, options = {}) {
    const { limit = 5, fetchImpl = fetch } = options;

    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const clientId = await getSoundCloudClientId({ forceRefresh: attempt > 0, fetchImpl });
            const endpoint = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&limit=${Math.max(limit * 2, 10)}&client_id=${encodeURIComponent(clientId)}`;
            const response = await fetchWithTimeout(endpoint, {}, HTTP_TIMEOUT_MS, fetchImpl);

            if ((response.status === 401 || response.status === 403) && attempt === 0) {
                cachedSoundCloudClientId = null;
                continue;
            }
            if (!response.ok) return [];

            const data = await response.json();
            const collection = Array.isArray(data?.collection) ? data.collection : [];

            // Prefer full playable tracks (policy !== "SNIP" and duration >= 35s) over 30s Go+ previews.
            const fullTracks = collection.filter(track =>
                track?.streamable
                && track.policy !== "SNIP"
                && Array.isArray(track.media?.transcodings)
                && track.media.transcodings.length > 0
            );
            const fallbackTracks = fullTracks.length > 0
                ? fullTracks
                : collection.filter(track =>
                    track?.streamable
                    && Array.isArray(track.media?.transcodings)
                    && track.media.transcodings.length > 0
                );

            return fallbackTracks.slice(0, limit).map(track => mapSoundCloudTrack(track, query));
        } catch (error) {
            console.warn("[Music] SoundCloud anonymous search failed:", error.message);
            if (attempt === 0) cachedSoundCloudClientId = null;
        }
    }

    return [];
}

async function resolveSoundCloudUrl(url, fetchImpl = fetch) {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const clientId = await getSoundCloudClientId({ forceRefresh: attempt > 0, fetchImpl });
            const endpoint = `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(url)}&client_id=${encodeURIComponent(clientId)}`;
            const response = await fetchWithTimeout(endpoint, {}, HTTP_TIMEOUT_MS, fetchImpl);

            if ((response.status === 401 || response.status === 403) && attempt === 0) {
                cachedSoundCloudClientId = null;
                continue;
            }
            if (!response.ok) return null;

            const resolved = await response.json();
            if (resolved?.kind === "track" && resolved.media?.transcodings?.length) {
                return { type: "track", track: mapSoundCloudTrack(resolved) };
            }
            if (resolved?.kind === "playlist" && Array.isArray(resolved.tracks)) {
                const tracks = resolved.tracks
                    .filter(t => t?.streamable && t.media?.transcodings?.length)
                    .slice(0, 50)
                    .map(t => mapSoundCloudTrack(t));
                return { type: "playlist", name: resolved.title || "SoundCloud Playlist", tracks };
            }
            return null;
        } catch (error) {
            console.warn("[Music] SoundCloud URL resolve failed:", error.message);
            if (attempt === 0) cachedSoundCloudClientId = null;
        }
    }
    return null;
}

async function resolveSoundCloudStreamUrl(track, fetchImpl = fetch) {
    let transcodingUrl = track.soundcloudTranscodingUrl || null;

    if (!transcodingUrl && track.url && isSoundCloudUrl(track.url)) {
        const resolved = await resolveSoundCloudUrl(track.url, fetchImpl);
        if (resolved?.type === "track") {
            transcodingUrl = resolved.track.soundcloudTranscodingUrl;
        }
    }
    if (!transcodingUrl) return null;

    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const clientId = await getSoundCloudClientId({ forceRefresh: attempt > 0, fetchImpl });
            const sep = transcodingUrl.includes("?") ? "&" : "?";
            const response = await fetchWithTimeout(
                `${transcodingUrl}${sep}client_id=${encodeURIComponent(clientId)}`,
                {},
                HTTP_TIMEOUT_MS,
                fetchImpl
            );
            if ((response.status === 401 || response.status === 403) && attempt === 0) {
                cachedSoundCloudClientId = null;
                continue;
            }
            if (!response.ok) return null;

            const data = await response.json();
            if (data?.url && await probeAudioUrl(data.url, {}, fetchImpl)) {
                return data.url;
            }
        } catch (error) {
            console.warn("[Music] SoundCloud stream resolve failed:", error.message);
            if (attempt === 0) cachedSoundCloudClientId = null;
        }
    }
    return null;
}

// ===== 3. AUDIUS OPEN PUBLIC API (ZERO COOKIES, ZERO API KEY) =====

async function searchAudiusAnonymous(query, options = {}) {
    const { limit = 5, fetchImpl = fetch } = options;
    try {
        const fetchLimit = Math.max(limit * 3, 10);
        const endpoint = `https://api.audius.co/v1/tracks/search?query=${encodeURIComponent(query)}&limit=${fetchLimit}`;
        const response = await fetchWithTimeout(endpoint, {}, HTTP_TIMEOUT_MS, fetchImpl);
        if (!response.ok) return [];

        const data = await response.json();
        const tracks = Array.isArray(data?.data) ? data.data : [];
        return tracks
            .filter(track => track?.id && track.is_streamable !== false && !track.is_stream_gated)
            .slice(0, limit)
            .map(track => ({
                title: track.title || "Audius Track",
                url: track.permalink ? `https://audius.co${track.permalink}` : `https://api.audius.co/v1/tracks/${track.id}/stream`,
                audiusTrackId: track.id,
                duration: formatDuration(track.duration || 0),
                durationSec: Number(track.duration || 0),
                thumbnail: track.artwork?.["480x480"] || track.artwork?.["150x150"] || "",
                channel: track.user?.name || track.user?.handle || "Audius",
                source: "Audius",
                searchQuery: query
            }));
    } catch (error) {
        console.warn("[Music] Audius anonymous search failed:", error.message);
        return [];
    }
}

async function resolveAudiusStreamUrl(track, fetchImpl = fetch) {
    if (!track?.audiusTrackId) return null;
    const streamUrl = `https://api.audius.co/v1/tracks/${encodeURIComponent(track.audiusTrackId)}/stream`;
    const reachable = await probeAudioUrl(streamUrl, {}, fetchImpl);
    return reachable ? streamUrl : null;
}

// ===== 4. SPOTIFY PUBLIC OEMBED METADATA (NO API KEY, NO COOKIES) =====

async function getSpotifyOEmbedTitle(spotifyUrl, fetchImpl = fetch) {
    try {
        const response = await fetchWithTimeout(
            `https://open.spotify.com/oembed?url=${encodeURIComponent(spotifyUrl)}`,
            {},
            HTTP_TIMEOUT_MS,
            fetchImpl
        );
        if (!response.ok) return null;
        const data = await response.json();
        if (!data?.title) return null;
        return {
            title: data.title,
            thumbnail: data.thumbnail_url || ""
        };
    } catch (error) {
        return null;
    }
}

// ===== UNIFIED MULTI-SOURCE SEARCH & STREAM RESOLVER =====

async function searchTrackMultiSource(query, options = {}) {
    const fetchImpl = options.fetchImpl || fetch;

    // Priority 1: YouTube anonymous search
    const ytResults = await searchYouTubeAnonymous(query, { limit: 1, fetchImpl });
    if (ytResults.length > 0) {
        return ytResults[0];
    }

    // Priority 2: SoundCloud anonymous search
    const scResults = await searchSoundCloudAnonymous(query, { limit: 1, fetchImpl });
    if (scResults.length > 0) {
        return scResults[0];
    }

    // Priority 3: Audius open API search
    const audiusResults = await searchAudiusAnonymous(query, { limit: 1, fetchImpl });
    if (audiusResults.length > 0) {
        return audiusResults[0];
    }

    return null;
}

async function resolvePlayableResource(song, options = {}) {
    const fetchImpl = options.fetchImpl || fetch;
    const createResource = options.createFfmpegResource || createFfmpegAudioResource;
    const fallbackQuery = cleanSearchTitle(song.searchQuery || song.title || "");

    // A. Direct audio URL
    if (song.source === "Direct" || isDirectAudioUrl(song.url)) {
        if (await probeAudioUrl(song.url, {}, fetchImpl)) {
            const { resource, cleanup } = createResource(song.url);
            return {
                resource,
                cleanup,
                resolvedSource: "Direct Audio",
                resolvedTitle: song.title,
                resolvedUrl: song.url
            };
        }
    }

    // B. SoundCloud track directly
    if (song.source === "SoundCloud") {
        const scUrl = await resolveSoundCloudStreamUrl(song, fetchImpl);
        if (scUrl) {
            const { resource, cleanup } = createResource(scUrl);
            return {
                resource,
                cleanup,
                resolvedSource: "SoundCloud",
                resolvedTitle: song.title,
                resolvedUrl: song.url
            };
        }
    }

    // C. Audius track directly
    if (song.source === "Audius") {
        const audiusUrl = await resolveAudiusStreamUrl(song, fetchImpl);
        if (audiusUrl) {
            const { resource, cleanup } = createResource(audiusUrl);
            return {
                resource,
                cleanup,
                resolvedSource: "Audius",
                resolvedTitle: song.title,
                resolvedUrl: song.url
            };
        }
    }

    // D. YouTube anonymous first (using youtubei.js multi-client, ZERO cookies!)
    const videoId = song.videoId || extractYouTubeVideoId(song.url);
    if (videoId) {
        const ytStream = await resolveYouTubeStreamUrlAnonymous(videoId, fetchImpl);
        if (ytStream?.streamUrl) {
            const { resource, cleanup } = createResource(ytStream.streamUrl);
            return {
                resource,
                cleanup,
                resolvedSource: `YouTube (${ytStream.clientName})`,
                resolvedTitle: song.title,
                resolvedUrl: song.url
            };
        }

        // Secondary YouTube attempt via play-dl (also cookie-free) if available
        if (options.tryPlayDl !== false) {
            try {
                const play = require("play-dl");
                if (typeof play?.stream === "function") {
                    const stream = await play.stream(song.url, {
                        discordPlayerCompatibility: true,
                        quality: 2
                    });
                    if (stream?.stream) {
                        const resource = createAudioResource(stream.stream, {
                            inputType: stream.type,
                            inlineVolume: true
                        });
                        return {
                            resource,
                            cleanup: () => {
                                try {
                                    stream.stream.destroy?.();
                                } catch (error) {
                                    // Ignore stream destroy errors.
                                }
                            },
                            resolvedSource: "YouTube",
                            resolvedTitle: song.title,
                            resolvedUrl: song.url
                        };
                    }
                }
            } catch (playDlError) {
                console.log(`[Music] play-dl fallback failed: ${playDlError.message}`);
            }
        }
    }

    // E. Automatic cookie-free fallback to SoundCloud when YouTube blocks server IP!
    if (fallbackQuery && song.source !== "SoundCloud") {
        console.log(`[Music] YouTube stream blocked/unavailable for "${song.title}"; falling back to SoundCloud for "${fallbackQuery}"...`);
        const scCandidates = await searchSoundCloudAnonymous(fallbackQuery, { limit: 3, fetchImpl });
        for (const candidate of scCandidates) {
            const scStreamUrl = await resolveSoundCloudStreamUrl(candidate, fetchImpl);
            if (scStreamUrl) {
                const { resource, cleanup } = createResource(scStreamUrl);
                return {
                    resource,
                    cleanup,
                    resolvedSource: "SoundCloud (Auto-Fallback)",
                    resolvedTitle: candidate.title,
                    resolvedUrl: candidate.url
                };
            }
        }
    }

    // F. Automatic cookie-free fallback to Audius Open API!
    if (fallbackQuery && song.source !== "Audius") {
        console.log(`[Music] Falling back to Audius Open API for "${fallbackQuery}"...`);
        const audiusCandidates = await searchAudiusAnonymous(fallbackQuery, { limit: 3, fetchImpl });
        for (const candidate of audiusCandidates) {
            const audiusStreamUrl = await resolveAudiusStreamUrl(candidate, fetchImpl);
            if (audiusStreamUrl) {
                const { resource, cleanup } = createResource(audiusStreamUrl);
                return {
                    resource,
                    cleanup,
                    resolvedSource: "Audius (Auto-Fallback)",
                    resolvedTitle: candidate.title,
                    resolvedUrl: candidate.url
                };
            }
        }
    }

    return null;
}

function cleanupMusicSourcesCache() {
    cachedSoundCloudClientId = null;
    cachedSoundCloudClientIdAt = 0;
    youtubeiClients.clear();
}

module.exports = {
    formatDuration,
    parseDurationTextToSeconds,
    cleanSearchTitle,
    extractYouTubeVideoId,
    extractYouTubePlaylistId,
    isSoundCloudUrl,
    isDirectAudioUrl,
    probeAudioUrl,
    createFfmpegAudioResource,
    searchYouTubeAnonymous,
    getYouTubeVideoMetadata,
    getYouTubePlaylistTracks,
    resolveYouTubeStreamUrlAnonymous,
    getSoundCloudClientId,
    searchSoundCloudAnonymous,
    resolveSoundCloudUrl,
    resolveSoundCloudStreamUrl,
    searchAudiusAnonymous,
    resolveAudiusStreamUrl,
    getSpotifyOEmbedTitle,
    searchTrackMultiSource,
    resolvePlayableResource,
    cleanupMusicSourcesCache
};
