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
    buildFallbackSearchQueries,
    extractYouTubeVideoId,
    extractYouTubePlaylistId,
    isSoundCloudUrl,
    isDirectAudioUrl,
    isYouTubeOnCooldown,
    markYouTubeBlocked,
    parseHlsPlaylist,
    createHlsInputStream,
    searchTrackMultiSource,
    resolvePlayableResource,
    getSpotifyOEmbedTitle,
    cleanupMusicSourcesCache
} = require("../commands/musicSources");
const { parsePrefixedCommand, hasPrefix } = require("../commands/prefix");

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

    // 8. SoundCloud fMP4 HLS playlist parser + Node segment streamer (init.mp4 + data*.m4s)
    const sampleM3u8 = [
        "#EXTM3U",
        "#EXT-X-VERSION:7",
        '#EXT-X-MAP:URI="https://cdn.sc.test/init.mp4"',
        "#EXTINF:10.0,",
        "https://cdn.sc.test/data000.m4s",
        "#EXTINF:10.0,",
        "data001.m4s"
    ].join("\n");
    const parsedHls = parseHlsPlaylist(sampleM3u8, "https://cdn.sc.test/playlist.m3u8");
    assert.strictEqual(parsedHls.hasEncryption, false);
    assert.strictEqual(parsedHls.initMapUrl, "https://cdn.sc.test/init.mp4");
    assert.deepStrictEqual(parsedHls.segmentUrls, [
        "https://cdn.sc.test/data000.m4s",
        "https://cdn.sc.test/data001.m4s"
    ]);

    const hlsStream = await createHlsInputStream("https://cdn.sc.test/playlist.m3u8", {
        fetchImpl: async (url, options) => {
            assertAnonymousHeaders(options);
            if (url === "https://cdn.sc.test/playlist.m3u8") return makeTextResponse(sampleM3u8);
            if (url === "https://cdn.sc.test/init.mp4") return { ok: true, status: 200, async arrayBuffer() { return Buffer.from("INIT"); } };
            if (url === "https://cdn.sc.test/data000.m4s") return { ok: true, status: 200, async arrayBuffer() { return Buffer.from("SEG0"); } };
            if (url === "https://cdn.sc.test/data001.m4s") return { ok: true, status: 200, async arrayBuffer() { return Buffer.from("SEG1"); } };
            return makeTextResponse("", 404);
        }
    });
    const chunks = [];
    for await (const chunk of hlsStream) {
        chunks.push(Buffer.from(chunk));
    }
    assert.strictEqual(Buffer.concat(chunks).toString("utf8"), "INITSEG0SEG1");

    // Encrypted HLS playlists must be detected and rejected
    const encryptedHls = parseHlsPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://key"\nseg.ts', "https://cdn.sc.test/p.m3u8");
    assert.strictEqual(encryptedHls.hasEncryption, true);

    // 9. Prefix helper accepts ONLY r! / R!
    assert.strictEqual(hasPrefix("r!play komang"), true);
    assert.strictEqual(hasPrefix("R!PLAY komang"), true);
    assert.strictEqual(hasPrefix("!play komang"), false);
    assert.strictEqual(hasPrefix("play komang"), false);
    assert.deepStrictEqual(parsePrefixedCommand("R!play Komang Raim Laode"), {
        command: "play",
        args: ["komang", "raim", "laode"],
        rawArgs: ["Komang", "Raim", "Laode"],
        rest: "Komang Raim Laode"
    });
    assert.strictEqual(parsePrefixedCommand("!play komang"), null);

    // 10. YouTube block cooldown skips YouTube and goes straight to SoundCloud immediately
    cleanupMusicSourcesCache();
    assert.strictEqual(isYouTubeOnCooldown(), false);
    markYouTubeBlocked();
    assert.strictEqual(isYouTubeOnCooldown(), true);
    let ytCalledDuringCooldown = false;
    const cooldownTrack = await searchTrackMultiSource("komang", {
        fetchImpl: async (url, options) => {
            if (url.includes("youtube.com")) ytCalledDuringCooldown = true;
            return scFallbackFetch(url, options);
        }
    });
    assert.strictEqual(ytCalledDuringCooldown, false, "must skip YouTube search while YouTube IP cooldown is active");
    assert.strictEqual(cooldownTrack.source, "SoundCloud");

    cleanupMusicSourcesCache();
    assert.strictEqual(isYouTubeOnCooldown(), false);

    // 11. Progressive fallback search queries for noisy YouTube compilation / lyric / CJK titles
    const so7Queries = buildFallbackSearchQueries(
        "26 Lagu SO7 FULL ALBUM Sheila On 7 TERPOPULER 2024 - BEST SONG SHEILA ON 7 ERA 2000an [OT]",
        "lastsomnio."
    );
    assert.ok(so7Queries.length >= 2 && so7Queries.length <= 4, `expected 2-4 queries, got ${JSON.stringify(so7Queries)}`);
    assert.ok(
        so7Queries.some(q => /sheila on 7/i.test(q) && !/terpopuler|2024|2000an|\[ot\]/i.test(q)),
        `should generate noise-stripped Sheila On 7 fallback query, got ${JSON.stringify(so7Queries)}`
    );

    // Indonesian hyphenated reduplication ("Hati-Hati") must stay intact
    const tulusQueries = buildFallbackSearchQueries("Tulus - Hati-Hati di Jalan (Lirik Lagu) Terbaru 2022", "LirikChannel");
    assert.ok(
        tulusQueries.every(q => !/(?:^|\s)Hati di Jalan\b/i.test(q)),
        `must not strip reduplicated hyphenated word Hati-Hati: ${JSON.stringify(tulusQueries)}`
    );
    assert.ok(
        tulusQueries.includes("Tulus Hati-Hati di Jalan"),
        `should produce clean "Tulus Hati-Hati di Jalan" fallback query: ${JSON.stringify(tulusQueries)}`
    );

    // CJK title corner brackets 「...」 must keep inner text
    const cjkQueries = buildFallbackSearchQueries("YOASOBI「アイドル」 Official Music Video", "Ayase / YOASOBI");
    assert.ok(
        cjkQueries.some(q => q.includes("アイドル")),
        `must preserve CJK title inside 「」 brackets: ${JSON.stringify(cjkQueries)}`
    );

    // 12. Multi-stage SoundCloud fallback succeeds when full YouTube title returns 0 results
    cleanupMusicSourcesCache();
    markYouTubeBlocked();
    const queriedTerms = [];
    const multiQueryScFetch = async (url, options) => {
        assertAnonymousHeaders(options);
        if (url === "https://soundcloud.com") {
            return makeTextResponse('<script src="https://a-v2.sndcdn.com/assets/app-999.js"></script>');
        }
        if (url === "https://a-v2.sndcdn.com/assets/app-999.js") {
            return makeTextResponse('var cfg={client_id:"ZxCvBnMaSdFgHjKlQwErTyUiOp1234"};');
        }
        if (url.includes("api-v2.soundcloud.com/search/tracks")) {
            const parsedUrl = new URL(url);
            const q = parsedUrl.searchParams.get("q") || "";
            queriedTerms.push(q);
            // Simulate SoundCloud returning 0 results for the noisy full title,
            // and returning a full album once the query is cleaned/simplified.
            if (/terpopuler|2024|2000an/i.test(q)) {
                return makeJsonResponse({ collection: [] });
            }
            return makeJsonResponse({
                collection: [{
                    title: "Sheila On Seven - Full Album",
                    permalink_url: "https://soundcloud.com/diva/sheila-on-seven-full-album",
                    duration: 5154000,
                    streamable: true,
                    policy: "ALLOW",
                    user: { username: "Diva Kartika" },
                    media: { transcodings: [{ url: "https://api-v2.soundcloud.com/media/so7-full", format: { protocol: "progressive" } }] }
                }]
            });
        }
        if (url.startsWith("https://api-v2.soundcloud.com/media/so7-full")) {
            return makeJsonResponse({ url: "https://cf-media.sndcdn.com/so7-full.mp3" });
        }
        return makeJsonResponse({}, 404);
    };

    const resolvedCompilation = await resolvePlayableResource(
        {
            title: "26 Lagu SO7 FULL ALBUM Sheila On 7 TERPOPULER 2024 - BEST SONG SHEILA ON 7 ERA 2000an [OT]",
            url: "https://www.youtube.com/watch?v=9SxFm56aqGw",
            videoId: "9SxFm56aqGw",
            duration: "Unknown",
            channel: "lastsomnio.",
            source: "YouTube",
            searchQuery: cleanSearchTitle("26 Lagu SO7 FULL ALBUM Sheila On 7 TERPOPULER 2024 - BEST SONG SHEILA ON 7 ERA 2000an [OT]")
        },
        {
            fetchImpl: multiQueryScFetch,
            createFfmpegResource: fakeCreateFfmpeg,
            tryPlayDl: false
        }
    );
    assert.ok(resolvedCompilation, "should resolve YouTube compilation via simplified SoundCloud fallback query");
    assert.strictEqual(resolvedCompilation.resolvedSource, "SoundCloud (Auto-Fallback)");
    assert.strictEqual(resolvedCompilation.resolvedTitle, "Sheila On Seven - Full Album");
    assert.strictEqual(resolvedCompilation.resolvedDuration, "1:25:54");
    assert.strictEqual(resolvedCompilation.isFallbackMatch, true);
    assert.ok(queriedTerms.length >= 2, `should retry simplified query after 0 results, queried: ${JSON.stringify(queriedTerms)}`);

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
