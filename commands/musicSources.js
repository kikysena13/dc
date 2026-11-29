const { spawn } = require("child_process");
const { Readable, PassThrough } = require("stream");
const voice = require("@discordjs/voice");

const { createAudioResource, StreamType } = voice;

// Strictly anonymous public headers — NEVER reads or sends user cookies,
// browser profiles, personal accounts, or local history.
const ANONYMOUS_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const YOUTUBE_INNERTUBE_CLIENT_VERSION = "2.20250101.00.00";
// Keep only the 2 fastest anonymous clients to avoid wasting 15-30s on blocked datacenter IPs.
const YOUTUBE_STREAM_CLIENTS = ["TV", "ANDROID_VR"];
const YOUTUBE_BLOCK_COOLDOWN_MS = 15 * 60 * 1000;
const SOUNDCLOUD_CLIENT_ID_TTL_MS = 6 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 3_500;
const HTTP_TIMEOUT_MS = 8_000;
const FIRST_AUDIO_BYTE_TIMEOUT_MS = 10_000;
const MIN_VERIFIED_AUDIO_BYTES = 256;

let cachedSoundCloudClientId = null;
let cachedSoundCloudClientIdAt = 0;
let soundCloudClientIdPromise = null;
let youtubeiModulePromise = null;
let youtubeClientPromise = null;
let youtubeStreamBlockedUntil = 0;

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

function isHlsUrl(url) {
    return /\.m3u8(?:$|\?)/i.test(String(url || ""));
}

function isYouTubeOnCooldown(now = Date.now()) {
    return youtubeStreamBlockedUntil > now;
}

function markYouTubeBlocked(now = Date.now()) {
    youtubeStreamBlockedUntil = now + YOUTUBE_BLOCK_COOLDOWN_MS;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = HTTP_TIMEOUT_MS, fetchImpl = fetch) {
    const controller = new AbortController();
    const externalSignal = options.signal;
    const onExternalAbort = () => controller.abort();

    if (externalSignal) {
        if (externalSignal.aborted) {
            controller.abort();
        } else {
            externalSignal.addEventListener("abort", onExternalAbort, { once: true });
        }
    }

    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const headers = {
            "User-Agent": ANONYMOUS_USER_AGENT,
            ...(options.headers || {})
        };
        return await fetchImpl(url, { ...options, headers, signal: controller.signal });
    } finally {
        clearTimeout(timer);
        if (externalSignal) {
            externalSignal.removeEventListener("abort", onExternalAbort);
        }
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

function parseHlsPlaylist(m3u8Text, baseUrl) {
    const lines = String(m3u8Text || "")
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);

    let hasEncryption = false;
    let initMapUrl = null;
    const variantUrls = [];
    const segmentUrls = [];
    let expectVariantUri = false;

    for (const line of lines) {
        if (line.startsWith("#EXT-X-KEY:") && !/METHOD=NONE/i.test(line)) {
            hasEncryption = true;
        }
        if (line.startsWith("#EXT-X-MAP:")) {
            const uriMatch = line.match(/URI="([^"]+)"/i);
            if (uriMatch) {
                initMapUrl = new URL(uriMatch[1], baseUrl).toString();
            }
        }
        if (line.startsWith("#EXT-X-STREAM-INF:")) {
            expectVariantUri = true;
            continue;
        }
        if (line.startsWith("#")) continue;

        const resolved = new URL(line, baseUrl).toString();
        if (expectVariantUri) {
            variantUrls.push(resolved);
            expectVariantUri = false;
        } else {
            segmentUrls.push(resolved);
        }
    }

    return { hasEncryption, initMapUrl, variantUrls, segmentUrls };
}

async function fetchBufferStrict(url, fetchImpl, abortSignal) {
    const res = await fetchWithTimeout(url, { signal: abortSignal, redirect: "follow" }, HTTP_TIMEOUT_MS, fetchImpl);
    if (!res.ok) {
        throw new Error(`HLS segment HTTP ${res.status}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) {
        throw new Error("HLS segment returned 0 bytes");
    }
    return buf;
}

async function createHlsInputStream(playlistUrl, options = {}) {
    const { fetchImpl = fetch, abortSignal = null, depth = 0 } = options;
    if (depth > 2) {
        throw new Error("HLS master playlist recursion limit exceeded");
    }

    const playlistRes = await fetchWithTimeout(playlistUrl, { signal: abortSignal, redirect: "follow" }, HTTP_TIMEOUT_MS, fetchImpl);
    if (!playlistRes.ok) {
        throw new Error(`HLS playlist HTTP ${playlistRes.status}`);
    }
    const m3u8Text = await playlistRes.text();
    const parsed = parseHlsPlaylist(m3u8Text, playlistUrl);

    if (parsed.hasEncryption) {
        throw new Error("Encrypted HLS stream is not supported without DRM key");
    }
    if (parsed.segmentUrls.length === 0 && parsed.variantUrls.length > 0) {
        return createHlsInputStream(parsed.variantUrls[0], { fetchImpl, abortSignal, depth: depth + 1 });
    }
    if (parsed.segmentUrls.length === 0) {
        throw new Error("HLS playlist contains no playable audio segments");
    }

    // Fetch init.mp4 + first media segment IN PARALLEL so ffmpeg immediately receives
    // both the MP4 header and real audio frames on the very first write!
    const eagerUrls = [];
    if (parsed.initMapUrl) eagerUrls.push(parsed.initMapUrl);
    eagerUrls.push(parsed.segmentUrls[0]);
    const remainingUrls = parsed.segmentUrls.slice(1);

    const eagerBuffers = await Promise.all(
        eagerUrls.map(url => fetchBufferStrict(url, fetchImpl, abortSignal))
    );

    const output = new PassThrough({ highWaterMark: 1024 * 256 });
    for (const buf of eagerBuffers) {
        output.write(buf);
    }

    // Stream remaining segments sequentially with backpressure into PassThrough -> ffmpeg stdin.
    (async () => {
        try {
            for (const segmentUrl of remainingUrls) {
                if (abortSignal?.aborted || output.destroyed) break;

                let segmentBuffer = null;
                for (let retry = 0; retry < 2; retry++) {
                    if (abortSignal?.aborted || output.destroyed) break;
                    try {
                        segmentBuffer = await fetchBufferStrict(segmentUrl, fetchImpl, abortSignal);
                        break;
                    } catch (segErr) {
                        if (retry === 1) throw segErr;
                    }
                }

                if (!segmentBuffer || abortSignal?.aborted || output.destroyed) break;

                if (!output.write(segmentBuffer)) {
                    await new Promise(resolve => {
                        const onDone = () => {
                            output.off("drain", onDone);
                            output.off("close", onDone);
                            output.off("error", onDone);
                            resolve();
                        };
                        output.once("drain", onDone);
                        output.once("close", onDone);
                        output.once("error", onDone);
                    });
                }
            }
            if (!output.destroyed) output.end();
        } catch (err) {
            if (!abortSignal?.aborted && !output.destroyed) {
                console.warn("[Music] HLS segment streaming ended early:", err.message || err);
                output.end();
            }
        }
    })();

    return output;
}

async function createHttpInputStream(mediaUrl, options = {}) {
    const { fetchImpl = fetch, abortSignal = null, headers = {} } = options;
    const response = await fetchWithTimeout(
        mediaUrl,
        { method: "GET", headers, redirect: "follow", signal: abortSignal },
        HTTP_TIMEOUT_MS,
        fetchImpl
    );

    if (!response.ok && response.status !== 206) {
        throw new Error(`Audio stream HTTP ${response.status}`);
    }

    if (response.body && typeof Readable.fromWeb === "function") {
        try {
            return Readable.fromWeb(response.body);
        } catch (err) {
            // Fall through for mocked/non-WHATWG test streams.
        }
    }

    if (response.body && typeof response.body.pipe === "function") {
        return response.body;
    }

    if (typeof response.arrayBuffer === "function") {
        return Readable.from(Buffer.from(await response.arrayBuffer()));
    }

    throw new Error("Audio response body is not readable");
}

async function spawnVerifiedFfmpegPipe(inputStream, options = {}) {
    const {
        ffmpegPath = getFfmpegBinary(),
        spawnImpl = spawn,
        outputMode = "ogg_opus",
        abortController = new AbortController(),
        firstByteTimeoutMs = FIRST_AUDIO_BYTE_TIMEOUT_MS
    } = options;

    const codecArgs = outputMode === "ogg_opus"
        ? ["-vn", "-c:a", "libopus", "-ar", "48000", "-ac", "2", "-b:a", "128k", "-f", "ogg", "pipe:1"]
        : ["-vn", "-f", "s16le", "-ar", "48000", "-ac", "2", "pipe:1"];

    const args = [
        "-nostdin",
        "-loglevel", "error",
        "-i", "pipe:0",
        ...codecArgs
    ];

    const ffmpegProcess = spawnImpl(ffmpegPath, args, {
        stdio: ["pipe", "pipe", "pipe"]
    });

    let stderrBuffer = "";
    ffmpegProcess.stderr?.on("data", chunk => {
        if (stderrBuffer.length < 1500) {
            stderrBuffer += chunk.toString("utf8");
        }
    });

    const outputStream = new PassThrough({ highWaterMark: 1024 * 256 });
    let cleanedUp = false;

    const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        try {
            abortController.abort();
        } catch (error) {
            // Ignore abort errors.
        }
        try {
            inputStream.unpipe?.(ffmpegProcess.stdin);
            inputStream.destroy?.();
        } catch (error) {
            // Ignore input destroy errors.
        }
        try {
            ffmpegProcess.stdin?.end();
            ffmpegProcess.stdin?.destroy();
        } catch (error) {
            // Ignore stdin destroy errors.
        }
        try {
            if (!ffmpegProcess.killed) {
                ffmpegProcess.kill("SIGKILL");
            }
        } catch (error) {
            // Ignore process kill errors.
        }
        try {
            ffmpegProcess.stdout?.destroy();
            ffmpegProcess.stderr?.destroy();
        } catch (error) {
            // Ignore stdio destroy errors.
        }
    };

    ffmpegProcess.stdin?.on("error", () => {
        // Ignore EPIPE when ffmpeg closes early or is killed on skip/stop.
    });
    inputStream.on("error", error => {
        if (!abortController.signal.aborted) {
            console.warn("[Music] Input audio stream error:", error.message || error);
        }
        try {
            ffmpegProcess.stdin?.end();
        } catch (endErr) {
            // Ignore.
        }
    });

    inputStream.pipe(ffmpegProcess.stdin);

    await new Promise((resolve, reject) => {
        let settled = false;
        let receivedBytes = 0;

        const finish = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            ffmpegProcess.off("error", onProcessError);
            ffmpegProcess.off("close", onProcessClose);
            ffmpegProcess.stdout?.off("data", onStdoutData);
            ffmpegProcess.stdout?.off("end", onStdoutEnd);
            if (err) {
                cleanup();
                outputStream.destroy();
                reject(err);
            } else {
                ffmpegProcess.stdout?.pipe(outputStream);
                outputStream.once("close", cleanup);
                resolve();
            }
        };

        const timer = setTimeout(() => {
            finish(new Error(`FFmpeg timed out waiting for audio data${stderrBuffer ? `: ${stderrBuffer.trim()}` : ""}`));
        }, firstByteTimeoutMs);

        const onProcessError = (error) => {
            finish(new Error(`FFmpeg spawn error: ${error.message || error}`));
        };

        const onProcessClose = (code) => {
            if (receivedBytes >= MIN_VERIFIED_AUDIO_BYTES) {
                finish(null);
            } else {
                finish(new Error(`FFmpeg exited early (code=${code}, bytes=${receivedBytes})${stderrBuffer ? `: ${stderrBuffer.trim()}` : ""}`));
            }
        };

        const onStdoutData = (chunk) => {
            receivedBytes += chunk.length;
            outputStream.write(chunk);
            if (receivedBytes >= MIN_VERIFIED_AUDIO_BYTES) {
                finish(null);
            }
        };

        const onStdoutEnd = () => {
            if (receivedBytes >= MIN_VERIFIED_AUDIO_BYTES) {
                finish(null);
            } else {
                finish(new Error(`FFmpeg produced no audio (${receivedBytes} bytes)${stderrBuffer ? `: ${stderrBuffer.trim()}` : ""}`));
            }
        };

        ffmpegProcess.once("error", onProcessError);
        ffmpegProcess.once("close", onProcessClose);
        ffmpegProcess.stdout?.on("data", onStdoutData);
        ffmpegProcess.stdout?.once("end", onStdoutEnd);
    });

    ffmpegProcess.on("close", code => {
        if (code && code !== 0 && !cleanedUp && stderrBuffer.trim()) {
            console.warn(`[Music] FFmpeg closed with code ${code}: ${stderrBuffer.trim().slice(0, 240)}`);
        }
    });

    const inputType = outputMode === "ogg_opus" && StreamType.OggOpus
        ? StreamType.OggOpus
        : StreamType.Raw;

    const resource = createAudioResource(outputStream, {
        inputType,
        inlineVolume: false
    });

    return { resource, cleanup, process: ffmpegProcess, outputMode };
}

async function createFfmpegAudioResource(streamUrl, options = {}) {
    const fetchImpl = options.fetchImpl || fetch;
    const hls = Boolean(options.isHls) || isHlsUrl(streamUrl);

    for (const outputMode of ["ogg_opus", "raw_pcm"]) {
        const abortController = new AbortController();
        try {
            const inputStream = hls
                ? await createHlsInputStream(streamUrl, { fetchImpl, abortSignal: abortController.signal })
                : await createHttpInputStream(streamUrl, { fetchImpl, abortSignal: abortController.signal, headers: options.headers });

            return await spawnVerifiedFfmpegPipe(inputStream, {
                ffmpegPath: options.ffmpegPath,
                spawnImpl: options.spawnImpl,
                outputMode,
                abortController,
                firstByteTimeoutMs: options.firstByteTimeoutMs
            });
        } catch (error) {
            abortController.abort();
            const isMissingOpusEncoder = /unknown encoder.*libopus|encoder 'libopus' not found/i.test(error.message || "");
            if (outputMode === "ogg_opus" && isMissingOpusEncoder) {
                console.warn("[Music] libopus unavailable in ffmpeg, falling back to raw PCM...");
                continue;
            }
            throw error;
        }
    }

    throw new Error("Failed to create FFmpeg audio resource");
}

// ===== 1. YOUTUBE ANONYMOUS (ZERO COOKIES, SINGLE SHARED INSTANCE) =====

async function loadYouTubeiModule() {
    if (!youtubeiModulePromise) {
        youtubeiModulePromise = import("youtubei.js")
            .then(mod => {
                const Platform = mod.Platform || mod.default?.Platform;
                if (Platform?.shim && !Platform.shim.__reysieEvalPatched) {
                    Platform.shim.eval = async (data, env) => {
                        const properties = [];
                        if (env?.n) {
                            properties.push(`n: exportedVars.nFunction(${JSON.stringify(env.n)})`);
                        }
                        if (env?.sig) {
                            properties.push(`sig: exportedVars.sigFunction(${JSON.stringify(env.sig)})`);
                        }
                        const code = `${data.output}\nreturn { ${properties.join(", ")} }`;
                        return new Function(code)();
                    };
                    Platform.shim.__reysieEvalPatched = true;
                }
                return mod;
            })
            .catch(error => {
                youtubeiModulePromise = null;
                throw error;
            });
    }
    return youtubeiModulePromise;
}

async function getAnonymousYouTubeClient() {
    if (!youtubeClientPromise) {
        youtubeClientPromise = (async () => {
            const mod = await loadYouTubeiModule();
            const Innertube = mod.Innertube || mod.default?.Innertube;
            if (!Innertube) {
                throw new Error("youtubei.js Innertube export unavailable");
            }
            return Innertube.create({
                lang: "en",
                location: "US",
                retrieve_player: true
            });
        })().catch(error => {
            youtubeClientPromise = null;
            throw error;
        });
    }
    return youtubeClientPromise;
}

async function searchYouTubeAnonymous(query, options = {}) {
    const { limit = 5, fetchImpl = fetch } = options;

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

    try {
        const yt = await getAnonymousYouTubeClient();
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

    // Fast public oEmbed first (~150ms, never downloads 2MB player JS).
    try {
        const response = await fetchWithTimeout(
            `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`,
            {},
            5_000,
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
        console.warn("[Music] YouTube oEmbed failed, trying youtubei.js:", error.message);
    }

    try {
        const yt = await getAnonymousYouTubeClient();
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
        console.warn("[Music] youtubei.js metadata lookup failed:", error.message);
    }

    return null;
}

async function getYouTubePlaylistTracks(playlistId) {
    try {
        const yt = await getAnonymousYouTubeClient();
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
    if (isYouTubeOnCooldown()) {
        return { streamUrl: null, clientName: null, blockedByCooldown: true };
    }

    let yt;
    try {
        yt = await getAnonymousYouTubeClient();
    } catch (error) {
        console.log(`[Music] YouTube client init failed: ${error.message}`);
        return { streamUrl: null, clientName: null, blocked: false };
    }

    let sawIpOrLoginBlock = false;

    for (const clientName of YOUTUBE_STREAM_CLIENTS) {
        try {
            const info = await yt.getBasicInfo(videoId, clientName);
            const playability = info?.playability_status?.status;
            const reason = String(info?.playability_status?.reason || "");
            if (playability && playability !== "OK") {
                console.log(`[Music] YouTube (${clientName}) unavailable: ${playability} - ${reason}`);
                if (playability === "LOGIN_REQUIRED" || /sign in|bot|confirm/i.test(reason)) {
                    sawIpOrLoginBlock = true;
                }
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
                youtubeStreamBlockedUntil = 0;
                return { streamUrl, clientName, blocked: false };
            }
            sawIpOrLoginBlock = true;
            console.log(`[Music] YouTube (${clientName}) stream URL rejected by server (likely 403/IP block).`);
        } catch (error) {
            console.log(`[Music] YouTube (${clientName}) extraction failed: ${error.message}`);
        }
    }

    if (sawIpOrLoginBlock) {
        markYouTubeBlocked();
        console.warn("[Music] YouTube blocked this server IP; switching directly to SoundCloud for 15 minutes for fast playback.");
    }

    return { streamUrl: null, clientName: null, blocked: sawIpOrLoginBlock };
}

// ===== 2. SOUNDCLOUD ANONYMOUS (ZERO COOKIES, ZERO ACCOUNT, PARALLEL DISCOVERY) =====

async function getSoundCloudClientId(options = {}) {
    const { forceRefresh = false, fetchImpl = fetch, now = Date.now() } = options;

    if (
        !forceRefresh
        && cachedSoundCloudClientId
        && (now - cachedSoundCloudClientIdAt) < SOUNDCLOUD_CLIENT_ID_TTL_MS
    ) {
        return cachedSoundCloudClientId;
    }

    if (!forceRefresh && soundCloudClientIdPromise && fetchImpl === fetch) {
        return soundCloudClientIdPromise;
    }

    const discover = (async () => {
        const htmlResponse = await fetchWithTimeout("https://soundcloud.com", {}, HTTP_TIMEOUT_MS, fetchImpl);
        if (!htmlResponse.ok) {
            throw new Error(`SoundCloud homepage returned ${htmlResponse.status}`);
        }
        const html = await htmlResponse.text();
        const scriptUrls = [...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"'>]+\.js/g)]
            .map(match => match[0]);

        const candidateScripts = scriptUrls.slice(-8).reverse();
        const results = await Promise.allSettled(
            candidateScripts.map(async scriptUrl => {
                const jsResponse = await fetchWithTimeout(scriptUrl, {}, HTTP_TIMEOUT_MS, fetchImpl);
                if (!jsResponse.ok) return null;
                const jsText = await jsResponse.text();
                const match = jsText.match(/client_id\s*:\s*"([a-zA-Z0-9]{20,40})"/);
                return match ? match[1] : null;
            })
        );

        for (const result of results) {
            if (result.status === "fulfilled" && result.value) {
                cachedSoundCloudClientId = result.value;
                cachedSoundCloudClientIdAt = now;
                return cachedSoundCloudClientId;
            }
        }

        throw new Error("Could not discover public SoundCloud client_id");
    })();

    if (fetchImpl === fetch) {
        soundCloudClientIdPromise = discover.finally(() => {
            soundCloudClientIdPromise = null;
        });
        return soundCloudClientIdPromise;
    }

    return discover;
}

function rankSoundCloudTranscodings(transcodings) {
    const valid = (Array.isArray(transcodings) ? transcodings : [])
        .filter(t => t?.url && !t.snipped && !/encrypted/i.test(t.format?.protocol || "") && !/encrypted/i.test(t.format?.mime_type || ""));

    const score = (t) => {
        const protocol = (t.format?.protocol || "").toLowerCase();
        const mime = (t.format?.mime_type || "").toLowerCase();
        const preset = (t.preset || "").toLowerCase();
        if (protocol === "progressive") return 100;
        if (protocol === "hls" && mime.includes("audio/mp4") && preset.includes("160")) return 85;
        if (protocol === "hls" && mime.includes("audio/mp4")) return 80;
        if (protocol === "hls" && mime.includes("audio/ogg")) return 75;
        if (protocol === "hls" && mime.includes("audio/mpeg") && !mime.includes("mpegurl")) return 70;
        if (protocol === "hls") return 50;
        return 10;
    };

    return valid
        .sort((a, b) => score(b) - score(a))
        .map(t => ({
            url: t.url,
            protocol: (t.format?.protocol || "").toLowerCase(),
            mimeType: t.format?.mime_type || ""
        }));
}

function mapSoundCloudTrack(track, searchQuery = "") {
    const ranked = rankSoundCloudTranscodings(track?.media?.transcodings);
    const preferred = ranked[0] || null;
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
        soundcloudProtocol: preferred?.protocol || null,
        soundcloudTranscodings: ranked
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

            const fullTracks = collection.filter(track =>
                track?.streamable
                && track.policy !== "SNIP"
                && rankSoundCloudTranscodings(track.media?.transcodings).length > 0
            );
            const fallbackTracks = fullTracks.length > 0
                ? fullTracks
                : collection.filter(track =>
                    track?.streamable
                    && rankSoundCloudTranscodings(track.media?.transcodings).length > 0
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
            if (resolved?.kind === "track" && rankSoundCloudTranscodings(resolved.media?.transcodings).length > 0) {
                return { type: "track", track: mapSoundCloudTrack(resolved) };
            }
            if (resolved?.kind === "playlist" && Array.isArray(resolved.tracks)) {
                const tracks = resolved.tracks
                    .filter(t => t?.streamable && rankSoundCloudTranscodings(t.media?.transcodings).length > 0)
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

async function resolveSoundCloudStreamCandidates(track, fetchImpl = fetch) {
    let transcodings = Array.isArray(track.soundcloudTranscodings) && track.soundcloudTranscodings.length > 0
        ? track.soundcloudTranscodings
        : (track.soundcloudTranscodingUrl
            ? [{ url: track.soundcloudTranscodingUrl, protocol: track.soundcloudProtocol || "" }]
            : []);

    if (transcodings.length === 0 && track.url && isSoundCloudUrl(track.url)) {
        const resolved = await resolveSoundCloudUrl(track.url, fetchImpl);
        if (resolved?.type === "track") {
            transcodings = resolved.track.soundcloudTranscodings || [];
        }
    }

    const mediaUrls = [];
    for (const transcoding of transcodings.slice(0, 2)) {
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const clientId = await getSoundCloudClientId({ forceRefresh: attempt > 0, fetchImpl });
                const sep = transcoding.url.includes("?") ? "&" : "?";
                const response = await fetchWithTimeout(
                    `${transcoding.url}${sep}client_id=${encodeURIComponent(clientId)}`,
                    {},
                    HTTP_TIMEOUT_MS,
                    fetchImpl
                );
                if ((response.status === 401 || response.status === 403) && attempt === 0) {
                    cachedSoundCloudClientId = null;
                    continue;
                }
                if (!response.ok) break;

                const data = await response.json();
                if (data?.url) {
                    mediaUrls.push({
                        url: data.url,
                        isHls: transcoding.protocol === "hls" || isHlsUrl(data.url)
                    });
                }
                break;
            } catch (error) {
                console.warn("[Music] SoundCloud transcoding resolve failed:", error.message);
                if (attempt === 0) cachedSoundCloudClientId = null;
            }
        }
    }
    return mediaUrls;
}

async function resolveSoundCloudStreamUrl(track, fetchImpl = fetch) {
    const candidates = await resolveSoundCloudStreamCandidates(track, fetchImpl);
    for (const candidate of candidates) {
        if (await probeAudioUrl(candidate.url, {}, fetchImpl)) {
            return candidate.url;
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

// ===== UNIFIED MULTI-SOURCE SEARCH & FAST VERIFIED STREAM RESOLVER =====

async function searchTrackMultiSource(query, options = {}) {
    const fetchImpl = options.fetchImpl || fetch;

    // If YouTube streaming is already known to be IP-blocked on this host,
    // search SoundCloud directly so the song plays in ~1-2s instead of waiting on YouTube!
    if (isYouTubeOnCooldown()) {
        const scFast = await searchSoundCloudAnonymous(query, { limit: 1, fetchImpl });
        if (scFast.length > 0) {
            return scFast[0];
        }
    }

    const ytResults = await searchYouTubeAnonymous(query, { limit: 1, fetchImpl });
    if (ytResults.length > 0) {
        return ytResults[0];
    }

    const scResults = await searchSoundCloudAnonymous(query, { limit: 1, fetchImpl });
    if (scResults.length > 0) {
        return scResults[0];
    }

    const audiusResults = await searchAudiusAnonymous(query, { limit: 1, fetchImpl });
    if (audiusResults.length > 0) {
        return audiusResults[0];
    }

    return null;
}

async function tryBuildResource(streamUrl, createResource, resourceOptions) {
    try {
        const built = await createResource(streamUrl, resourceOptions);
        if (built?.resource) {
            return built;
        }
    } catch (error) {
        console.warn(`[Music] Audio stream build failed (${streamUrl.slice(0, 60)}...):`, error.message || error);
    }
    return null;
}

async function resolvePlayableResource(song, options = {}) {
    const fetchImpl = options.fetchImpl || fetch;
    const createResource = options.createFfmpegResource || createFfmpegAudioResource;
    const fallbackQuery = cleanSearchTitle(song.searchQuery || song.title || "");

    // A. Direct audio URL
    if (song.source === "Direct" || isDirectAudioUrl(song.url)) {
        const built = await tryBuildResource(song.url, createResource, { fetchImpl, isHls: isHlsUrl(song.url) });
        if (built) {
            return {
                ...built,
                resolvedSource: "Direct Audio",
                resolvedTitle: song.title,
                resolvedUrl: song.url
            };
        }
    }

    // B. SoundCloud track directly (fastest path on cloud hosts!)
    if (song.source === "SoundCloud") {
        const scCandidates = await resolveSoundCloudStreamCandidates(song, fetchImpl);
        for (const media of scCandidates) {
            const built = await tryBuildResource(media.url, createResource, { fetchImpl, isHls: media.isHls });
            if (built) {
                return {
                    ...built,
                    resolvedSource: "SoundCloud",
                    resolvedTitle: song.title,
                    resolvedUrl: song.url
                };
            }
        }
    }

    // C. Audius track directly
    if (song.source === "Audius") {
        const audiusUrl = await resolveAudiusStreamUrl(song, fetchImpl);
        if (audiusUrl) {
            const built = await tryBuildResource(audiusUrl, createResource, { fetchImpl, isHls: false });
            if (built) {
                return {
                    ...built,
                    resolvedSource: "Audius",
                    resolvedTitle: song.title,
                    resolvedUrl: song.url
                };
            }
        }
    }

    // D. YouTube anonymous first — pre-fetch SoundCloud fallback IN PARALLEL so if YouTube
    // is blocked on this server IP, fallback takes 0 extra search time!
    const videoId = song.videoId || extractYouTubeVideoId(song.url);
    const scFallbackPromise = (fallbackQuery && song.source !== "SoundCloud")
        ? searchSoundCloudAnonymous(fallbackQuery, { limit: 3, fetchImpl }).catch(() => [])
        : Promise.resolve([]);

    if (videoId && !isYouTubeOnCooldown()) {
        const ytStream = await resolveYouTubeStreamUrlAnonymous(videoId, fetchImpl);
        if (ytStream?.streamUrl) {
            const built = await tryBuildResource(ytStream.streamUrl, createResource, {
                fetchImpl,
                isHls: isHlsUrl(ytStream.streamUrl)
            });
            if (built) {
                return {
                    ...built,
                    resolvedSource: `YouTube (${ytStream.clientName})`,
                    resolvedTitle: song.title,
                    resolvedUrl: song.url
                };
            }
        }

        // Only try play-dl if YouTube wasn't already flagged as IP/login blocked.
        if (!ytStream?.blocked && options.tryPlayDl !== false) {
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
                            inlineVolume: false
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

    // E. Instant SoundCloud fallback (already fetched in parallel!)
    if (fallbackQuery && song.source !== "SoundCloud") {
        const scTracks = await scFallbackPromise;
        for (const candidate of scTracks) {
            const mediaList = await resolveSoundCloudStreamCandidates(candidate, fetchImpl);
            for (const media of mediaList) {
                const built = await tryBuildResource(media.url, createResource, { fetchImpl, isHls: media.isHls });
                if (built) {
                    return {
                        ...built,
                        resolvedSource: "SoundCloud (Auto-Fallback)",
                        resolvedTitle: candidate.title,
                        resolvedUrl: candidate.url
                    };
                }
            }
        }
    }

    // F. Automatic cookie-free fallback to Audius Open API
    if (fallbackQuery && song.source !== "Audius") {
        console.log(`[Music] Falling back to Audius Open API for "${fallbackQuery}"...`);
        const audiusCandidates = await searchAudiusAnonymous(fallbackQuery, { limit: 3, fetchImpl });
        for (const candidate of audiusCandidates) {
            const audiusStreamUrl = await resolveAudiusStreamUrl(candidate, fetchImpl);
            if (audiusStreamUrl) {
                const built = await tryBuildResource(audiusStreamUrl, createResource, { fetchImpl, isHls: false });
                if (built) {
                    return {
                        ...built,
                        resolvedSource: "Audius (Auto-Fallback)",
                        resolvedTitle: candidate.title,
                        resolvedUrl: candidate.url
                    };
                }
            }
        }
    }

    return null;
}

async function warmUpMusicSources() {
    try {
        await getSoundCloudClientId();
        console.info("[Music] SoundCloud anonymous client pre-warmed.");
    } catch (error) {
        console.warn("[Music] SoundCloud warm-up skipped:", error.message);
    }
}

function cleanupMusicSourcesCache() {
    cachedSoundCloudClientId = null;
    cachedSoundCloudClientIdAt = 0;
    soundCloudClientIdPromise = null;
    youtubeClientPromise = null;
    youtubeStreamBlockedUntil = 0;
}

module.exports = {
    formatDuration,
    parseDurationTextToSeconds,
    cleanSearchTitle,
    extractYouTubeVideoId,
    extractYouTubePlaylistId,
    isSoundCloudUrl,
    isDirectAudioUrl,
    isHlsUrl,
    isYouTubeOnCooldown,
    markYouTubeBlocked,
    parseHlsPlaylist,
    probeAudioUrl,
    createHlsInputStream,
    createHttpInputStream,
    createFfmpegAudioResource,
    searchYouTubeAnonymous,
    getYouTubeVideoMetadata,
    getYouTubePlaylistTracks,
    resolveYouTubeStreamUrlAnonymous,
    getSoundCloudClientId,
    rankSoundCloudTranscodings,
    searchSoundCloudAnonymous,
    resolveSoundCloudUrl,
    resolveSoundCloudStreamCandidates,
    resolveSoundCloudStreamUrl,
    searchAudiusAnonymous,
    resolveAudiusStreamUrl,
    getSpotifyOEmbedTitle,
    searchTrackMultiSource,
    resolvePlayableResource,
    warmUpMusicSources,
    cleanupMusicSourcesCache
};
