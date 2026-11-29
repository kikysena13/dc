const PREFIX = "r!";
const PREFIX_REGEX = /^r!/i;

function hasPrefix(content) {
    return PREFIX_REGEX.test(String(content || "").trim());
}

/**
 * Strips a leading `r!` or `R!` prefix and returns the remainder (preserving original casing).
 * Returns `null` if the message does not start with `r!` or `R!`.
 */
function stripPrefix(content) {
    const trimmed = String(content || "").trim();
    if (!PREFIX_REGEX.test(trimmed)) return null;
    return trimmed.slice(PREFIX.length).trim();
}

/**
 * Parses a prefixed message into `{ command, args, rawArgs, rest }` where `command` is lowercased
 * without the `r!` prefix (e.g. `r!play hello world` -> `{ command: "play", args: ["hello", "world"], rest: "hello world" }`).
 * Returns `null` if the message does not start with `r!` or `R!`, or has no command name.
 */
function parsePrefixedCommand(content) {
    const withoutPrefix = stripPrefix(content);
    if (!withoutPrefix) return null;

    const firstSpace = withoutPrefix.search(/\s/);
    const command = (firstSpace === -1 ? withoutPrefix : withoutPrefix.slice(0, firstSpace)).toLowerCase();
    if (!command) return null;

    const rest = firstSpace === -1 ? "" : withoutPrefix.slice(firstSpace).trim();
    const rawArgs = rest ? rest.split(/\s+/) : [];
    const args = rawArgs.map(arg => arg.toLowerCase());

    return { command, args, rawArgs, rest };
}

module.exports = {
    PREFIX,
    PREFIX_REGEX,
    hasPrefix,
    stripPrefix,
    parsePrefixedCommand
};
