const assert = require("assert");
const Module = require("module");

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "@discordjs/voice") {
        return {
            createAudioResource(stream, options) {
                return { stream, ...options };
            },
            StreamType: { Raw: "raw", Opus: "opus" }
        };
    }
    return originalLoad.call(this, request, parent, isMain);
};

const {
    formatDuration,
    parseDurationTextToSeconds,
    cleanSearchTitle,
    extractYouTubeVideoId,
    extractYouTubePlaylistId,
    isSoundCloudUrl,
    isDirectAudioUrl,
    searchTrackMultiSource,
    resolvePlayableResource,
    getSpotifyOEmbedTitle,
    cleanupMusicSourcesCache
} = require("../commands/musicSources");

function makeJsonResponse(body, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async json() { return body; },
        async text() { return JSON.stringify(body); },
        body: { async cancel() {} }
    };
}

function makeTextResponse(text, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async text() { return text; },
        body: { async cancel() {} }
    };
}

async function run() {
    // 1. Helpers & URL extractors
    assert.strictEqual(formatDuration(222), "3:42");
    assert.strictEqual(formatDuration(3665), "1:01:05");
    assert.strictEqual(parseDurationTextToSeconds("3:59"), 239);
    assert.strictEqual(parseDurationTextToSeconds("1:02:03"), 3723);
    assert.strictEqual(
        cleanSearchTitle("Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)"),
        "Rick Astley - Never Gonna Give You Up"
    );
    assert.strictEqual(
        cleanSearchTitle("KOMANG - RAIM LAODE LYRIC OFFICIAL"),
        "KOMANG - RAIM LAODE"
    );
    assert.strictEqual(extractYouTubeVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), "dQw4w9WgXcQ");
    assert.strictEqual(extractYouTubeVideoId("https://youtu.be/dQw4w9WgXcQ?t=10"), "dQw4w9WgXcQ");
    assert.strictEqual(extractYouTubeVideoId("https://music.youtube.com/watch?v=dQw4w9WgXcQ"), "dQw4w9WgXcQ");
    assert.strictEqual(extractYouTubePlaylistId("https://www.youtube.com/playlist?list=PL123456"), "PL123456");
    assert.strictEqual(extractYouTubePlaylistId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123456"), null);
    assert.strictEqual(isSoundCloudUrl("https://soundcloud.com/artist/track"), true);
    assert.strictEqual(isDirectAudioUrl("https://cdn.example.com/song.mp3?token=1"), true);

    // Ensure NO cookies or auth headers are EVER sent by any fetch call
    const assertAnonymousHeaders = (options) => {
        const headers = options?.headers || {};
        for (const key of Object.keys(headers)) {
            assert.notStrictEqual(key.toLowerCase(), "cookie", "Must never send Cookie header");
            assert.notStrictEqual(key.toLowerCase(), "authorization", "Must never send Authorization header");
        }
    };

    // 2. Multi-source search: YouTube anonymous first
    const ytSuccessFetch = async (url, options) => {
        assertAnonymousHeaders(options);
        if (url.includes("youtube.com/youtubei/v1/search")) {
            return makeJsonResponse({
                contents: {
                    twoColumnSearchResultsRenderer: {
                        primaryContents: {
                            sectionListRenderer: {
                                contents: [{
                                    itemSectionRenderer: {
                                        contents: [{
                                            videoRenderer: {
                                                videoId: "fKRtnMYMW08",
                                                title: { runs: [{ text: "KOMANG - RAIM LAODE LYRIC OFFICIAL" }] },
                                                lengthText: { simpleText: "3:59" },
                                                ownerText: { runs: [{ text: "Raim Laode" }] },
                                                thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/vi/fKRtnMYMW08/hqdefault.jpg" }] }
                                            }
                                        }]
                                    }
                                }]
                            }
                        }
                    }
                }
            });
        }
        return makeJsonResponse({}, 404);
    };

    const ytTrack = await searchTrackMultiSource("komang raim laode", { fetchImpl: ytSuccessFetch });
    assert.strictEqual(ytTrack.source, "YouTube");
    assert.strictEqual(ytTrack.videoId, "fKRtnMYMW08");
    assert.strictEqual(ytTrack.duration, "3:59");

    // 3. Multi-source search fallback: YouTube fails -> SoundCloud anonymous (skips SNIP preview)
    cleanupMusicSourcesCache();
    const scFallbackFetch = async (url, options) => {
        assertAnonymousHeaders(options);
        if (url.includes("youtube.com")) return makeJsonResponse({}, 500);
        if (url === "https://soundcloud.com") {
            return makeTextResponse('<script src="https://a-v2.sndcdn.com/assets/app-123.js"></script>');
        }
        if (url === "https://a-v2.sndcdn.com/assets/app-123.js") {
            return makeTextResponse('var cfg={client_id:"AbCdEfGhIjKlMnOpQrStUvWxYz1234"};');
        }
        if (url.includes("api-v2.soundcloud.com/search/tracks")) {
            return makeJsonResponse({
                collection: [
                    {
                        title: "Preview Only Track",
                        permalink_url: "https://soundcloud.com/x/preview",
                        duration: 30000,
                        streamable: true,
                        policy: "SNIP",
                        media: { transcodings: [{ url: "https://api-v2.soundcloud.com/media/preview", format: { protocol: "hls" } }] }
                    },
                    {
                        title: "Komang - Raim Laode",
                        permalink_url: "https://soundcloud.com/x/komang",
                        duration: 222000,
                        streamable: true,
                        policy: "ALLOW",
                        user: { username: "Raim" },
                        media: { transcodings: [{ url: "https://api-v2.soundcloud.com/media/full", format: { protocol: "progressive" } }] }
                    }
                ]
            });
        }
        if (url.startsWith("https://api-v2.soundcloud.com/media/full")) {
            return makeJsonResponse({ url: "https://cf-media.sndcdn.com/full.mp3" });
        }
        if (url === "https://cf-media.sndcdn.com/full.mp3") {
            return makeTextResponse("AUDIO_BYTES", 206);
        }
        return makeJsonResponse({}, 404);
    };

    const scTrack = await searchTrackMultiSource("komang", { fetchImpl: scFallbackFetch });
    assert.strictEqual(scTrack.source, "SoundCloud");
    assert.strictEqual(scTrack.title, "Komang - Raim Laode");
    assert.strictEqual(scTrack.duration, "3:42");

    // 4. Stream auto-fallback: YouTube blocked -> automatically falls back to SoundCloud!
    const createdUrls = [];
    const fakeCreateFfmpeg = (streamUrl) => {
        createdUrls.push(streamUrl);
        return {
            resource: { streamUrl, volume: { setVolume() {} } },
            cleanup() {}
        };
    };
    const resolvedFromSc = await resolvePlayableResource(ytTrack, {
        fetchImpl: scFallbackFetch,
        createFfmpegResource: fakeCreateFfmpeg,
        tryPlayDl: false
    });
    assert.ok(resolvedFromSc, "should resolve audio via SoundCloud fallback when YouTube is blocked");
    assert.strictEqual(resolvedFromSc.resolvedSource, "SoundCloud (Auto-Fallback)");
    assert.strictEqual(createdUrls[0], "https://cf-media.sndcdn.com/full.mp3");

    // 5. Stream auto-fallback: Both YouTube & SoundCloud fail -> Audius Open API!
    cleanupMusicSourcesCache();
    const audiusFallbackFetch = async (url, options) => {
        assertAnonymousHeaders(options);
        if (url.includes("youtube.com") || url.includes("soundcloud.com")) {
            return makeJsonResponse({}, 403);
        }
        if (url.includes("api.audius.co/v1/tracks/search")) {
            return makeJsonResponse({
                data: [
                    { id: "blocked1", title: "Not Streamable", is_streamable: false, duration: 100 },
                    { id: "track99", title: "Chill Lofi Track", is_streamable: true, duration: 185, permalink: "/artist/chill", user: { name: "Artist" } }
                ]
            });
        }
        if (url === "https://api.audius.co/v1/tracks/track99/stream") {
            return makeTextResponse("MP3_BYTES", 206);
        }
        return makeJsonResponse({}, 404);
    };

    const resolvedFromAudius = await resolvePlayableResource(ytTrack, {
        fetchImpl: audiusFallbackFetch,
        createFfmpegResource: fakeCreateFfmpeg,
        tryPlayDl: false
    });
    assert.ok(resolvedFromAudius, "should resolve audio via Audius fallback when YouTube and SoundCloud fail");
    assert.strictEqual(resolvedFromAudius.resolvedSource, "Audius (Auto-Fallback)");
    assert.strictEqual(createdUrls[1], "https://api.audius.co/v1/tracks/track99/stream");

    // 6. Spotify public oEmbed works without any API keys or cookies
    const oembed = await getSpotifyOEmbedTitle("https://open.spotify.com/track/abc", async (url, options) => {
        assertAnonymousHeaders(options);
        assert.match(url, /open\.spotify\.com\/oembed/);
        return makeJsonResponse({ title: "Never Gonna Give You Up", thumbnail_url: "https://img/cover.jpg" });
    });
    assert.strictEqual(oembed.title, "Never Gonna Give You Up");

    // 7. Direct audio URL streams directly
    const directResolved = await resolvePlayableResource(
        { title: "sample.mp3", url: "https://cdn.example.com/sample.mp3", source: "Direct" },
        {
            fetchImpl: async (url, options) => {
                assertAnonymousHeaders(options);
                return makeTextResponse("BYTES", 200);
            },
            createFfmpegResource: fakeCreateFfmpeg,
            tryPlayDl: false
        }
    );
    assert.strictEqual(directResolved.resolvedSource, "Direct Audio");

    cleanupMusicSourcesCache();
    console.log("Music sources (cookie-free) tests passed.");
}

run()
    .catch(error => {
        console.error(error);
        process.exitCode = 1;
    })
    .finally(() => {
        Module._load = originalLoad;
    });
